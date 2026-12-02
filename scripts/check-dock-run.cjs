/**
 * The Dock bar, driven by the REAL queue manager and a real ffmpeg encode.
 *
 * `check-dock` verifies the arithmetic with a fake clock and sink; this verifies the WIRING — that a job actually
 * reports progress to the Dock, that the figure stays below a full bar, and that the bar is finished on completion
 * and on a cancel. `setProgressBar` itself has no getter, so the sink here records what main.ts would hand it.
 *
 * Usage: electron scripts/check-dock-run.cjs
 */
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { execFile } = require('node:child_process')
const { app, BrowserWindow } = require('electron')

const { QueueManager } = require('./.manager.cjs')

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-run-'))
const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  execFile(command, args, { maxBuffer: 64 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    if (error) reject(new Error(String(stderr || error.message)))
    else resolve(stdout)
  })
})
const makeClip = async (name, seconds) => {
  const file = path.join(work, name)
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=red:s=160x120:r=15:d=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file])
  return file
}

let failures = 0
const check = (label, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n       ${detail}`}`)
}

const preset = { id: 'p', name: 'P', container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', resolution: 'source', fps: 15, outputMode: 'video' }
const makeTask = (id, source, seconds) => ({
  id, type: 'transcode', status: 'pending', progress: 0,
  sourcePaths: [source], outputDirectory: path.join(work, `${id}-out`), outputFilename: `${id}.mp4`, preset,
  ...(seconds ? { trimPoints: { [`${source}#0`]: { in: 0, out: seconds } } } : {}),
})

const waitFor = async (predicate, timeout = 30000) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 400, height: 300 })
  const calls = []
  const dock = {
    update: (taskId, fraction) => calls.push({ kind: 'update', taskId, fraction }),
    finish: (taskId) => calls.push({ kind: 'finish', taskId }),
  }
  const manager = new QueueManager(() => win, dock)
  manager.updateSettings({ maxConcurrentTasks: 1, notifyOnCompletion: false })

  try {
    const clip = await makeClip('dock-source.mp4', 10)
    fs.mkdirSync(path.join(work, 'done-out'), { recursive: true })
    const done = makeTask('done', clip)
    manager.startSelected([done])
    const finished = await waitFor(() => done.status === 'done')
    const updates = calls.filter((call) => call.kind === 'update' && call.taskId === 'done')
    const finishes = calls.filter((call) => call.kind === 'finish' && call.taskId === 'done')
    check('the encode completes', finished, `status is ${done.status}`)
    check('its progress reaches the Dock', updates.length > 0, JSON.stringify(calls))
    check('and never as a full bar from a progress event', updates.every((call) => call.fraction >= 0 && call.fraction < 1), JSON.stringify(updates.slice(-3)))
    check('the last progress is a real fraction', updates.length > 0 && updates[updates.length - 1].fraction > 0, JSON.stringify(updates.slice(-3)))
    check('and the bar is finished when the job ends', finishes.length >= 1, JSON.stringify(calls.filter((call) => call.kind === 'finish')))
    check('the updates are throttled rather than one per event', updates.length <= 15, `${updates.length} updates`)

    // A SECOND JOB, cancelled in flight: the bar has to clear on the cancel path too, not only on success.
    calls.length = 0
    const long = await makeClip('dock-long.mp4', 30)
    fs.mkdirSync(path.join(work, 'cancel-out'), { recursive: true })
    const cancelled = makeTask('cancelled', long)
    manager.startSelected([cancelled])
    await waitFor(() => cancelled.status === 'encoding' && calls.some((call) => call.kind === 'update'), 8000)
    const sawRunning = calls.some((call) => call.kind === 'update' && call.taskId === 'cancelled')
    manager.cancel('cancelled')
    await new Promise((resolve) => setTimeout(resolve, 300))
    check('a cancelled job had reported progress first', sawRunning, JSON.stringify(calls.map((call) => call.kind)))
    check('and the Dock is cleared for it', calls.some((call) => call.kind === 'finish' && call.taskId === 'cancelled'), JSON.stringify(calls.filter((call) => call.kind === 'finish')))
  } catch (error) {
    failures++
    console.error('HARNESS FAILED', error)
  }

  console.log(failures === 0 ? '\nTHE DOCK BAR FOLLOWS A REAL ENCODE\n' : `\n${failures} DOCK RUN CHECK(S) FAILED\n`)
  try { fs.rmSync(work, { recursive: true, force: true }) } catch {}
  app.exit(failures === 0 ? 0 : 1)
})
