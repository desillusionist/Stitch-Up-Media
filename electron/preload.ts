import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { QueueTask, MediaProbeInfo, AppSettings, EditJobPatch, SourceFit } from '../src/types'

export interface IElectronAPI {
  probeMedia: (filePath: string) => Promise<MediaProbeInfo>
  selectFiles: () => Promise<string[]>
  /**
   * Files Finder handed over through its "Open With…" list — or that a second launch forwarded here — waiting
   * for the ADD MEDIA confirmation.
   *
   * A PULL, and it DRAINS: the file can arrive before this window's renderer has mounted, so asking on mount
   * is what catches it, and taking the files away as they are read is what stops a reload from asking the
   * reader the same question about the same file again.
   */
  getOpenFiles: () => Promise<string[]>
  /**
   * A file was opened with the app. A wake-up, not the files: the subscriber answers it with `getOpenFiles`.
   *
   * A push that carried the paths would deliver them twice — once pushed, once pulled — and a push sent before
   * the renderer mounted would be lost, which is exactly what the pull exists to survive.
   */
  onOpenFiles: (callback: () => void) => () => void
  /** One image, for a drawing to sit on. Its own picker so a sound cannot be chosen for a picture. */
  selectImage: () => Promise<string | null>
  /**
   * One still of a drawing in the current style, as a data URL, for the editor's monitor.
   *
   * The export's own graph builds it, so the design being judged is the design that will be encoded.
   */
  visualizationStill: (options: {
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
  }) => Promise<string | null>
  expandMediaPaths: (paths: string[]) => Promise<string[]>
  createImageSequencePreview: (paths: string[], options?: { fps?: number; stillSeconds?: number; duration?: number }) => Promise<string | null>
  findImageSiblings: (path: string) => Promise<string[]>
  listSiblingFiles: (filePath: string) => Promise<string[]>
  getPathsTotalSize: (filePaths: string[]) => Promise<number>
  pathExists: (filePath: string) => Promise<boolean>
  /** Frames of a clip at given absolute source times, composited as the export will show them. */
  framesAt: (filePath: string, options?: {
    times?: number[]
    fps?: number
    /** Everything that changes the picture, so a frame is never served for another placement. */
    signature?: string
    /** The output frame the clip is placed in, and the clip's own pixel size. */
    frame?: { width: number; height: number }
    source?: { width: number; height: number }
    fit?: SourceFit
    crop?: { left: number; top: number; right: number; bottom: number }
    /**
     * What the frame is cached by: the SOURCE the picture belongs to, which for a sequence is not
     * the file it is read out of. A generated clip is rebuilt under a new name, and a cache keyed on
     * that name was thrown away with it, so every tile was extracted again for an unchanged picture.
     */
    cacheId?: string
  }) => Promise<string[]>
  /** A file's audio as peaks for the timeline's waveform, or null when it has none. */
  waveformFor: (filePath: string) => Promise<number[] | null>
  /**
   * A multi-channel sound's channels, as one mono file each — the EXTRACT STEMS action.
   *
   * Empty where the source has fewer than two channels, and empty where the extraction failed: the caller shows that
   * as "nothing to split" rather than as a crash, because a file whose sound cannot be read is not an error state the
   * queue has a place for.
   */
  extractStems: (filePath: string) => Promise<string[]>
  selectOutputDir: () => Promise<string | null>
  startTask: (task: QueueTask) => Promise<{ success: boolean; error?: string }>
  startSelectedTasks: (tasks: QueueTask[]) => Promise<{ success: boolean; error?: string }>
  cancelTask: (taskId: string) => Promise<void>
  setQueueRunning: (running: boolean) => Promise<void>
  onProgress: (callback: (taskId: string, progressData: any) => void) => () => void
  onTaskCompleted: (callback: (taskId: string) => void) => () => void
  onTaskError: (callback: (taskId: string, error: string) => void) => () => void
  openPath: (path: string) => Promise<void>
  quickLook: (path: string, taskId?: string, trimStart?: number, trimEnd?: number, sourceIndex?: number, stillMode?: boolean, screenshotDirectory?: string, timestampDisplayMode?: 'timestamp' | 'framestamp', sequenceFps?: number, sequenceFrameCount?: number) => Promise<{ proxyFailed?: boolean }>
  /**
   * The file the monitor should play a source from.
   *
   * The source itself when a `<video>` can decode it, and otherwise a built-and-remembered H.264 proxy at the
   * source's own size and rate. `null` means a proxy was needed and could not be built.
   */
  previewProxyFor: (filePath: string) => Promise<string | null>
  onQuickLookTrimmed: (callback: (taskId: string, path: string) => void) => () => void
  onQuickLookPoints: (callback: (taskId: string, path: string, start: number, end: number, sourceIndex: number) => void) => () => void
  /** Applies a per-source timing change at once, without waiting for the EDIT JOB to be applied. */
  applySourceTiming: (taskId: string, sourceKey: string, override: { fps?: number; seconds?: number }) => Promise<void>
  onSourceTiming: (callback: (taskId: string, sourceKey: string, override: { fps?: number; seconds?: number }) => void) => () => void
  /** Tells the queue a generated clip exists, so it survives the window that built it. */
  rememberPreview: (taskId: string, sourceKey: string, previewPath: string) => Promise<void>
  /**
   * The EDIT JOB window's own close button was pressed, and the window is holding itself open.
   *
   * The renderer answers it the way the CANCEL button is answered: keep editing, or discard and
   * close. Subscribing is what makes the window closable at all, so the reply is not optional.
   */
  onEditJobCloseRequested: (callback: () => void) => () => void
  onSequencePreviewReady: (callback: (taskId: string, sourceKey: string, previewPath: string) => void) => () => void
  selectOutputFilename: (path: string, container: string) => Promise<string | null>
  showItemInFolder: (path: string) => Promise<void>
  getSettings: () => Promise<AppSettings>
  saveSettings: (settings: AppSettings) => Promise<void>
  /** A subtitle's own text, for the cues the card's CC icon and the CAPTIONS editor read. Null where it cannot be read. */
  readTextFile: (filePath: string) => Promise<string | null>
  /** Where a download goes when the reader does not choose: the system's Downloads folder. */
  downloadsDirectory: () => Promise<string>
  /**
   * Download a link into a folder, answering with the files written — empty with an `error` where it failed.
   *
   * The file is written by yt-dlp on this machine, so what arrives is real media the queue can probe.
   */
  downloadYouTube: (options: { url: string; directory?: string; quality?: string; previewSafe?: boolean; subtitles?: boolean }) => Promise<{ files: string[]; error?: string }>
  /**
   * How a download is going: one file's percentage, and — in a playlist — which item of how many.
   *
   * `percent: null` means it is between phases, which is not the same as zero.
   */
  onYouTubeProgress: (callback: (progress: { percent: number | null; item?: number; total?: number }) => void) => () => void
  /**
   * Asks macOS for the microphone, answering whether it may be opened.
   *
   * The question is the system's, not the app's: the renderer cannot ask for a take until TCC has an answer, and a
   * refused answer must be a clean "no" rather than a capture that silently records nothing.
   */
  requestMicrophone: () => Promise<boolean>
  /**
   * Saves a recorded take as a 48 kHz stereo WAV in the app's own recordings folder, answering its path.
   *
   * The take arrives as the recorder's own bytes — WebM/Opus, which is what Chromium writes — and is CONVERTED
   * here, because a `.webm` is a picture container to this app's own media rules and a microphone recorded no
   * picture. A failure answers with an error rather than a path, so the window can say what went wrong.
   */
  saveRecording: (taskId: string, data: ArrayBuffer, mimeType: string, seconds?: number) => Promise<{ path: string | null; error?: string }>
  /** The published releases' notes, newest first, for WHAT'S NEW. Empty where GitHub could not be reached. */
  releaseNotes: () => Promise<Array<{ version: string; notes: string; publishedAt: string }>>
  /** This app's own version, as the bundle carries it. */
  appVersion: () => Promise<string>
  /**
   * Compares the running version with the newest published release.
   *
   * The whole flow lives in the main process — it asks, downloads, mounts the disk image and opens its Finder
   * window — so what comes back is only what happened, for a caller that wants to print it. Nothing is downloaded
   * unless the reader picks Download in the dialog.
   */
  checkForUpdate: () => Promise<{ status: 'busy' | 'newer' | 'current' | 'error'; current: string; latest?: string; error?: string; downloaded?: boolean; mountPath?: string }>
  /**
   * How a download is going: downloading with byte counts, mounting, done with the mount path, or error.
   *
   * A push rather than a pull because a download has no end the caller can wait on without holding a dialog open:
   * the window shows it and goes on.
   */
  onUpdateProgress: (callback: (progress: { phase: 'downloading' | 'mounting' | 'done' | 'error'; version?: string; received?: number; total?: number; mountPath?: string; error?: string }) => void) => () => void
  /** Settings changed in another window, so the app-state file can be brought up to date. */
  onSettingsChanged: (callback: (settings: AppSettings) => void) => () => void
  clearCache: (directory?: string) => Promise<{ deleted: number }>
  loadAppState: () => Promise<{ tasks: QueueTask[]; settings: AppSettings } | null>
  saveAppState: (state: { tasks: QueueTask[]; settings: AppSettings }) => Promise<void>
  getSystemLoad: () => Promise<{ cpuPercent: number; isThrottled: boolean }>
  diagnosticLog: (message: string, details?: unknown) => Promise<void>
  getPathForFile: (file: File) => string
  openEditJob: (task: QueueTask) => Promise<void>
  /**
   * The job this window is editing, for a renderer that has just mounted and cannot yet be pushed to.
   *
   * The push on load races the window's subscription, which is what left the editor on its WAITING line
   * on a re-created window. The window pulls this on mount and on focus instead.
   */
  getEditJobTask: () => Promise<QueueTask | null>
  onEditJobTask: (callback: (task: QueueTask) => void) => () => void
  syncEditJobTask: (task: QueueTask) => Promise<void>
  applyEditJob: (patch: EditJobPatch, close?: boolean) => Promise<void>
  onEditJobApplied: (callback: (patch: EditJobPatch) => void) => () => void
  cancelEditJob: () => Promise<void>
  /**
   * Takes a source out of the job the editor is editing, by its path and its place in the job.
   *
   * The queue owns the job, so this asks rather than does: the main process hands the request to the
   * queue window, which removes the source and sends the job back. The index is carried as well as
   * the path because the same file can appear twice in one job, and taking out "the file" would take
   * out the wrong one of them.
   */
  removeEditJobSource: (taskId: string, sourcePath: string, sourceIndex: number) => Promise<void>
  onEditJobRemoveSource: (callback: (payload: { taskId: string; sourcePath: string; sourceIndex: number }) => void) => () => void
  onQueueFinished: (callback: () => void) => () => void
  /**
   * A keyboard command the WINDOW cannot receive for itself, because macOS's menu owns the shortcut.
   *
   * Cmd+M is MINIMISE in the Window menu, and a menu accelerator is handled before the page; the editor window
   * suppresses that and forwards the command here. Nothing else uses it, so the name is a plain string rather than
   * a union the main process would have to import.
   */
  onEditorShortcut: (callback: (name: string) => void) => () => void
}

