import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SavedConnection } from '@shared/api'
import type { StatementResult, TransactionStep } from '@shared/driver'

/**
 * Stands in for the server behind `window.api`: each session commits each
 * statement by itself until it is told otherwise, an UPDATE opens a
 * transaction when it does not, and a save goes into the transaction that is open.
 */
const { api, server } = vi.hoisted(() => {
  const server = {
    sessions: new Map<string, { autocommit: boolean; transaction: boolean }>(),
    opened: 0,
    /** What `transaction` answers in place of doing what it is asked, the next time it is called. */
    answer: null as Record<string, unknown> | null,
    /** The same for `applyEdits`. */
    saveAnswer: null as Record<string, unknown> | null,
    /** The saved connection, as `connections.list` gives it. */
    connection: {} as Record<string, unknown>,
    readOnly: false,
  }
  const state = (sessionId: string) => server.sessions.get(sessionId)!
  const said = (sessionId: string) => ({
    database: 'shop',
    transaction: state(sessionId).transaction,
    backslashEscapes: true,
    autocommit: state(sessionId).autocommit,
  })
  const rows = (sessionId: string) => ({
    kind: 'rows',
    columns: [
      { name: 'id', dbType: 'int', kind: 'integer', primaryKey: true, nullable: false },
      { name: 'name', dbType: 'varchar(20)', kind: 'text', primaryKey: false, nullable: true },
    ],
    rows: [['1', 'Ada']],
    truncated: false,
    pageable: true,
    editing: { table: { database: 'shop', table: 'people' }, key: [0], editable: [1], nullable: [1] },
    durationMs: 1,
    ...said(sessionId),
  })
  const api = {
    platform: 'win32',
    drivers: {
      checkStatements: vi.fn(async (_driver: string, statements: string[]) => statements.map(() => ({}))),
      findParameters: vi.fn(async () => []),
      fillParameters: vi.fn(),
    },
    history: { record: vi.fn(async () => {}) },
    connections: {
      /** Keeps only whether the connection is read-only, which is all these tests change. */
      save: vi.fn(async (input: { readOnly?: boolean }) => {
        server.readOnly = input.readOnly ?? server.readOnly
        return { ...server.connection, readOnly: server.readOnly }
      }),
      list: vi.fn(async () => [{ ...server.connection, readOnly: server.readOnly }]),
    },
    sessions: {
      open: vi.fn(async () => {
        const sessionId = `s${++server.opened}`
        server.sessions.set(sessionId, { autocommit: true, transaction: false })
        return { sessionId, serverVersion: '8.4.0', database: 'shop', backslashEscapes: true }
      }),
      close: vi.fn(async (sessionId: string) => void server.sessions.delete(sessionId)),
      usable: vi.fn(async () => true),
      listDatabases: vi.fn(async () => ['shop']),
      describeDatabase: vi.fn(async () => ({ tables: [], programs: [] })),
      setDatabase: vi.fn(async () => {}),
      execute: vi.fn(async (sessionId: string, sql: string) => {
        if (!/^update/i.test(sql)) return rows(sessionId)
        if (!state(sessionId).autocommit) state(sessionId).transaction = true
        return { kind: 'ok', affectedRows: 1, durationMs: 1, ...said(sessionId) }
      }),
      applyEdits: vi.fn(async (sessionId: string) => {
        if (server.saveAnswer) {
          const answer = server.saveAnswer
          server.saveAnswer = null
          return answer
        }
        const inside = state(sessionId).transaction || !state(sessionId).autocommit
        if (inside) state(sessionId).transaction = true
        return { ok: true, durationMs: 1, ...(inside ? { uncommitted: true } : {}) }
      }),
      transaction: vi.fn(async (sessionId: string, step: TransactionStep) => {
        if (server.answer) {
          const answer = server.answer
          server.answer = null
          return { durationMs: 0, ...said(sessionId), ...answer }
        }
        const session = state(sessionId)
        if (step === 'autocommit' && session.transaction) {
          return { kind: 'error', code: 'IN_TRANSACTION', message: 'It would commit.', durationMs: 0, ...said(sessionId) }
        }
        if (step === 'manual' || step === 'autocommit') session.autocommit = step === 'autocommit'
        else session.transaction = false
        return { kind: 'ok', affectedRows: 0, durationMs: 0, ...said(sessionId) }
      }),
    },
  }
  Object.assign(globalThis, { window: { api, addEventListener: vi.fn() } })
  return { api, server }
})

