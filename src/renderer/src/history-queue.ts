import type { RanStatement } from '@shared/api'

/**
 * How long a statement that ran waits, at most, to go into the history with the ones that run after
 * it. A crash loses at most this much of the history.
 */
export const SEND_AFTER = 250

const waiting: RanStatement[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let listening = false

/**
 * Puts a statement that ran into its connection's history, a moment later, with any that run
 * meanwhile. Each save is a transaction in the main process that waits for the disk, so a Run all
 * of thousands of statements saves them some hundreds at a time instead of one by one.
 */
export function keepInHistory(ran: RanStatement): void {
  waiting.push(ran)
  if (!listening) {
    listening = true
    // Closing the window cannot wait for the timer. The call is on its way before the page goes.
    window.addEventListener('pagehide', sendHistoryNow)
  }
  timer ??= setTimeout(sendHistoryNow, SEND_AFTER)
}

/** Saves the statements that are waiting now, as when a run ends, so that the history shows them at once. */
export function sendHistoryNow(): void {
  if (timer !== null) clearTimeout(timer)
  timer = null
  if (waiting.length === 0) return
  // What could not be kept is not tried again: the history is a convenience, and a run must not wait for it.
  void window.api.history.record(waiting.splice(0)).catch(() => {})
}
