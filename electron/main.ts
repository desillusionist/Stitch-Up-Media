import { app, BrowserWindow, ipcMain, dialog, shell, protocol, Menu, MenuItem, net, systemPreferences } from 'electron'
import type { MessageBoxOptions } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { probeFile, FFMPEG_BINARY } from './ffmpeg/probe'
import { QueueManager } from './queue/manager'
import { DockProgress } from './dockProgress'
import { QueueTask, AppSettings, EditJobPatch, SourceFit } from '../src/types'
import { logEvent, getLogFile } from './logger'
import { resolveByteRange, mimeTypeFor } from './mediaRange'
import { FILMSTRIP_CLIP_HEIGHT, FILMSTRIP_SCALE, frameKey } from '../src/lib/filmstrip'
import { cropFilter, hasCrop, CropFractions } from '../src/lib/outputFrame'
import { clipFilters } from '../src/lib/sourceFit'
import { VISUALIZATION_BACKGROUND, drawingCanvas, drawingColorOf, drawingTuneOf, eqStyleOf, stillWarmupSeconds, templateMaxEdge, visualizationStillGraph } from '../src/lib/visualization'
import { peaksForFile } from './audioPeaks'
import { runFfmpeg } from './ffmpeg/run'
import { previewProxyFor, PreviewProxyDeps } from './previewProxy'
import { createOpenFileBuffer, OPEN_WITH_EXTENSIONS } from './openFiles'
import { downloadDestination, downloadRelease, fetchLatestRelease, isNewerVersion, mountRelease, releaseNotesFrom, UpdateProgress, LatestRelease } from './updater'
import { downloadYouTube, specSuffix, uniquePath, withSpecSuffix, YTDLP_BINARY } from './youtube'
import { subtitleSidecarsFor } from '../src/lib/subtitles'
import { UPDATE_RELEASES_PAGE } from './updater'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import fs from 'node:fs'

/**
 * How much of the source hash names a helper build.
 *
 * Long enough that two revisions colliding is not a thing that happens, short enough to read in a log line.
 */
const HELPER_STAMP_LENGTH = 12

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Renderers load local media through this scheme. A custom protocol is required
// because the dev renderer runs on http://localhost, where Chromium refuses to
// load file:// media, and because <video> needs range requests in order to seek.
// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([{
  scheme: 'stitch-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true },
}])

// THE PRODUCT'S NAME, not the package's. Electron takes the name in the menu — "About stitch-up-media", "Hide
// stitch-up-media", "Quit stitch-up-media" — from `app.name`, which is the package.json `name` unless the app says
// otherwise: electron-builder's `productName` names the BUNDLE, and Electron never reads it for the menu. Set before
// the app is ready so the default menu is built with it. `userData` is set explicitly below, so the default path
// this would otherwise move is not used either way.
app.setName('Stitch Up Media')

// One state directory, shared by the development app and the packaged build. Electron
// derives the default from the app's own name, which is not the same in both, so settings
// and the queue were only ever remembered within whichever one wrote them: a rebuild
// looked like everything had been forgotten. Must run before the app is ready, and before
// anything asks for the userData path.
app.setPath('userData', path.join(app.getPath('appData'), 'stitch-up-media'))

// ONE INSTANCE OWNS THE STATE FILE AND THE WINDOWS. Opening a media file with this app while it is already
// running is a SECOND LAUNCH from LaunchServices' point of view, and a second process would open the same
// app-state file and build a second queue over it. Taking the lock makes the newcomer hand its arguments to
// the instance that is already up — through `second-instance` below — and leave.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()

/**
 * Files Finder handed over, waiting for a renderer to ask for them.
 *
 * Registered BEFORE the app is ready because macOS fires `open-file` DURING LAUNCH: a listener added in
 * `whenReady` is added after the very file that launched the app has already been announced, so the first
 * drop through Finder would be silently dropped.
 */
const openFiles = createOpenFileBuffer()

/**
 * Puts opened files in front of the reader exactly as a hand-picked set is put: through the window's own
 * ADD MEDIA confirmation, never straight into the queue. A file opened with the app is not a decision about
 * what it should become, so CONVERT / STITCH UP / MULTI-TRACK / COMBO is still the reader's to make.
 */
function queueOpenFiles(entries: string[]) {
  const fresh = openFiles.push(entries)
  if (fresh.length === 0) return
  logEvent('main', 'files opened with the app', { count: fresh.length, files: fresh })
  // No window yet — the launch's own file still leaves the buffer in place, and the window that is about to
  // be created pulls it as it mounts.
  if (!mainWindow) return
  // A WAKE-UP, not the files themselves. The paths would otherwise be delivered twice — once here and once
  // by the mount pull that drains the same buffer — and a fire-and-forget push is what raced the renderer in
  // the first place. The renderer answers this by pulling, and a lost wake-up costs nothing because the
  // buffer is the record.
  mainWindow.webContents.send('open-files')
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  // The app itself, not just its window: Finder keeps the focus it had, and a confirmation dialog in a
  // window behind another app is a dialog nobody sees.
  app.focus({ steal: true })
}

app.on('open-file', (event, filePath) => {
  // Without this macOS follows the launch up by opening the file in its default handler as well.
  event.preventDefault()
  queueOpenFiles([filePath])
})

// The command line of a launch that lost the lock. It carries the app path, the flags and `--` separators
// as well as the files, so `openFilePaths` keeps only absolute paths with a media extension that exist on
// disk as files.
app.on('second-instance', (_event, argv) => queueOpenFiles(argv))

let mainWindow: BrowserWindow | null = null
let queueManager: QueueManager | null = null
let editJobWindow: BrowserWindow | null = null
let editJobTask: QueueTask | null = null
// Set while the window is being closed ON PURPOSE — by OK, APPLY-and-close, or a confirmed discard —
// so that a close the user asked for is not turned back into the question the close button asks.
let editJobClosing = false
// Whether the renderer is up and listening. Before it is, there is nobody to ask, so a close is let
// through rather than swallowed by a question that no window is there to put.
let editJobReady = false

/** Where the record of generated files lives, so the cache-clear knows which temp files are ours. */
const generatedPreviewRegistry = () => path.join(app.getPath('userData'), 'generated-preview-paths.json')

/** Records a generated file — a sequence clip, a still's clip or a preview proxy — as ours to delete. */
const registerGeneratedPreview = (filePath: string) => {
  try {
    const registry = generatedPreviewRegistry()
    const current = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')) : []
    fs.mkdirSync(path.dirname(registry), { recursive: true })
    fs.writeFileSync(registry, JSON.stringify([...new Set([...(Array.isArray(current) ? current : []), filePath])]), 'utf8')
  } catch { /* a registry that cannot be written is a file the cache-clear will miss */ }
}

/** What the proxy builder needs to know: where generated files go, and how one is recorded as ours. */
const previewProxyDeps = (): PreviewProxyDeps => {
  const settings = queueManager?.getSettings()
  return {
    cacheDirectory: settings?.cacheDirectory,
    saveTempNextToSource: settings?.saveTempNextToSource,
    registryPath: path.join(app.getPath('userData'), 'preview-proxy-cache.json'),
    register: registerGeneratedPreview,
  }
}

/**
 * Helper builds in flight, by the binary each one writes.
 *
 * The native helper is COMPILED by `swiftc` the first time it is wanted, and that takes half a minute. It used to
 * be `execFileSync`, which held the main process for the whole compile — every window stops painting, the media
 * protocol stops answering and the app reads as hung. Measured in the log that prompted this fix: `starting
 * native helper` at 09:43:40 and the next line at 09:44:14, thirty-four seconds later. The build is awaited
 * instead, and two requests for the same binary share one compile rather than racing two.
 */
const helperBuilds = new Map<string, Promise<void>>()
const buildHelper = (helper: string, sources: string[]): Promise<void> => {
  const running = helperBuilds.get(helper)
  if (running) return running
  const build = new Promise<void>((resolve, reject) => {
    const child = spawn('swiftc', [...sources, '-o', helper, '-framework', 'AppKit', '-framework', 'AVKit', '-framework', 'AVFoundation'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 65536) stderr += chunk.toString() })
    child.on('error', (error) => { helperBuilds.delete(helper); reject(error) })
    child.on('close', (code) => {
      helperBuilds.delete(helper)
      if (code === 0) resolve()
      else reject(new Error(`swiftc exited with ${code}: ${stderr.trim().slice(-400)}`))
    })
  })
  helperBuilds.set(helper, build)
  return build
}