import { useStore, type Tab } from './store'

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
  hasPassword: true,
  keepHistory: true,
  readOnly: false,
}

const store = () => useStore.getState()

/** The tab the test opened. */
function tab(): Tab {
  const [only] = store().tabs
  return only
}

/** Opens a tab on the connection, as read-only or not, and gives its id. */
function openTab(readOnly = false): string {
  server.connection = connection as unknown as Record<string, unknown>
  server.readOnly = readOnly
  useStore.setState({ connections: [{ ...connection, readOnly }], tabs: [], live: {}, activeTabId: null })
  store().newTab(connection.id)
  return tab().id
}

/** Shows a person's row in the tab, changes their name in the grid, and saves it. */
async function saveName(id: string, name: string) {
  await store().run(id, ['SELECT * FROM people'])
  store().stageCell(id, { row: 0, col: 1 }, name)
  const entry = tab().results[0]
  return store().save(id, { entryId: entry.id, staged: entry.staged!, statements: ['UPDATE people SET name = ?'] })
}

/** The steps the tab asked its session for, in order. */
const steps = () => api.sessions.transaction.mock.calls.map(([, step]) => step)

beforeEach(() => {
  server.sessions.clear()
  server.answer = null
  server.saveAnswer = null
  vi.clearAllMocks()
})

describe('manual commit mode', () => {
  it('puts every session the tab opens in manual mode before anything runs on it', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    expect(tab().autocommit).toBe(false)
    await store().run(id, ['UPDATE people SET name = 1'])
    expect(steps()).toEqual(['manual'])
    expect(tab()).toMatchObject({ autocommit: false, transaction: true })
    // A new session, as after a lost connection, is put in it too.
    useStore.setState({ tabs: [{ ...tab(), sessionId: null, transaction: false }] })
    await store().run(id, ['SELECT 1'])
    expect(steps()).toEqual(['manual', 'manual'])
  })

  it('does not use a session that could not be put in manual mode', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    server.answer = { kind: 'error', message: 'No.' }
    await store().run(id, ['UPDATE people SET name = 1'])
    expect(api.sessions.execute).not.toHaveBeenCalled()
    expect(api.sessions.close).toHaveBeenCalledTimes(1)
    expect(tab().sessionId).toBeNull()
    expect((tab().results[0].result as StatementResult & { kind: 'error' }).message).toMatch(/manual commit mode.*No\./)
  })

  it('turns auto-commit back on only when no transaction is open', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await store().run(id, ['UPDATE people SET name = 1'])
    await store().setCommitMode(id, false)
    expect(steps()).toEqual(['manual'])
    expect(tab().autocommit).toBe(false)

    await store().endTransaction(id, 'rollback')
    await store().setCommitMode(id, false)
    expect(steps()).toEqual(['manual', 'rollback', 'autocommit'])
    expect(tab()).toMatchObject({ autocommit: true, transaction: false })
  })

  it('says why when the session refuses to turn auto-commit on', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await store().run(id, ['SELECT 1'])
    // A transaction the tab has not seen yet.
    server.sessions.get(tab().sessionId!)!.transaction = true
    await store().setCommitMode(id, false)
    expect(tab()).toMatchObject({
      autocommit: false,
      transaction: true,
      transactionNote: { text: 'It would commit.', failed: true },
    })
  })

  it('leaves a read-only connection committing each statement by itself', async () => {
    const id = openTab(true)
    await store().setCommitMode(id, true)
    expect(tab().autocommit).toBe(true)
    expect(api.sessions.transaction).not.toHaveBeenCalled()
  })

  it('leaves manual mode when the connection is made read-only, which offers no way out of it', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await store().run(id, ['UPDATE people SET name = 1'])
    await vi.waitFor(() => expect(store().live[connection.id]?.status).toBe('connected'))
    const { hasPassword: _hasPassword, ...input } = connection
    await store().saveConnection({ ...input, readOnly: true })
    expect(tab()).toMatchObject({ sessionId: null, transaction: false, autocommit: true })
    await store().run(id, ['SELECT 1'])
    expect(steps()).toEqual(['manual'])
  })

  it('closes a session disconnected while manual mode was being set up', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    api.sessions.transaction.mockImplementationOnce(async () => {
      const { hasPassword: _hasPassword, ...input } = connection
      await store().saveConnection({ ...input, readOnly: true })
      return { kind: 'ok', durationMs: 0, affectedRows: 0, database: 'shop', transaction: false, autocommit: false, backslashEscapes: true }
    })
    await store().run(id, ['UPDATE people SET name = 1'])
    expect(api.sessions.execute).not.toHaveBeenCalled()
    expect(tab()).toMatchObject({ sessionId: null, autocommit: true })
    expect(server.sessions.size).toBe(0)
  })

  it('opens a session committing by itself for a tab left in manual mode on a connection now read-only', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    // Made read-only some way that did not reset the tab.
    useStore.setState({ connections: [{ ...connection, readOnly: true }] })
    await store().run(id, ['SELECT 1'])
    expect(api.sessions.transaction).not.toHaveBeenCalled()
    expect(tab().autocommit).toBe(true)
  })
})

