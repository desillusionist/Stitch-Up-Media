import { BrowserWindow, Notification } from 'electron'
import { QueueTask, AppSettings } from '../../src/types'
import { FFmpegEngine } from '../ffmpeg/engine'
import type { DockReporter } from '../dockProgress'

/** A manager built without a Dock (a harness, a second queue) simply has no bar to drive. */
const NO_DOCK: DockReporter = { update: () => undefined, finish: () => undefined }

export class QueueManager {
  private queue: QueueTask[] = []
  private isProcessing = false
  private completedCount = 0
  private errorCount = 0
  private notificationSent = false
  private engine = new FFmpegEngine()
  private activeCount = 0
  private selectedOnly: Set<string> | null = null
  private settings: AppSettings = {
    maxConcurrentTasks: 2,
    useHardwareAcceleration: true,
    notifyOnCompletion: true,
    defaultImageDuration: 10,
    saveTempNextToSource: true,
    pauseOnHighLoad: false,
    sequenceFps: 24,
    defaultImageFps: 25,
    timestampDisplayMode: 'timestamp',
  }

  constructor(private getMainWindow: () => BrowserWindow | null, private dock: DockReporter = NO_DOCK) {}

  public updateSettings(newSettings: AppSettings) {
    this.settings = { ...this.settings, ...newSettings }
  }

  public getSettings(): AppSettings {
    return this.settings
  }

  public enqueue(task: QueueTask) {
    const existingIndex = this.queue.findIndex((item) => item.id === task.id)
    if (existingIndex < 0) this.queue.push(task)
    else if (this.queue[existingIndex].status !== 'encoding') this.queue[existingIndex] = task
  }

  public startSelected(tasks: QueueTask[]) {
    tasks.forEach((task) => this.enqueue(task))
    this.startQueue(tasks.map((task) => task.id))
  }

  public cancel(taskId: string) {
    this.engine.cancel(taskId)
    // The bar goes with the process rather than waiting for the engine's error report, which arrives a moment later.
    this.dock.finish(taskId)
    const task = this.queue.find((t) => t.id === taskId)
    if (task) {
      task.status = 'paused'
    }
  }

  public startQueue(selectedIds?: string[]) {
    this.selectedOnly = selectedIds ? new Set(selectedIds) : null
    this.isProcessing = true
    this.completedCount = 0
    this.errorCount = 0
    this.notificationSent = false
    this.processNext()
  }

  public pauseQueue() {
    this.isProcessing = false
    this.queue.filter((task) => task.status === "encoding").forEach((task) => {
      this.engine.cancel(task.id)
      this.dock.finish(task.id)
      task.status = "pending"
      task.progress = 0
    })
  }

  private processNext() {
    if (!this.isProcessing) return

    while (this.activeCount < this.settings.maxConcurrentTasks) {
      const nextTask = this.queue.find((t) => t.status === 'pending' && (!this.selectedOnly || this.selectedOnly.has(t.id)))
      if (!nextTask) {
        if (this.activeCount === 0 && this.completedCount + this.errorCount > 0) {
          this.notifyQueueFinished()
        }
        break
      }

      this.runTask(nextTask)
    }
  }

  private runTask(task: QueueTask) {
    this.activeCount++
    task.status = 'encoding'
    task.progress = 0

    const win = this.getMainWindow()

    try {
      this.engine.runTask(
        task,
      (progressData) => {
        task.progress = progressData.percent
        task.fps = progressData.currentFps
        task.currentTimemark = progressData.timemark
        // The Dock is updated from the SAME figure the card shows, so the two cannot disagree.
        this.dock.update(task.id, progressData.percent / 100)
        if (win && !win.isDestroyed()) {
          win.webContents.send('task-progress', { taskId: task.id, progressData })
        }
      },
      () => {
        this.activeCount--
        this.dock.finish(task.id)
        task.status = 'done'
        task.progress = 100
        this.completedCount++
        if (win && !win.isDestroyed()) {
          win.webContents.send('task-completed', { taskId: task.id })
          if (this.activeCount === 0 && !this.queue.some((item) => item.status === 'pending' || item.status === 'encoding')) win.webContents.send('queue-finished')
        }
        this.processNext()
      },
      (err) => {
        this.activeCount--
        this.dock.finish(task.id)
        // A CANCELLED task is not a FAILED one. `cancel` marks the job PAUSED — the queue's own "do not pick this
        // up again" — and killing ffmpeg is reported back to us as an error, so the report is ignored and the job
        // is left where cancel put it. The queue still moves on to whatever else is ready.
        if (task.status === 'paused' || (task.status === 'pending' && !this.isProcessing)) {
          this.processNext()
          return
        }
        task.status = 'error'
        task.errorMessage = err.message
        this.errorCount++
        if (win && !win.isDestroyed()) {
          win.webContents.send('task-error', { taskId: task.id, error: err.message })
          if (this.activeCount === 0 && !this.queue.some((item) => item.status === 'pending' || item.status === 'encoding')) win.webContents.send('queue-finished')
        }
        this.processNext()
      }
      )
    } catch (error) {
      this.activeCount--
      this.dock.finish(task.id)
      task.status = 'error'
      task.errorMessage = error instanceof Error ? error.message : String(error)
      this.errorCount++
      if (win && !win.isDestroyed()) {
        win.webContents.send('task-error', { taskId: task.id, error: task.errorMessage })
      }
      this.processNext()
    }
  }

  private notifyQueueFinished() {
    if (this.notificationSent) return
    this.notificationSent = true
    if (this.settings.notifyOnCompletion && Notification.isSupported()) {
      new Notification({
        title: 'Stitch Up Media',
        body: this.errorCount > 0 ? this.completedCount + ' completed; ' + this.errorCount + ' failed.' : 'All ' + this.completedCount + ' task(s) finished successfully.',
      }).show()
    }
  }
}
