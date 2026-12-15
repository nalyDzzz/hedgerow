/** Tabs that come back after a restart, and a tab closed while it runs a script. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeptTab, SavedConnection } from '@shared/api'
import type { StatementResult } from '@shared/driver'

/** Stands in for the main process. It has to be there before the store is loaded, which reads it at once. */
const api = vi.hoisted(() => {
  const api = {
    platform: 'win32',
    connections: {
      save: vi.fn(async (input: SavedConnection) => input),
      list: vi.fn(async () => [{ ...connection, readOnly: true }]),
    },
    sessions: {
      open: vi.fn(async () => ({ sessionId: 'session', serverVersion: '8.4.0', database: 'shop', backslashEscapes: true })),
      execute: vi.fn(
        async (_session: string, _sql: string): Promise<StatementResult> => ({
          kind: 'ok',
          affectedRows: 1,
          durationMs: 1,
          database: 'shop',
          transaction: false,
        }),
      ),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
    drivers: {
      checkStatements: vi.fn(async (_driver: string, statements: string[]) => statements.map(() => ({}))),
      findParameters: vi.fn(async () => []),
    },
    history: { record: vi.fn(async () => {}) },
  }
  Object.assign(globalThis, { window: { api, addEventListener: vi.fn() } })
  return api
})

const { ROW_LIMITS, useStore } = await import('./store')

const connection: SavedConnection = {
  id: 'local',
  name: 'Local',
  driver: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  database: 'shop',
  tls: 'disabled',
  ca: '',
  hue: 150,
  hasPassword: false,
  keepHistory: true,
  readOnly: false,
}

const kept = (more: Partial<KeptTab> = {}): KeptTab => ({
  id: 'tab',
  connectionId: 'local',
  title: 'Query 1',
  database: 'shop',
  sql: '',
  ...more,
})

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState({ connections: [connection], tabs: [], activeTabId: null })
})

describe('a tab that comes back', () => {
  it('has the row limit it was kept with', () => {
    useStore.getState().restoreTabs({ tabs: [kept({ rowLimit: 5000 })], activeTabId: 'tab' })
    expect(useStore.getState().tabs[0].rowLimit).toBe(5000)
  })

  it('has the usual row limit when it was kept without one, or with one that cannot be chosen', () => {
    useStore.getState().restoreTabs({
      tabs: [kept(), kept({ id: 'other', rowLimit: 1234 })],
      activeTabId: 'tab',
    })
    expect(useStore.getState().tabs.map((tab) => tab.rowLimit)).toEqual([1000, 1000])
    expect(ROW_LIMITS).toContain(1000)
  })
})

describe('making a connection read-only', () => {
  it('closes a writable tab even when the tree has no session', async () => {
    const state = useStore.getState()
    state.restoreTabs({ tabs: [kept()], activeTabId: 'tab' })
    await state.run('tab', ['SELECT 1'])
    expect(useStore.getState().live.local).toBeUndefined()
    await state.saveConnection({ ...connection, readOnly: true })
    expect(api.sessions.close).toHaveBeenCalledWith('session')
    expect(useStore.getState().tabs[0].sessionId).toBeNull()
    await state.run('tab', ['SELECT 2'])
    expect(api.sessions.open).toHaveBeenCalledTimes(2)
  })

  it('does not run a pending query on a session opened with the old settings', async () => {
    const state = useStore.getState()
    state.restoreTabs({ tabs: [kept()], activeTabId: 'tab' })
    let finishOpening!: (info: Awaited<ReturnType<typeof api.sessions.open>>) => void
    api.sessions.open.mockReturnValueOnce(new Promise((resolve) => { finishOpening = resolve }))
    const run = state.run('tab', ['UPDATE people SET name = 1 WHERE id = 1'])
    await vi.waitFor(() => expect(api.sessions.open).toHaveBeenCalledOnce())
    await state.saveConnection({ ...connection, readOnly: true })
    finishOpening({ sessionId: 'old', serverVersion: '8.4.0', database: 'shop', backslashEscapes: true })
    await run
    expect(api.sessions.close).toHaveBeenCalledWith('old')
    expect(api.sessions.execute).not.toHaveBeenCalled()
    expect(useStore.getState().tabs[0].sessionId).toBeNull()
  })
})

describe('closing a tab while it runs a script', () => {
  it('closes a tab with an open transaction after one confirmation', async () => {
    const state = useStore.getState()
    state.restoreTabs({ tabs: [kept()], activeTabId: 'tab' })
    api.sessions.execute.mockResolvedValueOnce({
      kind: 'ok', affectedRows: 0, durationMs: 1, database: 'shop', transaction: true,
    })
    await state.run('tab', ['START TRANSACTION'])
    state.closeTab('tab')
    expect(useStore.getState().discardPrompt?.transaction).toBe(true)
    state.answerDiscard(false)
    expect(useStore.getState().tabs[0].transaction).toBe(true)
    expect(api.sessions.close).not.toHaveBeenCalled()
    state.closeTab('tab')
    state.answerDiscard(true)
    expect(useStore.getState().discardPrompt).toBeNull()
    expect(useStore.getState().tabs).toEqual([])
    await vi.waitFor(() => expect(api.sessions.close).toHaveBeenCalledWith('session'))
  })

  it('ends the run: the next statement is never sent', async () => {
    useStore.getState().restoreTabs({ tabs: [kept()], activeTabId: 'tab' })
    let finishFirst: (result: StatementResult) => void = () => {}
    api.sessions.execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve
        }),
    )
    const running = useStore.getState().run('tab', ['SELECT SLEEP(3)', 'INSERT INTO probe.t VALUES (1)'])
    await vi.waitFor(() => expect(api.sessions.execute).toHaveBeenCalledTimes(1))

    useStore.getState().closeTab('tab')
    // Stopped, SLEEP answers with a row as if it had finished, so the answer is not an error.
    finishFirst({ kind: 'ok', affectedRows: 0, durationMs: 900, database: 'shop', transaction: false })
    await running

    expect(api.sessions.execute).toHaveBeenCalledTimes(1)
    expect(api.sessions.execute).toHaveBeenCalledWith('session', 'SELECT SLEEP(3)', expect.anything())
    expect(api.sessions.cancel).toHaveBeenCalledWith('session')
    await vi.waitFor(() => expect(api.sessions.close).toHaveBeenCalledWith('session'))
    expect(useStore.getState().tabs).toEqual([])
  })

  it('leaves a tab that stays open to run the whole script', async () => {
    useStore.getState().restoreTabs({ tabs: [kept()], activeTabId: 'tab' })
    await useStore.getState().run('tab', ['SELECT 1', 'SELECT 2', 'SELECT 3'])
    expect(api.sessions.execute.mock.calls.map(([, sql]) => sql)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3'])
  })
})
