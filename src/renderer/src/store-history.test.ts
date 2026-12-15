/** What a tab puts into its connection's history, and what asks for parameters first. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RanStatement, SavedConnection } from '@shared/api'
import type { ExplainOptions, ExplainResult, ParameterValue, StatementResult } from '@shared/driver'

/** Stands in for the main process. It has to be there before the store is loaded, which reads it at once. */
const api = vi.hoisted(() => {
  const parameters = /\$\{(\w+)\}/g
  const api = {
    platform: 'win32',
    sessions: {
      open: vi.fn(async () => ({ sessionId: 'session', serverVersion: '8.4.0', database: 'shop', backslashEscapes: true })),
      execute: vi.fn(
        async (): Promise<StatementResult> => ({ kind: 'ok', affectedRows: 0, durationMs: 2, database: 'shop', transaction: false }),
      ),
      explain: vi.fn(
        async (_session: string, _sql: string, _options: ExplainOptions): Promise<ExplainResult> => ({
          kind: 'plan',
          plan: { steps: [], measured: true, notes: [], raw: '{}', rawFormat: 'json' },
          durationMs: 3,
          database: 'shop',
          transaction: false,
        }),
      ),
      close: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    },
    drivers: {
      checkStatements: vi.fn(async (_driver: string, statements: string[]) => statements.map(() => ({}))),
      findParameters: vi.fn(async (_driver: string, statements: string[]) => [
        ...new Set(statements.flatMap((sql) => [...sql.matchAll(parameters)].map((found) => found[1]))),
      ]),
      fillParameters: vi.fn(async (_driver: string, statements: string[], values: Record<string, { text: string }>) =>
        statements.map((sql) => sql.replace(parameters, (_, name: string) => values[name].text)),
      ),
    },
    history: { record: vi.fn(async (_statements: RanStatement[]) => {}) },
  }
  Object.assign(globalThis, { window: { api, addEventListener: vi.fn() } })
  return api
})

const { answerParameters, useRunQuestion } = await import('./before-run')
const { useStore } = await import('./store')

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

const WRITTEN = 'SELECT * FROM shop.orders WHERE customer_id = ${customer}'
const FILLED = 'SELECT * FROM shop.orders WHERE customer_id = 7'
const seven: Record<string, ParameterValue> = { customer: { text: '7', kind: 'number' } }

/** Waits for the parameters to be asked for, and gives them. */
async function giveParameters(values: Record<string, ParameterValue>, statements: string[]) {
  const question = await vi.waitFor(() => {
    const open = useRunQuestion.getState().question
    if (open?.kind !== 'parameters') throw new Error('No question about parameters yet')
    return open
  })
  answerParameters({ values, statements })
  return question
}

/** Everything the history was given since the test began. */
const recorded = () => api.history.record.mock.calls.flatMap(([statements]) => statements)

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState({ connections: [connection], tabs: [], activeTabId: null, analyzePrompt: null })
  useStore.getState().restoreTabs({
    tabs: [{ id: 'tab', connectionId: 'local', title: 'Query 1', database: 'shop', sql: WRITTEN }],
    activeTabId: 'tab',
  })
})

