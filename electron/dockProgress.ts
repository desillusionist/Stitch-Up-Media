/**
 * THE DOCK'S PROGRESS BAR, driven by everything being encoded.
 *
 * macOS has ONE bar per app, not one per window or per job, so the figure shown is the MEAN of the live jobs: two
 * encodes at 20% and 60% read 40% on the icon, and the bar clears when the LAST one ends. A queue that stopped to
 * clear on its first completion would hide work that is still running.
 *
 * WHY THIS IS NOT SET FROM EVERY PROGRESS EVENT: ffmpeg reports several times a second, and a Dock tile redrawn that
 * often is work the reader cannot even read. An update is let through at most every `THROTTLE_MS`, unless the figure
 * MOVED by `JUMP` or more — dropping a visible jump is what makes a bar look frozen, so a real step always wins over
 * the clock.
 *
 * THE CEILING IS NOT 1. A progress event is not the end of the process: ffmpeg can report the last frame a moment
 * before it exits, and a bar that reached full while the file was still being written would be a lie. Updates stop at
 * `CEILING`; only `finish` clears the bar.
 *
 * The sink takes Electron's own vocabulary: `0..1` is a value, `-1` removes the bar. `electron/main.ts` hands it to
 * `BrowserWindow.setProgressBar`, which on macOS draws into the Dock tile (the recipe's AppKit work is for Tauri;
 * Electron has this first-class).
 */
export type DockSink = (progress: number) => void

/** What the queue asks of the bar. A no-op object is the default so the manager can be built without one. */
export interface DockReporter {
  update: (taskId: string, fraction: number) => void
  finish: (taskId: string) => void
}

const THROTTLE_MS = 200
const JUMP = 0.06
const CEILING = 0.99

export class DockProgress implements DockReporter {
  /** Each live job's own fraction, by task id. A job is live from its first progress event to its `finish`. */
  private live = new Map<string, number>()
  private lastSentAt = Number.NEGATIVE_INFINITY
  /** What the sink was last told: `-1` is cleared, `-2` is "never shown". */
  private lastSent = -2

  constructor(private sink: DockSink, private now: () => number = () => Date.now()) {}

  /** One job's progress, as a fraction of its own output. A value that is not a number is ignored rather than shown. */
  update(taskId: string, fraction: number): void {
    if (!Number.isFinite(fraction)) return
    this.live.set(taskId, Math.max(0, Math.min(CEILING, fraction)))
    this.publish(false)
  }

  /** A job ended — done, failed or cancelled. The bar clears with the last one, whatever the reason was. */
  finish(taskId: string): void {
    this.live.delete(taskId)
    if (this.live.size === 0) {
      // Only a bar that is actually showing is cleared; a job that ended before its first update leaves nothing.
      if (this.lastSent >= 0) {
        this.lastSentAt = this.now()
        this.lastSent = -1
        this.sink(-1)
      }
      return
    }
    this.publish(true)
  }

  private publish(force: boolean): void {
    if (!this.live.size) return
    let total = 0
    for (const value of this.live.values()) total += value
    const mean = total / this.live.size
    const at = this.now()
    // A real jump is shown whatever the clock says; otherwise the clock throttles.
    if (!force && at - this.lastSentAt < THROTTLE_MS && Math.abs(mean - this.lastSent) < JUMP) return
    this.lastSentAt = at
    this.lastSent = mean
    this.sink(mean)
  }
}
