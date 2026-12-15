import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RanStatement } from '@shared/api'

const record = vi.fn(async (_statements: RanStatement[]) => {})
const addEventListener = vi.fn()
Object.assign(globalThis, { window: { api: { history: { record } }, addEventListener } })

const { SEND_AFTER, keepInHistory, sendHistoryNow } = await import('./history-queue')

const ran = (sql: string): RanStatement => ({ connectionId: 'local', database: 'shop', sql, durationMs: 1, failed: false })

beforeEach(() => {
  vi.useFakeTimers()
  record.mockClear()
})

afterEach(() => {
  sendHistoryNow()
  vi.useRealTimers()
})

describe('saving the history', () => {
  it('saves statements that run close together in one call, a moment after the first', () => {
    keepInHistory(ran('SELECT 1'))
    // And what is waiting as the window closes, which cannot wait for the timer.
    expect(addEventListener).toHaveBeenCalledWith('pagehide', sendHistoryNow)
    vi.advanceTimersByTime(SEND_AFTER - 1)
    keepInHistory(ran('SELECT 2'))
    expect(record).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith([ran('SELECT 1'), ran('SELECT 2')])
  })

  it('saves at least every so often while statements keep coming, so a crash loses little', () => {
    for (let at = 0; at < 10; at++) {
      keepInHistory(ran(`SELECT ${at}`))
      vi.advanceTimersByTime(SEND_AFTER / 2)
    }
    expect(record).toHaveBeenCalledTimes(5)
    expect(record.mock.calls.flatMap(([statements]) => statements.map((each) => each.sql))).toEqual(
      Array.from({ length: 10 }, (_, at) => `SELECT ${at}`),
    )
  })

  it('saves what is waiting at once when asked, as when a run ends, and nothing twice', () => {
    keepInHistory(ran('SELECT 1'))
    sendHistoryNow()
    expect(record).toHaveBeenCalledWith([ran('SELECT 1')])
    vi.advanceTimersByTime(SEND_AFTER * 4)
    sendHistoryNow()
    expect(record).toHaveBeenCalledTimes(1)
  })

  it('listens for the window closing only once', () => {
    keepInHistory(ran('SELECT 1'))
    keepInHistory(ran('SELECT 2'))
    expect(addEventListener).not.toHaveBeenCalled()
  })

  it('goes on when a save fails', async () => {
    record.mockRejectedValueOnce(new Error('The disk is full.'))
    keepInHistory(ran('SELECT 1'))
    sendHistoryNow()
    await Promise.resolve()
    keepInHistory(ran('SELECT 2'))
    sendHistoryNow()
    expect(record).toHaveBeenLastCalledWith([ran('SELECT 2')])
  })
})