describe('Commit and Rollback', () => {
  it('keep a save that went into the transaction when it is committed', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    expect(await saveName(id, 'Grace')).toMatchObject({ ok: true, uncommitted: true })
    expect(tab().transaction).toBe(true)
    expect(tab().results[0]).toMatchObject({ saved: 1, uncommitted: true })

    await store().endTransaction(id, 'commit')
    expect(tab()).toMatchObject({ transaction: false, transactionNote: { text: 'Committed', failed: false } })
    expect(tab().results[0]).toMatchObject({ saved: 1 })
    expect(tab().results[0].uncommitted).toBeUndefined()
    expect(tab().results[0].rolledBack).toBeUndefined()
  })

  it('say that a save went when the transaction is rolled back', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await saveName(id, 'Grace')
    await store().endTransaction(id, 'rollback')
    expect(tab()).toMatchObject({ transaction: false, transactionNote: { text: 'Rolled back', failed: false } })
    expect(tab().results[0]).toMatchObject({ rolledBack: true })
    expect(tab().results[0].saved).toBeUndefined()
  })

  it('say that a save went with a transaction that a later save took with it', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await saveName(id, 'Grace')
    // A deadlock rolls back the whole transaction, and the first save with it.
    server.saveAnswer = { ok: false, message: 'Deadlock.', code: 'ER_LOCK_DEADLOCK', transaction: false, durationMs: 1 }
    store().stageCell(id, { row: 0, col: 1 }, 'Hopper')
    const entry = tab().results[0]
    const outcome = await store().save(id, { entryId: entry.id, staged: entry.staged!, statements: ['UPDATE'] })
    expect(outcome).toMatchObject({ ok: false })
    expect(tab().transaction).toBe(false)
    expect(tab().results[0]).toMatchObject({ rolledBack: true, saved: undefined })
    // What was not saved stays in the grid.
    expect(tab().results[0].staged?.cells[0]).toEqual({ 1: 'Hopper' })
  })

  it('do not claim a commit was made, or rolled back, when its answer never came', async () => {
    const id = openTab()
    await store().setCommitMode(id, true)
    await saveName(id, 'Grace')
    server.answer = { kind: 'error', message: 'Gone.', connectionLost: true }
    await store().endTransaction(id, 'commit')
    expect(tab()).toMatchObject({ sessionId: null, transaction: false, transactionNote: { failed: true } })
    expect(tab().transactionNote?.text).toMatch(/not known whether the commit was made/)
    expect(tab().results[0]).toMatchObject({ saved: undefined, uncommitted: undefined, rolledBack: undefined })
  })

  it('commit as they always have outside a transaction, and save nothing into one', async () => {
    const id = openTab()
    const outcome = await saveName(id, 'Grace')
    expect(outcome).toMatchObject({ ok: true })
    expect(outcome).not.toHaveProperty('uncommitted')
    expect(tab().results[0]).toMatchObject({ saved: 1, uncommitted: undefined })
    // Nothing is open, so there is nothing to end.
    await store().endTransaction(id, 'commit')
    expect(api.sessions.transaction).not.toHaveBeenCalled()
  })
})