const api: IElectronAPI = {
  probeMedia: (filePath: string) => ipcRenderer.invoke('probe-media', filePath),
  selectFiles: () => ipcRenderer.invoke('select-files'),
  getOpenFiles: () => ipcRenderer.invoke('get-open-files'),
  onOpenFiles: (callback) => {
    const handler = () => callback()
    ipcRenderer.on('open-files', handler)
    return () => ipcRenderer.removeListener('open-files', handler)
  },
  selectImage: () => ipcRenderer.invoke('select-image'),
  visualizationStill: (options) => ipcRenderer.invoke('visualization-still', options),
  expandMediaPaths: (paths: string[]) => ipcRenderer.invoke('expand-media-paths', paths),
  createImageSequencePreview: (paths: string[], options?: { fps?: number; stillSeconds?: number; duration?: number }) => ipcRenderer.invoke('create-image-sequence-preview', paths, options),
  findImageSiblings: (filePath: string) => ipcRenderer.invoke('find-image-siblings', filePath),
  listSiblingFiles: (filePath: string) => ipcRenderer.invoke('list-sibling-files', filePath),
  getPathsTotalSize: (filePaths: string[]) => ipcRenderer.invoke('get-paths-total-size', filePaths),
  pathExists: (filePath: string) => ipcRenderer.invoke('path-exists', filePath),
  framesAt: (filePath: string, options?: { times?: number[]; fps?: number; signature?: string; cacheId?: string; frame?: { width: number; height: number }; source?: { width: number; height: number }; fit?: SourceFit; crop?: { left: number; top: number; right: number; bottom: number } }) => ipcRenderer.invoke('frames-at', filePath, options),
  waveformFor: (filePath: string) => ipcRenderer.invoke('waveform-for', filePath),
  extractStems: (filePath: string) => ipcRenderer.invoke('extract-stems', filePath),
  selectOutputDir: () => ipcRenderer.invoke('select-output-dir'),
  startTask: (task: QueueTask) => ipcRenderer.invoke('start-task', task),
  startSelectedTasks: (tasks: QueueTask[]) => ipcRenderer.invoke('start-selected-tasks', tasks),
  cancelTask: (taskId: string) => ipcRenderer.invoke('cancel-task', taskId),
  setQueueRunning: (running: boolean) => ipcRenderer.invoke('set-queue-running', running),
  onProgress: (callback) => {
    const handler = (_: any, { taskId, progressData }: any) => callback(taskId, progressData)
    ipcRenderer.on('task-progress', handler)
    return () => ipcRenderer.removeListener('task-progress', handler)
  },
  onTaskCompleted: (callback) => {
    const handler = (_: any, { taskId }: any) => callback(taskId)
    ipcRenderer.on('task-completed', handler)
    return () => ipcRenderer.removeListener('task-completed', handler)
  },
  onTaskError: (callback) => {
    const handler = (_: any, { taskId, error }: any) => callback(taskId, error)
    ipcRenderer.on('task-error', handler)
    return () => ipcRenderer.removeListener('task-error', handler)
  },
  openPath: (path: string) => ipcRenderer.invoke('open-path', path),
  quickLook: (path: string, taskId?: string, trimStart?: number, trimEnd?: number, sourceIndex?: number, stillMode?: boolean, screenshotDirectory?: string, timestampDisplayMode?: 'timestamp' | 'framestamp', sequenceFps?: number, sequenceFrameCount?: number) => ipcRenderer.invoke('quick-look', path, taskId, trimStart, trimEnd, sourceIndex, stillMode, screenshotDirectory, timestampDisplayMode, sequenceFps, sequenceFrameCount),
  previewProxyFor: (filePath: string) => ipcRenderer.invoke('preview-proxy-for', filePath),
  onQuickLookTrimmed: (callback) => {
    const handler = (_: any, payload: { taskId: string; path: string }) => callback(payload.taskId, payload.path)
    ipcRenderer.on('quicklook-trimmed', handler)
    return () => ipcRenderer.removeListener('quicklook-trimmed', handler)
  },
  onQuickLookPoints: (callback) => {
    const handler = (_: any, payload: { taskId: string; path: string; start: number; end: number; sourceIndex: number }) => callback(payload.taskId, payload.path, payload.start, payload.end, payload.sourceIndex)
    ipcRenderer.on('quicklook-points', handler)
    return () => ipcRenderer.removeListener('quicklook-points', handler)
  },
  rememberPreview: (taskId: string, sourceKey: string, previewPath: string) => ipcRenderer.invoke('remember-preview', taskId, sourceKey, previewPath),
  onEditJobCloseRequested: (callback) => {
    const handler = () => callback()
    ipcRenderer.on('edit-job-close-requested', handler)
    return () => ipcRenderer.removeListener('edit-job-close-requested', handler)
  },
  onSequencePreviewReady: (callback) => {
    const handler = (_: any, payload: { taskId: string; sourceKey: string; previewPath: string }) => callback(payload.taskId, payload.sourceKey, payload.previewPath)
    ipcRenderer.on('sequence-preview-ready', handler)
    return () => ipcRenderer.removeListener('sequence-preview-ready', handler)
  },
  applySourceTiming: (taskId: string, sourceKey: string, override: { fps?: number; seconds?: number }) => ipcRenderer.invoke('apply-source-timing', taskId, sourceKey, override),
  onSourceTiming: (callback) => {
    const handler = (_: any, payload: { taskId: string; sourceKey: string; override: { fps?: number; seconds?: number } }) => callback(payload.taskId, payload.sourceKey, payload.override)
    ipcRenderer.on('source-timing', handler)
    return () => ipcRenderer.removeListener('source-timing', handler)
  },
  selectOutputFilename: (path: string, container: string) => ipcRenderer.invoke('select-output-filename', path, container),
  showItemInFolder: (path: string) => ipcRenderer.invoke('show-item-in-folder', path),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('save-settings', settings),
  readTextFile: (filePath: string) => ipcRenderer.invoke('read-text-file', filePath),
  downloadsDirectory: () => ipcRenderer.invoke('downloads-directory'),
  downloadYouTube: (options: { url: string; directory?: string; quality?: string; previewSafe?: boolean; subtitles?: boolean }) => ipcRenderer.invoke('download-youtube', options),
  requestMicrophone: () => ipcRenderer.invoke('request-microphone'),
  saveRecording: (taskId: string, data: ArrayBuffer, mimeType: string, seconds?: number) => ipcRenderer.invoke('save-recording', taskId, data, mimeType, seconds),
  releaseNotes: () => ipcRenderer.invoke('release-notes'),
  appVersion: () => ipcRenderer.invoke('app-version'),
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  onYouTubeProgress: (callback) => {
    const handler = (_: any, progress: { percent: number | null; item?: number; total?: number }) => callback(progress)
    ipcRenderer.on('youtube-progress', handler)
    return () => ipcRenderer.removeListener('youtube-progress', handler)
  },
  onUpdateProgress: (callback) => {
    const handler = (_: any, progress: { phase: 'downloading' | 'mounting' | 'done' | 'error'; version?: string; received?: number; total?: number; mountPath?: string; error?: string }) => callback(progress)
    ipcRenderer.on('update-progress', handler)
    return () => ipcRenderer.removeListener('update-progress', handler)
  },
  onSettingsChanged: (callback) => {
    const handler = (_: any, settings: AppSettings) => callback(settings)
    ipcRenderer.on('settings-changed', handler)
    return () => ipcRenderer.removeListener('settings-changed', handler)
  },
  clearCache: (directory?: string) => ipcRenderer.invoke('clear-cache', directory),
  loadAppState: () => ipcRenderer.invoke('load-app-state'),
  saveAppState: (state) => ipcRenderer.invoke('save-app-state', state),
  getSystemLoad: () => ipcRenderer.invoke('get-system-load'),
  diagnosticLog: (message, details) => ipcRenderer.invoke('diagnostic-log', message, details),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  openEditJob: (task: QueueTask) => ipcRenderer.invoke('open-edit-job', task),
  getEditJobTask: () => ipcRenderer.invoke('get-edit-job-task'),
  onEditJobTask: (callback) => {
    const handler = (_: any, task: QueueTask) => callback(task)
    ipcRenderer.on('edit-job-task', handler)
    return () => ipcRenderer.removeListener('edit-job-task', handler)
  },
  applyEditJob: (patch: EditJobPatch, close?: boolean) => ipcRenderer.invoke('apply-edit-job', patch, close),
  syncEditJobTask: (task: QueueTask) => ipcRenderer.invoke('sync-edit-job-task', task),
  cancelEditJob: () => ipcRenderer.invoke('cancel-edit-job'),
  removeEditJobSource: (taskId: string, sourcePath: string, sourceIndex: number) => ipcRenderer.invoke('remove-edit-job-source', taskId, sourcePath, sourceIndex),
  onEditJobRemoveSource: (callback) => {
    const handler = (_: any, payload: { taskId: string; sourcePath: string; sourceIndex: number }) => callback(payload)
    ipcRenderer.on('edit-job-remove-source', handler)
    return () => ipcRenderer.removeListener('edit-job-remove-source', handler)
  },
  onEditJobApplied: (callback) => {
    const handler = (_: any, patch: EditJobPatch) => callback(patch)
    ipcRenderer.on('edit-job-applied', handler)
    return () => ipcRenderer.removeListener('edit-job-applied', handler)
  },
  onQueueFinished: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('queue-finished', listener)
    return () => ipcRenderer.removeListener('queue-finished', listener)
  },
  onEditorShortcut: (callback) => {
    const handler = (_: any, name: string) => callback(name)
    ipcRenderer.on('editor-shortcut', handler)
    return () => ipcRenderer.removeListener('editor-shortcut', handler)
  },
}

contextBridge.exposeInMainWorld('electronAPI', api)

declare global {
  interface Window {
    electronAPI?: IElectronAPI
  }
}