/** Whether a check is already on screen, so two entries into it cannot stack two dialogs. */
let updateCheckInFlight = false

/** A dialog attached to the window where there is one: an unattached dialog can open behind the app. */
const askUser = (options: MessageBoxOptions) => {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
}

/**
 * Download, mount and reveal a release — the installing half of the check.
 *
 * The download is made BY THE APP, which is not a detail: a file fetched by the app itself carries no
 * `com.apple.quarantine` attribute, so the copy the reader drags into Applications opens without the Gatekeeper
 * question. Progress is sent to the window for the status panel; the outcome is said in a dialog, because it is
 * the thing the reader asked for and it should not be something they have to notice.
 */
const downloadAndReveal = async (release: LatestRelease) => {
  const version = release.version
  if (!release.dmg) {
    await shell.openExternal(release.pageUrl)
    return { status: 'error' as const, latest: version, error: 'the release has no disk image to install' }
  }
  const report = (progress: UpdateProgress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-progress', progress)
  }
  report({ phase: 'downloading', version, received: 0, total: release.dmg.size })
  try {
    const destination = downloadDestination(app.getPath('downloads'), release.dmg)
    await downloadRelease({
      fetchImpl: net.fetch,
      release,
      destination,
      onProgress: ({ received, total }) => report({ phase: 'downloading', version, received, total }),
    })
    report({ phase: 'mounting', version })
    const mountPath = await mountRelease(destination)
    report({ phase: 'done', version, mountPath })
    logEvent('update', 'downloaded and mounted', { version, mountPath })
    await askUser({
      type: 'info',
      title: 'Update downloaded',
      message: `Drag \u201cStitch Up Media\u201d into the Applications folder, then quit and reopen it to use ${version}.`,
      buttons: ['OK'],
      defaultId: 0,
    })
    return { status: 'newer' as const, latest: version, mountPath, downloaded: true }
  } catch (error) {
    logEvent('update', 'download failed', { version, error: String(error) })
    report({ phase: 'error', version, error: String(error) })
    const answer = await askUser({
      type: 'warning',
      title: 'Update download failed',
      message: `The update could not be downloaded or opened.\n\n${String(error)}`,
      buttons: ['Open Releases Page', 'Close'],
      defaultId: 0,
      cancelId: 1,
    })
    if (answer.response === 0) await shell.openExternal(release.pageUrl)
    return { status: 'error' as const, latest: version, error: String(error) }
  }
}

/**
 * Compare the running version with the newest published release, and offer to install it.
 *
 * The same entry point serves the app menu's CHECK FOR UPDATES… and the button in SETTINGS: one flow, one set of
 * answers. Nothing is downloaded unless the reader picks Download — a check is a check.
 */
const runUpdateCheck = async () => {
  const current = app.getVersion()
  if (updateCheckInFlight) return { status: 'busy' as const, current }
  updateCheckInFlight = true
  try {
    const release = await fetchLatestRelease(net.fetch, current)
    logEvent('update', 'checked', { current, latest: release.version })
    if (!isNewerVersion(release.version, current)) {
      await askUser({
        type: 'info',
        title: 'Check for Updates',
        message: `Stitch Up Media ${current} is the newest version.`,
        buttons: ['OK'],
        defaultId: 0,
      })
      return { status: 'current' as const, current, latest: release.version }
    }
    const answer = await askUser({
      type: 'info',
      title: 'A new version is available',
      message: `Stitch Up Media ${release.version} is available. You are running ${current}.\n\nThe download opens in Finder: drag Stitch Up Media into the Applications folder to install it.`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (answer.response !== 0) return { status: 'newer' as const, current, latest: release.version, downloaded: false }
    return await downloadAndReveal(release)
  } catch (error) {
    logEvent('update', 'check failed', { error: String(error) })
    const answer = await askUser({
      type: 'warning',
      title: 'Check for Updates',
      message: 'Stitch Up Media could not reach GitHub to check for updates.',
      buttons: ['Open Releases Page', 'Close'],
      defaultId: 0,
      cancelId: 1,
    })
    if (answer.response === 0) await shell.openExternal(UPDATE_RELEASES_PAGE)
    return { status: 'error' as const, current, error: String(error) }
  } finally {
    updateCheckInFlight = false
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 840,
    minHeight: 560,
    titleBarStyle: 'hiddenInset',
    vibrancy: 'under-window',
    visualEffectState: 'active',
    backgroundColor: '#141416',
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  })

  // A trackpad pinch would otherwise zoom the whole interface, which reads as a
  // stray magnifier over the window.
  mainWindow.webContents.setVisualZoomLevelLimits(1, 1)

  // THE DOCK'S PROGRESS BAR. Electron has this first-class on macOS (`setProgressBar` draws into the app's Dock
  // tile), so the recipe's AppKit work is not needed; what IS kept from it is the behaviour — one figure for every
  // live job, throttled, and cleared when the last one ends. The manager drives it; this only owns the sink.
  const dockProgress = new DockProgress((progress) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(progress)
    } catch { /* the bar is a nicety; a window going away must not take the encode with it */ }
  })
  queueManager = new QueueManager(() => mainWindow, dockProgress)

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