describe('the history of a tab', () => {
  it('keeps a statement as it was written, with its parameters, and never their values', async () => {
    const running = useStore.getState().run('tab', [WRITTEN])
    await giveParameters(seven, [FILLED])
    await running
    expect(api.sessions.execute).toHaveBeenCalledWith('session', FILLED, expect.anything())
    expect(recorded()).toEqual([
      { connectionId: 'local', database: 'shop', sql: WRITTEN, durationMs: 2, failed: false },
    ])
    // The values stay with the tab, in memory, for the next run.
    expect(useStore.getState().tabs[0].parameters).toEqual(seven)
  })

  it('pairs each statement of a batch with the one that was written', async () => {
    const running = useStore.getState().run('tab', ['SELECT 1', WRITTEN, 'SELECT ${customer} + 1'])
    await giveParameters(seven, ['SELECT 1', FILLED, 'SELECT 7 + 1'])
    await running
    expect(recorded().map((ran) => ran.sql)).toEqual(['SELECT 1', WRITTEN, 'SELECT ${customer} + 1'])
  })

  it('saves the statements of a run together when it ends, not one at a time', async () => {
    await useStore.getState().run('tab', ['SELECT 1', 'SELECT 2', 'SELECT 3'])
    expect(api.history.record).toHaveBeenCalledTimes(1)
    expect(recorded().map((ran) => ran.sql)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3'])
  })

  it('keeps a statement whose run failed as it was written too', async () => {
    api.sessions.execute.mockRejectedValueOnce(new Error('The driver host stopped.'))
    const running = useStore.getState().run('tab', [WRITTEN])
    await giveParameters(seven, [FILLED])
    await running
    expect(recorded()).toMatchObject([{ sql: WRITTEN, failed: true }])
  })
})

describe('Explain and Explain Analyze', () => {
  it('ask for parameters, as Run does, and explain the statement with the values in', async () => {
    for (const analyze of [false, true]) {
      const explaining = useStore.getState().explain('tab', [WRITTEN], { analyze })
      const question = await giveParameters(seven, [FILLED])
      expect(question.purpose).toBe(analyze ? 'analyze' : 'explain')
      await explaining
      expect(api.sessions.explain).toHaveBeenLastCalledWith('session', FILLED, { analyze })
    }
    // The question about every row is Run's. Explain runs nothing, and Explain Analyze asks its own.
    expect(api.drivers.checkStatements).not.toHaveBeenCalled()
  })

  it('put Explain Analyze into the history, marked as such, and plain Explain not at all', async () => {
    const explaining = useStore.getState().explain('tab', [WRITTEN], { analyze: false })
    await giveParameters(seven, [FILLED])
    await explaining
    expect(recorded()).toEqual([])

    const analyzing = useStore.getState().explain('tab', [WRITTEN], { analyze: true })
    await giveParameters(seven, [FILLED])
    await analyzing
    expect(recorded()).toEqual([
      { connectionId: 'local', database: 'shop', sql: WRITTEN, durationMs: 3, failed: false, explainAnalyze: true },
    ])
  })

  it('ask about a statement that does more than read once, after its parameters, and keep it as written', async () => {
    api.sessions.explain.mockResolvedValueOnce({ kind: 'unconfirmed', reason: 'It may change data.' })
    const written = 'DELETE FROM shop.orders WHERE customer_id = ${customer}'
    const filled = 'DELETE FROM shop.orders WHERE customer_id = 7'
    const analyzing = useStore.getState().explain('tab', [written], { analyze: true })
    await giveParameters(seven, [filled])
    await analyzing
    expect(useStore.getState().analyzePrompt).toEqual({ tabId: 'tab', sql: filled, written, reason: 'It may change data.' })
    expect(recorded()).toEqual([])

    const looked = api.drivers.findParameters.mock.calls.length
    useStore.getState().answerAnalyze('measure')
    await vi.waitFor(() => expect(recorded()).toHaveLength(1))
    expect(api.sessions.explain).toHaveBeenLastCalledWith('session', filled, { analyze: true, confirmed: true })
    expect(recorded()).toMatchObject([{ sql: written, explainAnalyze: true }])
    // The parameters were asked for once, before the question.
    expect(api.drivers.findParameters).toHaveBeenCalledTimes(looked)
    expect(useRunQuestion.getState().question).toBeNull()
  })

  it('keep nothing when the plan is shown without running the statement after all', async () => {
    api.sessions.explain.mockResolvedValueOnce({ kind: 'unconfirmed', reason: 'It may change data.' })
    await useStore.getState().explain('tab', ['DELETE FROM shop.orders'], { analyze: true })
    useStore.getState().answerAnalyze('estimate')
    await vi.waitFor(() => expect(api.sessions.explain).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(useStore.getState().tabs[0].running).toBe(false))
    expect(api.sessions.explain).toHaveBeenLastCalledWith('session', 'DELETE FROM shop.orders', {
      analyze: false,
      confirmed: false,
    })
    expect(recorded()).toEqual([])
  })

  it('ask for nothing when the selection holds more than one statement, which has no single plan', async () => {
    await useStore.getState().explain('tab', [WRITTEN, 'SELECT 1'], { analyze: false })
    expect(useRunQuestion.getState().question).toBeNull()
    expect(useStore.getState().tabs[0].results[0].result).toMatchObject({ kind: 'error' })
  })
})

describe('values for a session that has not said how it reads a backslash', () => {
  const plain = { sessionId: 'session', serverVersion: '8.4.0', database: 'shop', backslashEscapes: false }

  it('open the session first, and are asked for and written the way it says', async () => {
    api.sessions.open.mockResolvedValueOnce(plain)
    const running = useStore.getState().run('tab', [WRITTEN])
    const question = await giveParameters(seven, [FILLED])
    expect(api.sessions.open).toHaveBeenCalledTimes(1)
    expect(question.backslashEscapes).toBe(false)
    expect(api.drivers.findParameters).toHaveBeenLastCalledWith('mysql', [WRITTEN], false)
    await running
    expect(api.sessions.open).toHaveBeenCalledTimes(1)
    expect(api.sessions.execute).toHaveBeenCalledWith('session', FILLED, expect.anything())
  })

  it('ask the replacement session even when the old session and the tree agreed', async () => {
    api.sessions.open.mockResolvedValueOnce(plain)
    await useStore.getState().run('tab', ['SELECT 1'])
    const [tab] = useStore.getState().tabs
    expect(tab.backslashEscapes).toBe(false)
    const tree = { status: 'connected' as const, databases: [], schemas: {}, backslashEscapes: false }
    useStore.setState({ live: { local: tree } })
    await useStore.getState().disconnect('local')
    useStore.setState({ live: { local: tree } })
    const again = useStore.getState().run('tab', [WRITTEN])
    const question = await giveParameters(seven, [FILLED])
    expect(question.backslashEscapes).toBe(true)
    await again
    expect(api.sessions.open).toHaveBeenCalledTimes(2)
    useStore.setState({ live: {} })
  })

  it('are found once the session has said, without asking it again', async () => {
    api.sessions.open.mockResolvedValueOnce(plain)
    const first = useStore.getState().run('tab', [WRITTEN])
    await giveParameters(seven, [FILLED])
    await first
    vi.clearAllMocks()
    const again = useStore.getState().run('tab', [WRITTEN])
    await giveParameters(seven, [FILLED])
    await again
    expect(api.sessions.open).not.toHaveBeenCalled()
    expect(api.drivers.findParameters).toHaveBeenCalledTimes(1)
    expect(api.drivers.findParameters).toHaveBeenCalledWith('mysql', [WRITTEN], false)
  })

  it('run nothing when the session cannot be opened, and the tab says why', async () => {
    api.sessions.open.mockRejectedValueOnce(new Error('Access denied.'))
    await useStore.getState().run('tab', [WRITTEN])
    expect(useRunQuestion.getState().question).toBeNull()
    expect(api.sessions.execute).not.toHaveBeenCalled()
    const result = useStore.getState().tabs[0].results[0].result
    expect(result).toMatchObject({ kind: 'error' })
    expect(result.kind === 'error' && result.message).toContain('how it reads a backslash')
    expect(result.kind === 'error' && result.message).toContain('Access denied.')
  })
})