app.whenReady().then(() => {
  // A launch that did not take the lock is already quitting; it must not build a queue first.
  if (!isPrimaryInstance) return

  logEvent('main', 'Application starting', { platform: process.platform, version: process.versions.electron, logFile: getLogFile() })

  // The Dock shows the app BUNDLE's icon, which only exists once packaged — a development run shows the stock
  // Electron one instead. Pointing it at the same art the bundle carries keeps the running app recognisable
  // while it is being worked on, and makes a change to the icon visible without a rebuild. Guarded on
  // `isPackaged`, where the bundle's own icon is already the right one and the file is not laid out the same.
  if (!app.isPackaged) {
    const devIcon = path.join(__dirname, '../build/icon.png')
    if (fs.existsSync(devIcon)) app.dock?.setIcon(devIcon)
  }

  // Streams a local file into a renderer. Byte ranges are resolved here rather
  // than delegated to net.fetch: a media element will not seek at all unless it
  // receives a 206 with Content-Range, so this must be exact.
  protocol.handle('stitch-media', async (request) => {
    const target = new URL(request.url).searchParams.get('path')
    if (!target || !path.isAbsolute(target)) return new Response('Missing media path', { status: 400 })

    let size: number
    try {
      const stats = fs.statSync(target)
      if (!stats.isFile()) return new Response('Not a file', { status: 404 })
      size = stats.size
    } catch {
      logEvent('media-protocol', 'media not found', { target })
      return new Response('Not found', { status: 404 })
    }

    const contentType = mimeTypeFor(target)
    const requested = request.headers.get('Range')
    const range = resolveByteRange(requested, size)

    if (requested && !range) {
      return new Response('Range not satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    }

    if (range) {
      const body = Readable.toWeb(fs.createReadStream(target, { start: range.start, end: range.end })) as unknown as ReadableStream<Uint8Array>
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(range.end - range.start + 1),
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Accept-Ranges': 'bytes',
        },
      })
    }

    const body = Readable.toWeb(fs.createReadStream(target)) as unknown as ReadableStream<Uint8Array>
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': contentType, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' },
    })
  })

  createWindow()

  // CHECK FOR UPDATES… directly below About, where macOS apps have it. The default menu is EDITED rather than
  // replaced: the Edit menu's copy/paste is what every text field in this app pastes with, and a hand-built menu
  // would have to reproduce all of it to add one line.
  const applicationMenu = Menu.getApplicationMenu()
  const applicationSubmenu = applicationMenu?.items[0]?.submenu
  // A MENU NICETY MUST NOT BE ABLE TO STOP THE APP. If a future Electron's default menu is shaped differently this
  // is a missing menu item, not a launch that never happens.
  try {
    if (!applicationMenu || !applicationSubmenu) throw new Error('the application menu has no first submenu')
    applicationSubmenu.insert(1, new MenuItem({ id: 'check-for-updates', label: 'Check for Updates…', click: () => { void runUpdateCheck() } }))
    // The About item is named after `app.name`, which is set above; this renames it in the menu itself as well, so
    // the line reads the product's name even in a build whose metadata lags behind it.
    const about = applicationSubmenu.items[0]
    if (about && /^About\b/.test(about.label)) about.label = 'About Stitch Up Media'
    // THE MENU HAS TO BE INSTALLED AGAIN, not merely edited. Inserting into the object read back from
    // `getApplicationMenu()` updates Electron's own list — the log below proves the item is there — but it does not
    // rebuild the native menu, so the reader's menu bar kept showing the default and the item was never seen.
    // Measured: the item was listed at index 1 while the menu bar showed nothing new.
    Menu.setApplicationMenu(applicationMenu)
    logEvent('update', 'app menu prepared', { items: applicationSubmenu.items.map((item) => item.label) })
  } catch (error) {
    logEvent('update', 'could not add the check to the application menu', { error: String(error) })
  }

  ipcMain.handle('app-version', () => app.getVersion())
  // The button in SETTINGS asks the same question the menu item does, and gets the same dialogs and the same
  // progress reports. The answer is for the caller's own reading: the decision is made in the dialogs.
  ipcMain.handle('check-for-update', () => runUpdateCheck())

  // IPC Handlers
  const sendEditJobTask = () => {
    if (editJobWindow && editJobTask) editJobWindow.webContents.send('edit-job-task', editJobTask)
  }
  ipcMain.handle('open-edit-job', async (_, task: QueueTask) => {
    editJobTask = task
    logEvent('edit-job', 'open requested', { id: task?.id, windowAlive: Boolean(editJobWindow && !editJobWindow.isDestroyed()) })
    if (editJobWindow && !editJobWindow.isDestroyed()) {
      editJobWindow.focus(); sendEditJobTask(); return
    }
    editJobClosing = false
    editJobReady = false
    editJobWindow = new BrowserWindow({ width: 1320, height: 840, minWidth: 980, minHeight: 640, title: 'EDIT JOB', titleBarStyle: 'hiddenInset', backgroundColor: '#07111d', parent: mainWindow || undefined, webPreferences: { preload: path.join(__dirname, 'preload.mjs'), nodeIntegration: false, contextIsolation: true, sandbox: false } })
    editJobWindow.webContents.setVisualZoomLevelLimits(1, 1)
    // CMD+M IS THE CAPTION MERGE IN THIS WINDOW. macOS's Window menu binds it to MINIMISE, and a menu accelerator
    // is handled before the page ever sees the key — so here it is intercepted, the menu shortcut is suppressed,
    // and the renderer is sent the command instead. Everywhere else in the app Cmd+M still minimises the window.
    editJobWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.isAutoRepeat) return
      if (!input.meta || input.control || input.alt || input.key.toLowerCase() !== 'm') return
      event.preventDefault()
      editJobWindow?.webContents.send('editor-shortcut', 'merge-cues')
    })
    editJobWindow.on('closed', () => { editJobWindow = null; editJobTask = null; editJobReady = false; editJobClosing = false })
    // The title bar's own close button asks the same question CANCEL does. The window is not shut here:
    // it is held open and the renderer is asked, so an edit is not lost by reaching for the traffic
    // light instead of the footbar. A close that was asked for deliberately passes straight through.
    editJobWindow.on('close', (event) => {
      if (editJobClosing || !editJobReady) return
      event.preventDefault()
      editJobWindow?.webContents.send('edit-job-close-requested')
    })
    editJobWindow.webContents.once('did-finish-load', () => {
      editJobReady = true
      logEvent('edit-job', 'did-finish-load, pushing', { id: editJobTask?.id })
      sendEditJobTask()
    })
    if (process.env.VITE_DEV_SERVER_URL) await editJobWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}#edit-job`)
    else await editJobWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'edit-job' })
  })
  /** Shuts the window for real: the flag is what stops the close handler asking about it. */
  const closeEditJob = () => { editJobClosing = true; editJobWindow?.close() }
  // The editor sends only the fields it owns; the queue merges them field-scoped. APPLY keeps
  // the window open so a change can be made and looked at again; OK is the same thing and a
  // close, which is what the caller asks for with `close`.
  ipcMain.handle('apply-edit-job', async (_, patch: EditJobPatch, close = true) => {
    mainWindow?.webContents.send('edit-job-applied', patch)
    if (close) closeEditJob()
  })
  // The job the window is editing, for a renderer that has just mounted and cannot be pushed to yet.
  //
  // The push on `did-finish-load` races the renderer's own subscription, and a window re-created after a
  // close loses that race often enough to be seen: the editor came up on its WAITING line with nothing
  // pushed at it. So the window pulls this on mount and on focus, and the last job opened or synced is
  // the answer. It is the same object the push would have sent, so the two cannot disagree.
  ipcMain.handle('get-edit-job-task', async () => editJobTask)
  // The queue pushes editable-field changes here while the editor is open, so the
  // editor never applies edits on top of a stale snapshot. Ignored once the
  // window is gone, which is why no explicit teardown channel is needed.
  ipcMain.handle('sync-edit-job-task', async (_, task: QueueTask) => {
    if (!editJobWindow || editJobWindow.isDestroyed()) return
    if (!editJobTask || task.id !== editJobTask.id) return
    editJobTask = task
    sendEditJobTask()
  })
  ipcMain.handle('cancel-edit-job', async () => { closeEditJob() })
  // A generated clip belongs to the task, not to the window that happened to build it,
  // so the window reports it here and the queue records it. Without this the helper would
  // rebuild the footage for every still it opens, and the in/out points reported on close
  // would be filed against a file name that no longer exists.
  ipcMain.handle('remember-preview', async (_, taskId: string, sourceKey: string, previewPath: string) => {
    if (!taskId || !sourceKey || !previewPath) return
    mainWindow?.webContents.send('sequence-preview-ready', { taskId, sourceKey, previewPath })
  })
  // Per-source timing is a fact about the media rather than a job setting, so the editor
  // reports it as soon as it changes instead of waiting to be applied. The queue's card and
  // the frame-accurate helper then show the same numbers the editor just set.
  ipcMain.handle('apply-source-timing', async (_, taskId: string, sourceKey: string, override: { fps?: number; seconds?: number }) => {
    if (!taskId || !sourceKey || !override) return
    mainWindow?.webContents.send('source-timing', { taskId, sourceKey, override })
  })
  // The editor can take a source out of the job it is editing, and the queue is the only thing that
  // owns the job, so the window reports the removal rather than doing it. The INDEX is carried as
  // well as the path, because the same file can appear twice in one job and taking out "the file"
  // would take out the wrong one of them.
  ipcMain.handle('remove-edit-job-source', async (_, taskId: string, sourcePath: string, sourceIndex: number) => {
    if (!taskId || !sourcePath || !Number.isInteger(sourceIndex)) return
    mainWindow?.webContents.send('edit-job-remove-source', { taskId, sourcePath, sourceIndex })
  })
  ipcMain.handle('probe-media', async (_, filePath: string) => {
    logEvent('ipc', 'probe-media request', { filePath })
    try {
      const result = await probeFile(filePath)
      logEvent('ipc', 'probe-media success', { filePath })
      return result
    } catch (error) {
      logEvent('ipc', 'probe-media failure', { filePath, error: String(error) })
      throw error
    }
  })
  ipcMain.handle('path-exists', async (_, filePath: string) => {
    try { return fs.existsSync(filePath) } catch { return false }
  })

  // Filmstrip tiles for the timeline: frames sampled evenly across the range a clip actually uses,
  // one image per tile. Cached in memory, since a clip is redrawn on every scroll and zoom far more
  // often than its footage changes.
  //
  // Keyed by the SOURCE the picture belongs to and then by the source frame it is, never by where a
  // tile happens to sit and never by the file the frame was read out of. A tile that moves when the
  // lane is re-laid out is the same picture and comes from the cache, so a zoom extracts only the
  // frames it did not already have; and since a generated clip is rebuilt under a new name, keying on
  // the file would have thrown the whole cache away every rebuild for pictures that had not changed.
  /**
   * Whether a file has a picture at all, probed once and remembered.
   *
   * Frames are asked for by path, and a path may be one with no video stream in it — an audio track of
   * a multi-track job, say. Asking such a file for a frame is asking for something it does not have:
   * ffmpeg fails with "Output file does not contain any stream", which says nothing useful about the
   * file and everything about the request being wrong. The answer is a fact about the file and never
   * changes, so it is asked once and kept — the strip asks far more often than a file changes.
   *
   * This is the belt to the renderer's braces: the editor does not ask for frames of an audio clip,
   * and the one place that hands a path to ffmpeg refuses to make a picture out of one either.
   */
  const videoStreamCache = new Map<string, boolean>()
  const hasVideoStream = async (filePath: string): Promise<boolean> => {
    const remembered = videoStreamCache.get(filePath)
    if (remembered !== undefined) return remembered
    let hasVideo = false
    try {
      hasVideo = Boolean((await probeFile(filePath))?.videoStreams?.length)
    } catch {
      // A file that cannot be probed has no picture this process can read, which is the same answer
      // as far as the caller is concerned.
      hasVideo = false
    }
    videoStreamCache.set(filePath, hasVideo)
    return hasVideo
  }
  const frameCache = new Map<string, Map<string, string>>()
  const framesFor = (cacheId: string) => {
    const existing = frameCache.get(cacheId)
    if (existing) return existing
    const created = new Map<string, string>()
    frameCache.set(cacheId, created)
    if (frameCache.size > 40) frameCache.delete(frameCache.keys().next().value as string)
    return created
  }
  // The tile's pixel size, from the shape of the OUTPUT frame: every tile in a job is the same
  // shape, so a strip of a portrait clip and a strip of a landscape one read as one row of the
  // same thing — small pictures of the frame the encoder will write.
  const tileSizeFor = (outAspect: number) => {
    const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
    const height = even(FILMSTRIP_CLIP_HEIGHT * FILMSTRIP_SCALE)
    return { width: even(height * outAspect), height }
  }
  ipcMain.handle('frames-at', async (_, filePath: string, options?: { times?: number[]; fps?: number; signature?: string; cacheId?: string; frame?: { width: number; height: number }; source?: { width: number; height: number }; fit?: SourceFit; crop?: CropFractions }) => {
    const times = (options?.times ?? []).filter((time) => Number.isFinite(time) && time >= 0)
    const fps = options?.fps && options.fps > 0 ? options.fps : 30
    const frame = options?.frame
    const source = options?.source
    const fit = options?.fit
    const crop = options?.crop
    // The key the editor is asking under, so a picture is never served for a placement it was not
    // drawn for. It names the frame, of which the tile's own size is the scaled copy.
    const signature = options?.signature ?? ''
    if (!filePath || !times.length) return []
    try { if (!(await fs.promises.stat(filePath)).isFile()) return [] } catch { return [] }
    // Nothing to extract from: an audio track has no frame to ask for at any time.
    if (!(await hasVideoStream(filePath))) return []
    // Cached by the SOURCE, never by the file the frame is read out of. For a sequence those differ:
    // the file is a generated clip, and a clip is rebuilt — at another rate, after a purge — under a
    // new name every time. Keyed by that name the cache could never survive a rebuild, so every tile
    // was extracted again for a picture that had not changed; keyed by the source it does.
    const have = framesFor(options?.cacheId || filePath)
    const keyOf = (time: number) => `${frameKey(Math.max(0, Math.round(time * fps)), signature)}`
    const outAspect = frame && frame.width > 0 && frame.height > 0 ? frame.width / frame.height : 16 / 9
    const { width, height } = tileSizeFor(outAspect)
    // One extraction per frame, each seeking straight to the moment it wants. Seeking the INPUT
    // is a fast keyframe seek, and it works on any source however its frames are numbered: the
    // alternative, selecting frame numbers out of the whole file, only lines up when they are
    // counted from the source's own start, and decodes everything up to the furthest one.
    const jobs: Array<{ key: string; time: number }> = []
    const queued = new Set<string>()
    times.forEach((time) => {
      const key = keyOf(time)
      if (have.has(key) || queued.has(key)) return
      queued.add(key)
      jobs.push({ key, time })
    })
    const extract = async ({ key, time }: { key: string; time: number }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-up-frame-'))
      const framePath = path.join(dir, 'frame.jpg')
      try {
        // The clip placed in the output frame by its own fit — the same chain the encoder is handed
        // — then the job's own crop of that frame, then the frame scaled down to the tile. So a
        // thumbnail is what the output will contain, and a fitted clip's tiles show the crop or the
        // bars it is going to get rather than a picture the export will never contain.
        const chain: string[] = []
        // Crop then fit, from the same module and in the same order the encoder uses, so a thumbnail
        // is a small copy of the frame the export will write rather than a picture of the source.
        const placement = frame && source ? clipFilters({ source, frame, fit, crop }) : null
        if (placement) {
          chain.push(...placement)
          // Down to the tile, and into it: what the placement left is already the frame's shape, so
          // this is a plain scaling of it.
          chain.push(`scale=${width}:${height}`)
        } else {
          // Nothing to place the clip in — a source whose size could not be read — so the frame is
          // treated as it was before there was a fit, and the crop is of the source itself.
          if (crop && hasCrop(crop)) chain.push(cropFilter(crop))
          chain.push(`scale=${width}:${height}`)
        }
        await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', time.toFixed(3), '-i', filePath, '-frames:v', '1', '-vf', chain.join(','), '-q:v', '4', framePath], 30000)
        have.set(key, `data:image/jpeg;base64,${(await fs.promises.readFile(framePath)).toString('base64')}`)
      } catch (error) {
        logEvent('ipc', 'frame extraction failed', { filePath, time, key, error: String(error) })
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
      }
    }
    // A few at a time. This bound is the machine's — each worker is an ffmpeg decoding a frame — so it
    // is deliberately small; what matters is that it is real, since a worker that never yields gave
    // no concurrency at all however many were started.
    const lanes = 4
    let next = 0
    await Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        await extract(job)
      }
    }))
    return times.map((time) => have.get(keyOf(time)) ?? '')
  })

  /**
   * A file's audio as peaks, read once per file and kept, since the drawing is done in the timeline
   * from figures rather than from the audio itself.
   *
   * The audio is decoded to mono unsigned-float samples at a low rate — enough to describe a
   * waveform's shape, and a fraction of the size of the file's own audio — and then bucketed by the
   * same arithmetic the drawing uses. A file with no audio answers with nothing, which the timeline
   * draws as a flat line, and a file that cannot be read is remembered as having none rather than
   * being attempted again on every render.
   */
  const audioPeaksCache = new Map<string, number[] | null>()
  const peaksFor = async (filePath: string): Promise<number[] | null> => {
    if (audioPeaksCache.has(filePath)) return audioPeaksCache.get(filePath) ?? null
    let peaks: number[] | null = null
    try {
      // Awaited, not blocked on, and through the binary the probe resolved rather than through PATH: see
      // `audioPeaks.ts` for both halves of that.
      peaks = await peaksForFile(filePath, FFMPEG_BINARY)
    } catch (error) {
      logEvent('ipc', 'waveform extraction failed', { filePath, error: String(error) })
    }
    audioPeaksCache.set(filePath, peaks)
    if (audioPeaksCache.size > 40) audioPeaksCache.delete(audioPeaksCache.keys().next().value as string)
    return peaks
  }
  ipcMain.handle('waveform-for', async (_, filePath: string) => {
    if (!filePath) return null
    try { if (!fs.statSync(filePath).isFile()) return null } catch { return null }
    return await peaksFor(filePath)
  })

  /**
   * A MULTI-CHANNEL FILE'S CHANNELS, AS FILES — one mono wav each, in the cache.
   *
   * One decode pass writes them all: `pan=mono|c0=cN` names a channel by its NUMBER rather than by the layout, because
   * a wav may name no layout at all (or name one the reader would not recognise) and an index is always true. The
   * files are registered as generated, so CLEAR CACHE takes them away with the rest, and the app's own ffmpeg is
   * named outright rather than looked up on PATH — a Finder-launched app has none, which is what made every waveform
   * a flat line until that was fixed.
   */
  ipcMain.handle('extract-stems', async (_, filePath: string) => {
    try {
      const info = await probeFile(filePath)
      const channels = info.audioStreams[0]?.channels ?? 0
      if (channels < 2) return []
      const settings = queueManager?.getSettings()
      const cacheRoot = settings?.saveTempNextToSource
        ? path.dirname(filePath)
        : (settings?.cacheDirectory || path.join(app.getPath('temp'), 'Stitch Up Media'))
      fs.mkdirSync(cacheRoot, { recursive: true })
      const base = path.basename(filePath).replace(/\.[^.]+$/, '')
      const stamp = Date.now()
      const outputs = Array.from({ length: channels }, (_, index) => path.join(cacheRoot, `${base}_stem_${index + 1}_${stamp}.wav`))
      const filters = Array.from({ length: channels }, (_, index) => `[0:a]pan=mono|c0=c${index}[s${index}]`).join(';')
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', filePath, '-filter_complex', filters]
      outputs.forEach((output, index) => args.push('-map', `[s${index}]`, '-c:a', 'pcm_s16le', output))
      await runFfmpeg(args, 60 * 60 * 1000, FFMPEG_BINARY)
      outputs.forEach((output) => registerGeneratedPreview(output))
      logEvent('ipc', 'stems extracted', { filePath, channels, files: outputs.length })
      return outputs
    } catch (error) {
      logEvent('ipc', 'stem extraction failed', { filePath, error: String(error) })
      return []
    }
  })

  ipcMain.handle('get-paths-total-size', async (_, filePaths: string[]) => {
    return filePaths.reduce((total, filePath) => {
      try { return total + fs.statSync(filePath).size } catch { return total }
    }, 0)
  })

  ipcMain.handle('select-files', async () => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Media Files',
      properties: ['openFile', 'openDirectory', 'multiSelections'],
      filters: [
        { name: 'Video, Audio & Image Files', extensions: ['mp4', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'webm', 'wav', 'mp3', 'aac', 'm4a', 'flac', 'jpg', 'jpeg', 'png', 'tif', 'tiff', 'heic'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    const files = result.canceled ? [] : result.filePaths
    logEvent('ipc', 'select-files result', { canceled: result.canceled, files })
    return files
  })

  ipcMain.handle('select-image', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose an Image to Draw On',
      properties: ['openFile'],
      filters: [
        { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'webp', 'heic', 'gif'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    const file = result.canceled ? null : result.filePaths[0] ?? null
    logEvent('ipc', 'select-image result', { canceled: result.canceled, file })
    return file
  })

  /**
   * The editor's own look at a drawing: one still of the chosen template in the chosen style.
   *
   * The same module builds this graph as builds the export's, so what is being judged is what will be
   * encoded rather than an impression of it. The frame is taken at a fixed quality and handed back as a
   * data URL, because it is a picture for a monitor rather than a file for anything to keep.
   */
  ipcMain.handle('visualization-still', async (_, options: {
    sources: string[]
    template: 'waveform' | 'spectrum' | 'eq' | 'waveform-scroll' | 'spectrum-scroll' | 'mirrored-bars' | 'scope' | 'led-eq' | 'matrix-panel' | 'peak-pills'
    color?: string
    background?: 'colour' | 'still' | 'image'
    backgroundColor?: string
    backgroundImage?: string
    width?: number
    height?: number
    fps?: number
    /** Whether the design carries the sweeping progress line, pinned at the left in a still. */
    progressLine?: boolean
    /** The EQ drawing's own knobs — read only when the template is one of the two bar drawings. */
    bars?: number
    gap?: number
    amplitude?: 'lin' | 'sqrt' | 'cbrt' | 'log'
    frequency?: 'lin' | 'log' | 'rlog'
    sensitivity?: number
    /** The palette, and the knobs each template reads — see `drawingTuneOf`. */
    theme?: 'green' | 'amber'
    segmented?: boolean
    /** How thick a segmented drawing's block dividers are, in frame pixels. */
    segmentGap?: number
    /** Whether the bar drawings hold their peaks, and how long one is held for. */
    peakHold?: boolean
    peakDecay?: number
    /** Whether the LED EQ draws its frequency bands along the bottom. */
    labels?: boolean
    waveScale?: 'lin' | 'log' | 'sqrt' | 'cbrt'
    waveWeight?: 'line' | 'fill'
    waveChannels?: 1 | 2
    spectrumScale?: 'lin' | 'sqrt' | 'cbrt' | 'log' | '4thrt' | '5thrt'
    spectrumSaturation?: number
    scopePersist?: number
    scopeZoom?: number
    scopeDraw?: 'dot' | 'line'
    trueStereo?: boolean
  }) => {
    const sources = (options.sources ?? []).filter((source) => { try { return fs.statSync(source).isFile() } catch { return false } })
    // Nothing to draw from is not an error: a job whose sound has not been probed yet simply has no still
    // to show, and the monitor says as much with its own placeholder.
    if (!sources.length) return null
    const width = Math.max(2, Math.round(options.width ?? 1280))
    const height = Math.max(2, Math.round(options.height ?? 720))
    const fps = Math.max(1, options.fps ?? 30)
    const wantsPicture = options.background === 'still' || options.background === 'image'
    const backgroundImage = wantsPicture && options.backgroundImage && fs.existsSync(options.backgroundImage) ? options.backgroundImage : null
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-up-viz-'))
    const stillPath = path.join(dir, 'still.jpg')
    try {
      // How long the drawing is given to fill before it is photographed, clamped to the shortest sound it is
      // drawn from — a frame asked for after a source has ended is a frame that arrives empty. The window's
      // own fill time is the drawing CANVAS's, since that is the width the scrolling filters fill a column of.
      let shortest = Number.POSITIVE_INFINITY
      for (const source of sources) {
        try {
          shortest = Math.min(shortest, Number((await probeFile(source)).duration || 0))
        } catch { /* an unreadable length leaves the others */ }
      }
      const canvasWidth = drawingCanvas(width, height, templateMaxEdge(options.template)).width
      const warmup = Number.isFinite(shortest) && shortest > 0 ? stillWarmupSeconds(options.template, shortest, canvasWidth, fps) : 0
      const args = ['-hide_banner', '-loglevel', 'error', '-y', ...sources.flatMap((source) => ['-i', source])]
      if (backgroundImage) args.push('-loop', '1', '-framerate', String(fps), '-i', backgroundImage)
      const background = backgroundImage ? { input: sources.length } : (options.backgroundColor || VISUALIZATION_BACKGROUND)
      const graph = visualizationStillGraph({
        template: options.template,
        width,
        height,
        fps,
        // The theme decides the colour where the job named none of its own — the one answer the editor's own
        // colour placeholder is read from too, so the field and the still cannot disagree.
        color: drawingColorOf({ visualizationColor: options.color, drawingTheme: options.theme }),
        sources: sources.map((_, index) => `${index}:a`),
        background,
        progressLine: options.progressLine,
        // The template is named to both resolvers as well as the figures, because a template's OWN defaults
        // are what an unset knob falls back to — so the still the editor photographs is drawn with the same
        // hold, the same block gap and the same bar count the export will use.
        eq: eqStyleOf({ visualization: options.template, eqBars: options.bars, eqGap: options.gap, eqAmplitude: options.amplitude, eqFrequency: options.frequency, eqSensitivity: options.sensitivity }),
        tune: drawingTuneOf({
          visualization: options.template,
          drawingTheme: options.theme,
          waveScale: options.waveScale,
          waveWeight: options.waveWeight,
          waveChannels: options.waveChannels,
          spectrumScale: options.spectrumScale,
          spectrumSaturation: options.spectrumSaturation,
          eqSegmented: options.segmented,
          eqSegmentGap: options.segmentGap,
          eqPeakHold: options.peakHold,
          eqPeakDecay: options.peakDecay,
          eqLabels: options.labels,
          scopePersist: options.scopePersist,
          scopeZoom: options.scopeZoom,
          scopeDraw: options.scopeDraw,
          scopeTrueStereo: options.trueStereo,
        }),
      })
      args.push('-filter_complex', graph, '-map', '[out]')
      if (warmup > 0.001) args.push('-ss', warmup.toFixed(3))
      args.push('-frames:v', '1', '-q:v', '3', stillPath)
      await runFfmpeg(args, 30000)
      return `data:image/jpeg;base64,${(await fs.promises.readFile(stillPath)).toString('base64')}`
    } catch (error) {
      logEvent('ipc', 'visualization still failed', { sources, error: String(error) })
      return null
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  })

  // What Finder opened the app with, taken once. Draining is what stops a reload from putting a confirmation
  // back in front of the reader for files they already answered.
  ipcMain.handle('get-open-files', () => openFiles.drain())

  ipcMain.handle('expand-media-paths', async (_, inputPaths: string[]) => {
    const extensions = new Set<string>(OPEN_WITH_EXTENSIONS)
    const files: string[] = []
    const visit = (candidate: string) => {
      try {
        const info = fs.statSync(candidate)
        if (info.isDirectory()) {
          // DOT-FILES ARE NEVER MEDIA. `.DS_Store` and its kind are directory bookkeeping, not footage, and
          // walking into them is what put one on a job's source list.
          fs.readdirSync(candidate).filter((child) => !child.startsWith('.')).forEach((child) => visit(path.join(candidate, child)))
        } else if (info.isFile() && !path.basename(candidate).startsWith('.') && extensions.has(path.extname(candidate).slice(1).toLowerCase())) {
          files.push(candidate)
        }
      } catch (error) {
        logEvent('ipc', 'expand-media-paths skipped path', { candidate, error: String(error) })
      }
    }
    inputPaths.forEach(visit)
    return [...new Set(files)]
  })

  ipcMain.handle('create-image-sequence-preview', async (_, inputPaths: string[], options?: { fps?: number; stillSeconds?: number; duration?: number }) => {
    const images = [...new Set(inputPaths)].filter((candidate) => /\.(jpg|jpeg|png|tif|tiff|heic)$/i.test(candidate))
    if (images.length < 1) return null
    const settings = queueManager?.getSettings()
    const cacheRoot = settings?.saveTempNextToSource
      ? path.dirname(images[0])
      : (settings?.cacheDirectory || path.join(os.tmpdir(), 'Stitch Up Media'))
    fs.mkdirSync(cacheRoot, { recursive: true })
    const previewPath = path.join(cacheRoot, `stitch-up-image-sequence-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`)
    registerGeneratedPreview(previewPath)
    const listPath = `${previewPath}.txt`
    const rate = options?.fps && options.fps > 0 ? options.fps : 25
    // A lone image becomes a clip of the requested length, so a still can be
    // trimmed like footage. Without the option it keeps its previous behaviour.
    const stillSeconds = options?.stillSeconds && options.stillSeconds > 0 ? options.stillSeconds : 1
    const args = ['-hide_banner', '-loglevel', 'error', '-y']
    try {
      if (images.length === 1) {
        // Looped straight from the file. The concat demuxer's duration directive adds
        // a tail frame, which made a ten-second still come out at 10.04s.
        args.push('-loop', '1', '-framerate', String(rate), '-t', String(stillSeconds), '-i', images[0])
      } else {
        // Each frame is held for one frame at the requested rate, and the output is
        // that rate too, so the clip's length is frameCount over rate. The rate used to
        // be a hardcoded 25 here while everything else worked in the requested rate,
        // which is how the helper came to show footage at the rate the user had just
        // replaced.
        const frameSeconds = 1 / rate
        const list = images.map((image) => `file '${image.replace(/'/g, "'\\''")}'\nduration ${frameSeconds}`).join('\n') + `\nfile '${images[images.length - 1].replace(/'/g, "'\\''")}'\n`
        fs.writeFileSync(listPath, list, 'utf8')
        args.push('-f', 'concat', '-safe', '0', '-i', listPath)
      }
      // A still is whatever size it happens to be, and 4:2:0 output needs both
      // dimensions even. An odd source, 1195 wide say, used to fail the whole run,
      // which left the caller with no clip and a helper reading the image as video.
      args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p')
      // Named outright rather than left to the muxer's default, because this file is played by a
      // <video> element and a decoder is not a muxer: H.264 at 4:2:0 with the index at the front is
      // what every Chromium build reads without argument, and the index at the front is what lets the
      // monitor seek into it before it has finished loading.
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-r', String(rate))
      // LIMITED RANGE, and this is the line that matters most for whether the clip plays at all. A
      // frame out of a JPEG is full range, and `-pix_fmt yuv420p` — or a format filter — does not
      // change that: ffmpeg names a full-range 4:2:0 frame yuvj420p, which IS yuv420p at the other
      // range, and Chromium's decoder has no entry for that name. It reported an unsupported pixel
      // format instead, so a still exported from a JPEG produced a clip nothing could play.
      args.push('-color_range', 'tv')
      // The concat demuxer emits a frame past the last one, so a sequence's clip came
      // out longer than frameCount over rate and drifted from the timeline across it.
      // An explicit length pins it to exactly the frames the timeline expects.
      if (images.length > 1 && options?.duration && options.duration > 0) args.push('-t', String(options.duration))
      args.push(previewPath)
      await runFfmpeg(args, 120000)
      return previewPath
    } catch (error) {
      logEvent('ipc', 'image-sequence preview failed', { count: images.length, rate, stillSeconds, args: args.join(' '), error: String(error) })
      try { fs.unlinkSync(previewPath) } catch {}
      return null
    } finally {
      try { fs.unlinkSync(listPath) } catch {}
    }
  })

  ipcMain.handle('find-image-siblings', async (_, filePath: string) => {
    const name = path.basename(filePath)
    const match = /^(.*?)(\d+)(\.[^.]+)$/.exec(name)
    if (!match || !/\.(png|jpg|jpeg|tif|tiff)$/i.test(match[3])) return [filePath]
    try {
      const dir = path.dirname(filePath)
      const escapedPrefix = match[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const escapedExt = match[3].replace('.', '\\.')
      const pattern = new RegExp(`^${escapedPrefix}\\d+${escapedExt}$`, 'i')
      return fs.readdirSync(dir).filter((entry) => pattern.test(entry)).sort().map((entry) => path.join(dir, entry))
    } catch {
      return [filePath]
    }
  })

  ipcMain.handle('list-sibling-files', async (_, filePath: string) => {
    const dir = path.dirname(filePath)
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    // Dot-files (`.DS_Store`, AppleDouble `._*`) are not media and never belong on a job.
    return entries.filter((entry) => entry.isFile() && !entry.name.startsWith('.')).map((entry) => path.join(dir, entry.name))
  })

  ipcMain.handle('select-output-dir', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Output Folder',
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('diagnostic-log', async (_, message: string, details?: unknown) => {
    logEvent('renderer', message, details)
  })

  ipcMain.handle('start-task', async (_, task: QueueTask) => {
    if (!queueManager) return { success: false, error: 'Queue Manager not ready' }
    queueManager.enqueue(task)
    queueManager.startQueue()
    return { success: true }
  })
  ipcMain.handle('start-selected-tasks', async (_, tasks: QueueTask[]) => {
    if (!queueManager) return { success: false, error: 'Queue Manager not ready' }
    queueManager.startSelected(tasks)
    return { success: true }
  })

  ipcMain.handle('cancel-task', async (_, taskId: string) => {
    queueManager?.cancel(taskId)
  })

  ipcMain.handle('set-queue-running', async (_, running: boolean) => {
    if (!queueManager) return { success: false, error: 'Queue Manager not ready' }
    if (running) queueManager.startQueue()
    else queueManager.pauseQueue()
    return { success: true }
  })

  ipcMain.handle('select-output-filename', async (_, currentPath: string, container: string) => {
    const result = await dialog.showSaveDialog({ defaultPath: currentPath, filters: [{ name: container.toUpperCase(), extensions: [container] }] })
    return result.canceled ? null : result.filePath
  })
  // A source a `<video>` cannot decode is played through a PROXY, and this is the one place every route
  // into the frame-accurate helper passes: the queue rail, the editor, the clip menu. A DXV, a Hap, a
  // ProRes — FFMPEG reads them and Chromium does not, so the helper used to be handed a file AVFoundation
  // could not open either, and it showed a black window with no explanation at all. The proxy is built at
  // the SOURCE's rate and size, so the helper's frame grid and in/out points still mean the source's frames.
  //
  // `null` is the one answer that has to be said out loud rather than played a black frame about.
  ipcMain.handle('quick-look', async (_, targetPath: string, taskId?: string, trimStart?: number, trimEnd?: number, sourceIndex?: number, stillMode?: boolean, screenshotDirectory?: string, timestampDisplayMode?: 'timestamp' | 'framestamp', sequenceFps?: number, sequenceFrameCount?: number) => {
    const helperTarget = await previewProxyFor(targetPath, previewProxyDeps())
    if (helperTarget == null) {
      logEvent('quick-look', 'preview proxy could not be built', { targetPath })
      return { proxyFailed: true }
    }
    // The helper reports the file it was GIVEN, and it was given the proxy; the in/out points it reports
    // belong to the SOURCE, so the path is mapped back before it is forwarded. Filing them against the
    // proxy would lose them the moment the proxy was rebuilt.
    const reportPath = (reported: string) => (helperTarget !== targetPath && reported === helperTarget ? targetPath : reported)
    const helperSourceName = stillMode ? 'quicklook-lite.swift' : 'quicklook-preview.swift'
    // Packaged builds unpack the Swift helpers from the asar archive: swiftc runs
    // as a native process and cannot read a path inside app.asar, and Electron's
    // fs shim would otherwise resolve the asar path successfully and hand swiftc
    // an unreadable file. Prefer the unpacked copy. When no archive is in play
    // (development), getAppPath() has no .asar segment and this is the repo root.
    const unpackedRoot = app.getAppPath().replace(/app\.asar([\\/]|$)/, 'app.asar.unpacked$1')
    const sourceRoots = [
      path.join(unpackedRoot, 'electron'),
      path.join(__dirname, '../electron'),
      path.resolve(process.cwd(), 'electron'),
    ]
    // The preview helper is two files: its own, and the ruler arithmetic, which lives apart so it can be
    // asserted without a window. swiftc takes them as one program. The still helper needs only its own.
    const sourceNames = stillMode ? [helperSourceName] : [helperSourceName, 'quicklook-scale.swift']
    const sources = sourceRoots.map((root) => sourceNames.map((name) => path.join(root, name))).find((group) => group.every((file) => fs.existsSync(file)))
    const source = sources?.[0]
    try {
      if (!source || !sources) throw new Error(`Quick Look helper source not found. Checked: ${sourceRoots.map((root) => path.join(root, helperSourceName)).join(', ')}`)
      // The helper binary is named after the CONTENTS of the sources that make it, not after their
      // timestamps. This is the one place the app shells out to a compiled program, and a stale binary is
      // indistinguishable from stale code when it happens: the window opens, everything looks right, and
      // the change that was just made is simply not in it. That has cost real time here more than once. A
      // name that follows the source makes running an old one impossible rather than merely unlikely, and
      // it means the rebuild question is answered by the name rather than by a comparison of clocks.
      const base = stillMode ? 'stitch-up-quicklook-lite' : 'stitch-up-quicklook'
      const stamp = createHash('sha1')
        .update(sources.map((file) => fs.readFileSync(file)).reduce((all, contents) => Buffer.concat([all, contents]), Buffer.alloc(0)))
        .digest('hex')
        .slice(0, HELPER_STAMP_LENGTH)
      const helper = path.join(os.tmpdir(), `${base}-${stamp}`)
      logEvent('quick-look', 'starting native helper', { source, helper, targetPath, stillMode })
      if (!fs.existsSync(helper)) {
        logEvent('quick-look', 'building native helper', { helper })
        await buildHelper(helper, sources)
        // Every build from an earlier revision is dead weight AND a trap, since the stamped name is only worth
        // anything while the old names are gone. Swept here, where the directory is already being touched,
        // rather than on every open.
        try {
          const current = path.basename(helper)
          const stamped = new RegExp(`^${base}-[0-9a-f]{${HELPER_STAMP_LENGTH}}$`)
          for (const entry of fs.readdirSync(os.tmpdir())) {
            if (entry === current || !(stamped.test(entry) || entry === base)) continue
            try { fs.rmSync(path.join(os.tmpdir(), entry), { force: true }) } catch { /* another session may hold it */ }
          }
        } catch { /* a temp directory that cannot be listed is not a reason to refuse to open a window */ }
      }
      fs.chmodSync(helper, 0o755)
      const child = spawn(helper, [helperTarget, taskId || '', trimStart == null ? '' : String(trimStart), trimEnd == null ? '' : String(trimEnd), sourceIndex == null ? '0' : String(sourceIndex), stillMode ? 'still' : '', screenshotDirectory || '', timestampDisplayMode === 'framestamp' ? 'framestamp' : 'timestamp', sequenceFps == null ? '' : String(sequenceFps), sequenceFrameCount == null ? '' : String(sequenceFrameCount)], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.once('error', (error) => logEvent('quick-look', 'native helper process error', { error: String(error), targetPath }))
      child.once('exit', (code, signal) => {
        if (code && code !== 143) logEvent('quick-look', 'native helper exited', { code, signal, targetPath })
      })
      child.unref()
      child.stdout?.on('data', (chunk: Buffer) => {
        const line = String(chunk).trim()
        if (line.startsWith('STITCH_TRIMMED:')) {
          const payload = line.slice('STITCH_TRIMMED:'.length)
          const separator = payload.indexOf(':')
          const returnedTaskId = separator >= 0 ? payload.slice(0, separator) : ''
          const returnedPath = separator >= 0 ? payload.slice(separator + 1) : payload
          if (returnedTaskId && returnedPath) mainWindow?.webContents.send('quicklook-trimmed', { taskId: returnedTaskId, path: reportPath(returnedPath) })
        }
        if (line.startsWith('STITCH_POINTS:')) {
          const payload = line.slice('STITCH_POINTS:'.length)
          const parts = payload.split(':')
          const returnedTaskId = parts.shift() || ''
          const sourceIndex = Number(parts.pop())
          const end = Number(parts.pop())
          const start = Number(parts.pop())
          const returnedPath = parts.join(':')
          if (returnedTaskId && returnedPath && Number.isFinite(start) && Number.isFinite(end)) mainWindow?.webContents.send('quicklook-points', { taskId: returnedTaskId, path: reportPath(returnedPath), start, end, sourceIndex: Number.isFinite(sourceIndex) ? sourceIndex : 0 })
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const message = String(chunk).trim()
        if (message) logEvent('quick-look', 'native helper stderr', { message, targetPath })
      })
      return { proxyFailed: false }
    } catch (error) {
      logEvent('quick-look', 'native helper failed to start', { error: String(error), targetPath })
      return { proxyFailed: false }
    }
  })

  // The file the editor's monitor should play a source from: the source itself when a `<video>` can decode
  // it, and otherwise a built-and-remembered H.264 proxy. `null` means a proxy was needed and could not be
  // built, which is the one answer the window has to say out loud rather than play a black frame about.
  ipcMain.handle('preview-proxy-for', async (_, filePath: string) => previewProxyFor(filePath, previewProxyDeps()))

  /**
   * A text file's contents — a subtitle, for the cues the editor shows and the card reveals.
   *
   * Bounded, because this is a file a reader picked rather than one this app wrote: a caption file of more than a few
   * megabytes is not a caption file, and reading it into the window would be a way to hang it.
   */
  ipcMain.handle('read-text-file', async (_, filePath: string) => {
    try {
      const stats = fs.statSync(filePath)
      if (!stats.isFile() || stats.size > 8 * 1024 * 1024) return null
      return fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      logEvent('ipc', 'text read failed', { filePath, error: String(error) })
      return null
    }
  })

  /** Where a download goes when the reader does not choose: the system's own Downloads folder. */
  ipcMain.handle('downloads-directory', () => app.getPath('downloads'))

  /**
   * The microphone, asked for before a take rather than at the moment the first sample arrives.
   *
   * macOS answers this itself, and an app that has never asked cannot capture: `askForMediaAccess` is what puts
   * the system's own dialog up and records the answer, and asking it here (in the main process, where Electron's
   * TCC bridge lives) means the window knows whether it may open a capture before it builds one.
   */
  ipcMain.handle('request-microphone', async () => {
    if (process.platform !== 'darwin') return true
    try {
      if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true
      return await systemPreferences.askForMediaAccess('microphone')
    } catch (error) {
      logEvent('recording', 'microphone permission failed', { error: String(error) })
      return false
    }
  })

  /**
   * A recorded take, written as a WAV in the app's own recordings folder.
   *
   * Chromium's recorder writes WebM/Opus, which is a PICTURE container to this app's own media rules — a file with
   * no frame in it would be filed as a source with no picture and drawn as a broken video. One conversion, with the
   * app's own ffmpeg, gives a take every reader already speaks: 48 kHz, stereo, 16-bit. The take is kept under
   * `userData`, not the preview cache, because it is the reader's material and CLEAR CACHE must never take it.
   */
  ipcMain.handle('save-recording', async (_, taskId: string, data: ArrayBuffer, mimeType: string, seconds?: number) => {
    const id = String(taskId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'take'
    const directory = path.join(app.getPath('userData'), 'recordings')
    const extension = /ogg/i.test(String(mimeType || '')) ? 'ogg' : 'webm'
    const input = path.join(os.tmpdir(), `stitch_take_${id}_${Date.now()}.${extension}`)
    try {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(input, Buffer.from(data))
      const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-').replace(' ', '-')
      const output = uniquePath(path.join(directory, `Take ${stamp}.wav`), fs.existsSync)
      // HELD TO THE MEASURED LENGTH. A recorder's own stream runs on past the moment the take was stopped by
      // whole packets, so the file it writes is longer than the take that was actually spoken. The renderer counts
      // the milliseconds a take was recording and the trim takes the rail back to exactly that figure. A take that
      // measures nothing (an older caller) is written whole.
      const held = Number(seconds)
      const trim = Number.isFinite(held) && held > 0.05 ? ['-t', held.toFixed(3)] : []
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', ...trim, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', output], 120000, FFMPEG_BINARY)
      logEvent('recording', 'take saved', { taskId: id, path: output })
      return { path: output }
    } catch (error) {
      logEvent('recording', 'take could not be saved', { taskId: id, error: String(error) })
      return { path: null, error: String(error) }
    } finally {
      try { fs.unlinkSync(input) } catch { /* never written, or already gone */ }
    }
  })

  /**
   * A link, downloaded into a folder the reader chose, and answered with the files it wrote.
   *
   * The result is NOT registered with the preview cache: a downloaded video belongs to the reader, and CLEAR CACHE
   * must not take it. Progress is pushed to the window as a percentage, because the download is the slow part and the
   * window is where it was asked for.
   */
  ipcMain.handle('download-youtube', async (_, options: { url?: string; directory?: string; quality?: string; previewSafe?: boolean; subtitles?: boolean }) => {
    const url = String(options?.url || '').trim()
    const directory = options?.directory || app.getPath('downloads')
    if (!/^https?:\/\//i.test(url)) return { files: [] as string[], error: 'That is not a link.' }
    logEvent('youtube', 'download requested', { url, directory, binary: YTDLP_BINARY })
    try {
      const files = await downloadYouTube({
        url,
        directory,
        ffmpegDirectory: path.dirname(FFMPEG_BINARY),
        // What was asked for — a ceiling for the picture, or a sound on its own — and the preview-safe codec request,
        // which is what makes the result play in Finder's Quick Look and in this app's own helper.
        quality: options?.quality || 'best',
        previewSafe: options?.previewSafe !== false,
        subtitles: options?.subtitles === true,
        onProgress: (progress) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('youtube-progress', progress) },
      })
      // NAMED FOR WHAT THEY ARE. The probe's own figures go into the name — `Title [1920x1080].mp4`, `Title [48kHz
      // 128k].m4a` — so two downloads of one link are two files that can be told apart, and so a file says its size
      // without being opened. A name already taken gets a copy number rather than overwriting something.
      const named: string[] = []
      for (const file of files) {
        try {
          const suffix = specSuffix(await probeFile(file))
          if (!suffix) { named.push(file); continue }
          const target = uniquePath(withSpecSuffix(file, suffix), fs.existsSync)
          if (target !== file) {
            // THE SUBTITLES WERE NAMED FOR THE FILE AS YT-DLP WROTE IT. Renaming only the media would orphan
            // them: `Title.en.srt` stops belonging to `Title [1920x1080].mp4` for this app AND for every player
            // that matches a subtitle by its name. They follow the file to its new base, before the window is
            // told what arrived — and before it goes looking for a subtitle beside it.
            let siblings: string[] = []
            try {
              const directory = path.dirname(file)
              siblings = fs.readdirSync(directory).map((entry) => path.join(directory, entry))
            } catch (error) {
              logEvent('youtube', 'could not list the download folder for subtitles', { file, error: String(error) })
            }
            fs.renameSync(file, target)
            subtitleSidecarsFor(file, target, siblings).forEach(({ from, to }) => {
              try {
                // A sidecar already sitting on the new name belongs to something else: never destroy it.
                if (!fs.existsSync(to)) fs.renameSync(from, to)
              } catch (error) {
                logEvent('youtube', 'could not rename a subtitle beside a download', { from, to, error: String(error) })
              }
            })
          }
          named.push(target)
        } catch (error) {
          logEvent('youtube', 'could not name a download', { file, error: String(error) })
          named.push(file)
        }
      }
      logEvent('youtube', 'download finished', { files: named.length })
      return { files: named }
    } catch (error) {
      logEvent('youtube', 'download failed', { error: String(error) })
      return { files: [] as string[], error: String(error) }
    }
  })

  /**
   * The published releases' notes, for WHAT'S NEW.
   *
   * Read from the releases API rather than kept in the app: the notes already live on the release, and a second copy
   * in the bundle is a second thing to keep in step. Offline, the page says so and the app goes on.
   */
  ipcMain.handle('release-notes', async () => {
    try {
      const response = await net.fetch(`https://api.github.com/repos/desillusionist/Stitch-Up-Media/releases?per_page=10`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `stitch-up-media/${app.getVersion()}` },
      })
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
      return releaseNotesFrom(await response.json())
    } catch (error) {
      logEvent('update', 'release notes failed', { error: String(error) })
      return []
    }
  })

  ipcMain.handle('open-path', async (_, targetPath: string) => {
    shell.openPath(targetPath)
  })

  ipcMain.handle('show-item-in-folder', async (_, targetPath: string) => {
    shell.showItemInFolder(targetPath)
  })

  ipcMain.handle('get-settings', async () => {
    return queueManager?.getSettings()
  })

  const appStatePath = () => path.join(app.getPath('userData'), 'stitch-up-media-state.json')
  ipcMain.handle('load-app-state', async () => {
    try {
      if (!fs.existsSync(appStatePath())) return null
      const saved = JSON.parse(fs.readFileSync(appStatePath(), 'utf8'))
      if (saved?.settings) queueManager?.updateSettings(saved.settings)
      return saved
    } catch (error) {
      logEvent('main', 'Failed to load app state', { error: String(error) })
      return null
    }
  })
  ipcMain.handle('save-app-state', async (_, state: { tasks: QueueTask[]; settings: AppSettings }) => {
    try {
      const destination = appStatePath()
      const temporary = `${destination}.tmp`
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      // A SAVE IS NOT SUPPOSED TO EMPTY THE QUEUE. If the list arriving is empty while the file on disk still
      // holds jobs, the write is SKIPPED and said so: whatever emptied the window's list — a failed read, a
      // race, a bug — must not take the jobs on disk with it. The trade is that clearing the queue ENTIRELY
      // does not persist while the file holds jobs; losing every job to a transient is the worse of the two.
      try {
        if (Array.isArray(state?.tasks) && state.tasks.length === 0 && fs.existsSync(destination)) {
          const existing = JSON.parse(fs.readFileSync(destination, 'utf8'))
          if (Array.isArray(existing?.tasks) && existing.tasks.length > 0) {
            logEvent('main', 'refusing to save an empty queue over a populated one', { existing: existing.tasks.length })
            return
          }
        }
      } catch { /* an unreadable existing file is not a reason to refuse the save */ }
      // The file being replaced is kept as a backup first. A save is not supposed to lose the queue, but if one
      // ever does — a bad payload, an empty list written over a full one — the jobs are still on disk to be
      // recovered rather than being gone for good.
      try { if (fs.existsSync(destination)) fs.copyFileSync(destination, `${destination}.bak`) } catch { /* a first save has nothing to back up */ }
      fs.writeFileSync(temporary, JSON.stringify({ ...state, savedAt: new Date().toISOString() }, null, 2), 'utf8')
      fs.renameSync(temporary, destination)
    } catch (error) {
      logEvent('main', 'Failed to save app state', { error: String(error) })
    }
  })

  ipcMain.handle('save-settings', async (_, settings: AppSettings) => {
    queueManager?.updateSettings(settings)
    // Settings are persisted by the main window, which owns the app-state file, so a change made in
    // another window has to reach it or it lives only in this process's memory. That was invisible
    // while the queue was the only thing that ever changed a setting.
    mainWindow?.webContents.send('settings-changed', settings)
  })

  ipcMain.handle('clear-cache', async (_, directory?: string) => {
    const targets = [directory ? path.resolve(directory) : path.join(app.getPath('temp'), 'Stitch Up Media'), path.join(os.tmpdir(), 'Stitch Up Media')]
    let deleted = 0
    const previewRegistry = path.join(app.getPath('userData'), 'generated-preview-paths.json')
    try {
      const generated = fs.existsSync(previewRegistry) ? JSON.parse(fs.readFileSync(previewRegistry, 'utf8')) : []
      for (const generatedPath of Array.isArray(generated) ? generated : []) {
        if (typeof generatedPath === 'string' && fs.existsSync(generatedPath)) { fs.rmSync(generatedPath, { force: true }); deleted++ }
      }
      fs.rmSync(previewRegistry, { force: true })
    } catch {}
    for (const target of [...new Set(targets)]) {
      try {
        if (fs.existsSync(target)) {
          for (const entry of fs.readdirSync(target)) {
            fs.rmSync(path.join(target, entry), { recursive: true, force: true })
            deleted++
          }
        }
        for (const entry of fs.readdirSync(path.dirname(target))) {
          if (entry.startsWith('stitch-up-image-sequence-') && entry.endsWith('.mp4')) {
            fs.rmSync(path.join(path.dirname(target), entry), { force: true }); deleted++
          }
        }
      } catch (error) {
        logEvent('main', 'Failed to clear cache', { target, error: String(error) })
      }
    }
    return { deleted }
  })

  ipcMain.handle('get-system-load', async () => {
    return { cpuPercent: 12, isThrottled: false }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
// A quit is not a question. Every window closes without asking on the way out, which is what stops the
// EDIT JOB window's own close handler from holding the app open by asking a question as it leaves.
app.on('before-quit', () => { editJobClosing = true })
