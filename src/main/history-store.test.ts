import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { RanStatement } from '@shared/api'
import { drivers } from '../drivers'
import { HISTORY_SIZE, HistoryStore, LONGEST_STATEMENT, recordRan, withoutPasswords, type HistoryGate } from './history-store'

function ran(sql: string, more: Partial<RanStatement> = {}): RanStatement {
  return { connectionId: 'local', database: 'shop', sql, durationMs: 1.5, failed: false, ...more }
}

const sqlOf = (store: HistoryStore, connectionId = 'local', search = '', limit = 100) =>
  store.list(connectionId, search, limit).entries.map((entry) => entry.sql)

describe('query history', () => {
  it('is empty at first', () => {
    expect(new HistoryStore(new DatabaseSync(':memory:')).list('local', '', 100)).toEqual({ entries: [], total: 0 })
  })

  it('keeps where, when and how a statement ran, and lists the newest first', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT 1'), ran('SELECT nope', { failed: true, durationMs: 0.25 })], 1_000)
    store.record([ran('USE mysql', { database: null })], 2_000)
    const { entries, total } = store.list('local', '', 100)
    expect(total).toBe(3)
    expect(entries.map(({ id: _, ...entry }) => entry)).toEqual([
      { connectionId: 'local', database: null, sql: 'USE mysql', ranAt: 2_000, durationMs: 1.5, failed: false, explainAnalyze: false },
      { connectionId: 'local', database: 'shop', sql: 'SELECT nope', ranAt: 1_000, durationMs: 0.25, failed: true, explainAnalyze: false },
      { connectionId: 'local', database: 'shop', sql: 'SELECT 1', ranAt: 1_000, durationMs: 1.5, failed: false, explainAnalyze: false },
    ])
  })

  it('keeps each connection to itself', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT 1'), ran('SELECT 2', { connectionId: 'staging' })])
    expect(sqlOf(store, 'local')).toEqual(['SELECT 1'])
    expect(sqlOf(store, 'staging')).toEqual(['SELECT 2'])
  })

  it('moves a statement that ran again to the top, with how it went this time', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT 1'), ran('SELECT 2')], 1_000)
    store.record([ran('SELECT 1', { failed: true })], 2_000)
    const { entries, total } = store.list('local', '', 100)
    expect(total).toBe(2)
    expect(entries.map((entry) => [entry.sql, entry.ranAt, entry.failed])).toEqual([
      ['SELECT 1', 2_000, true],
      ['SELECT 2', 1_000, false],
    ])
  })

  it('keeps the same statement once for each database it ran in', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT * FROM users'), ran('SELECT * FROM users', { database: 'crm' })])
    store.record([ran('SELECT * FROM users', { database: null }), ran('SELECT * FROM users', { database: null })])
    expect(store.list('local', '', 100).entries.map((entry) => entry.database)).toEqual([null, 'crm', 'shop'])
  })

  it('finds the statements that hold every word searched for, in any case', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([
      ran('SELECT * FROM orders WHERE status = "paid"'),
      ran('select count(*) from ORDERS'),
      ran('SELECT * FROM customers'),
    ])
    expect(sqlOf(store, 'local', 'orders')).toEqual(['select count(*) from ORDERS', 'SELECT * FROM orders WHERE status = "paid"'])
    expect(sqlOf(store, 'local', '  orders   STATUS ')).toEqual(['SELECT * FROM orders WHERE status = "paid"'])
    expect(sqlOf(store, 'local', 'orders customers')).toEqual([])
    expect(store.list('local', 'orders', 1)).toMatchObject({ total: 2, entries: [{ sql: 'select count(*) from ORDERS' }] })
  })

  it('takes the characters of a search as they are, not as patterns', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran("SELECT '50%'"), ran('SELECT 500'), ran('SELECT a_b'), ran('SELECT axb'), ran('SELECT "\\\\"')])
    expect(sqlOf(store, 'local', '%')).toEqual(["SELECT '50%'"])
    expect(sqlOf(store, 'local', '_')).toEqual(['SELECT a_b'])
    expect(sqlOf(store, 'local', '\\')).toEqual(['SELECT "\\\\"'])
  })

  it('keeps the newest statements of a connection, and lets the oldest go', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record(Array.from({ length: HISTORY_SIZE + 5 }, (_, at) => ran(`SELECT ${at}`)))
    store.record([ran('SELECT 1', { connectionId: 'staging' })])
    const { entries, total } = store.list('local', '', 1)
    expect(total).toBe(HISTORY_SIZE)
    expect(entries[0].sql).toBe(`SELECT ${HISTORY_SIZE + 4}`)
    expect(sqlOf(store, 'local', 'SELECT 4', HISTORY_SIZE)).not.toContain('SELECT 4')
    expect(sqlOf(store, 'local', 'SELECT 5', HISTORY_SIZE)).toContain('SELECT 5')
    expect(store.list('staging', '', 10).total).toBe(1)
  })

  it('tells apart long statements that start the same, and still moves one that ran again to the top', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    const start = `SELECT '${'x'.repeat(300)}'`
    store.record([ran(`${start}, 1`), ran(`${start}, 2`)], 1_000)
    store.record([ran(`${start}, 1`)], 2_000)
    expect(store.list('local', '', 100).entries.map((entry) => [entry.sql.slice(-1), entry.ranAt])).toEqual([
      ['1', 2_000],
      ['2', 1_000],
    ])
  })

  it('finds a statement that ran before by an index on the start of it', () => {
    const db = new DatabaseSync(':memory:')
    new HistoryStore(db)
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'history_by_statement'").get()
    expect(index?.sql).toContain('substr(sql, 1, 200)')
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN DELETE FROM history WHERE connection_id = ? AND substr(sql, 1, 200) = substr(?, 1, 200)
           AND database IS ? AND sql = ? AND explain_analyze = ?`,
      )
      .all('local', 'SELECT 1', 'shop', 'SELECT 1', 0)
    expect(JSON.stringify(plan)).toContain('USING INDEX history_by_statement')
  })

  it('does not wait for the disk to save the history in a write-ahead log, and the rest still does', () => {
    const folder = mkdtempSync(join(tmpdir(), 'hedgerow-history-'))
    try {
      const db = new DatabaseSync(join(folder, 'app.db'))
      db.exec('PRAGMA journal_mode = WAL')
      const store = new HistoryStore(db)
      const exec = vi.spyOn(db, 'exec')
      store.record([ran('SELECT 1')])
      expect(exec.mock.calls.map(([sql]) => sql)).toEqual([
        'PRAGMA synchronous = NORMAL',
        'BEGIN',
        'COMMIT',
        'PRAGMA synchronous = 2',
      ])
      expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
      expect(sqlOf(store)).toEqual(['SELECT 1'])
      db.close()
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('waits for the disk without a write-ahead log, which a power cut could otherwise damage', () => {
    const db = new DatabaseSync(':memory:')
    const store = new HistoryStore(db)
    const exec = vi.spyOn(db, 'exec')
    store.record([ran('SELECT 1')])
    expect(exec.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'COMMIT'])
  })

  it('leaves out an empty statement and one too long to look for again', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    const long = `SELECT '${'x'.repeat(LONGEST_STATEMENT)}'`
    store.record([ran('  '), ran(long), ran('SELECT 1')])
    expect(sqlOf(store)).toEqual(['SELECT 1'])
  })

  it('removes one statement, or a whole connection’s', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT 1'), ran('SELECT 2'), ran('SELECT 3', { connectionId: 'staging' })])
    const [newest] = store.list('local', '', 100).entries
    store.remove(newest.id)
    expect(sqlOf(store)).toEqual(['SELECT 1'])
    store.clear('local')
    expect(sqlOf(store)).toEqual([])
    expect(sqlOf(store, 'staging')).toEqual(['SELECT 3'])
  })

  it('marks a statement Explain Analyze ran, and lists it apart from running the same statement', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    store.record([ran('SELECT 1'), ran('SELECT 1', { explainAnalyze: true })], 1_000)
    store.record([ran('SELECT 1', { explainAnalyze: true, failed: true })], 2_000)
    expect(store.list('local', '', 100).entries.map((entry) => [entry.sql, entry.explainAnalyze, entry.ranAt])).toEqual([
      ['SELECT 1', true, 2_000],
      ['SELECT 1', false, 1_000],
    ])
  })

  it('adds the mark to a history kept before there was one', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id TEXT NOT NULL, database TEXT, sql TEXT NOT NULL,
        ran_at INTEGER NOT NULL, duration_ms REAL NOT NULL, failed INTEGER NOT NULL
      );
      INSERT INTO history (connection_id, database, sql, ran_at, duration_ms, failed) VALUES ('local', 'shop', 'SELECT 1', 1, 2, 0);
    `)
    const store = new HistoryStore(db)
    store.record([ran('SELECT 2', { explainAnalyze: true })], 5)
    expect(store.list('local', '', 100).entries.map((entry) => [entry.sql, entry.explainAnalyze])).toEqual([
      ['SELECT 2', true],
      ['SELECT 1', false],
    ])
  })

  it('keeps nothing from a batch that holds something that is not a statement', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    const broken = [ran('SELECT 1'), { ...ran('SELECT 2'), failed: 'no' }] as unknown as RanStatement[]
    expect(() => store.record(broken)).toThrow()
    expect(() => store.record('SELECT 1' as unknown as RanStatement[])).toThrow()
    expect(sqlOf(store)).toEqual([])
  })
})

describe('statements that carry a password', () => {
  const mysql = (driver: string, statements: string[]) => drivers[driver as 'mysql'].checkStatements(statements)
  const driverOf = (connectionId: string) => (connectionId === 'gone' ? undefined : 'mysql' as const)

  it('are left out of the history, so the password is nowhere in the file', async () => {
    const db = new DatabaseSync(':memory:')
    const store = new HistoryStore(db)
    const statements = [
      ran("CREATE USER 'a'@'%' IDENTIFIED BY 'secret'"),
      ran("ALTER USER 'a'@'%' IDENTIFIED BY 'secret'"),
      ran("SET PASSWORD FOR 'a'@'%' = 'secret'"),
      ran("CHANGE REPLICATION SOURCE TO SOURCE_USER = 'repl', SOURCE_PASSWORD = 'secret'"),
      ran("EXPLAIN ANALYZE SELECT 1 FROM users WHERE password = 'secret'", { explainAnalyze: true }),
      ran("SELECT * FROM notes WHERE body = 'my password is not secret'"),
      ran('SELECT 1 -- IDENTIFIED BY secret'),
    ]
    store.record(await withoutPasswords(statements, driverOf, mysql))
    expect(sqlOf(store)).toEqual(['SELECT 1 -- IDENTIFIED BY secret', "SELECT * FROM notes WHERE body = 'my password is not secret'"])
    const everything = JSON.stringify(db.prepare('SELECT * FROM history').all())
    expect(everything.match(/secret/g)).toHaveLength(2)
    expect(everything).not.toMatch(/IDENTIFIED BY 'secret'|SOURCE_PASSWORD|SET PASSWORD/)
  })

  it('are asked about once for each driver, and a statement whose connection is gone is left out', async () => {
    const check = vi.fn(mysql)
    const kept = await withoutPasswords([ran('SELECT 1'), ran('SELECT 2', { connectionId: 'gone' }), ran('SELECT 3')], driverOf, check)
    expect(kept.map((each) => each.sql)).toEqual(['SELECT 1', 'SELECT 3'])
    expect(check).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenCalledWith('mysql', ['SELECT 1', 'SELECT 3'])
  })

  it('keep everything out when the driver cannot say', async () => {
    const failing = async () => {
      throw new Error('The driver host stopped.')
    }
    await expect(withoutPasswords([ran('SELECT 1')], driverOf, failing)).rejects.toThrow('The driver host stopped.')
    // An answer that is missing a statement keeps that statement out.
    await expect(withoutPasswords([ran('SELECT 1'), ran('SELECT 2')], driverOf, async () => [{}])).resolves.toMatchObject([
      { sql: 'SELECT 1' },
    ])
  })
})

describe('keeping what ran', () => {
  const mysql = (driver: string, statements: string[]) => drivers[driver as 'mysql'].checkStatements(statements)

  function gate(keeping: Set<string>, check: HistoryGate['check'] = mysql): HistoryGate {
    return { keepsHistory: (id) => keeping.has(id), driverOf: () => 'mysql', check }
  }

  it('keeps what a connection that keeps a history ran, without passwords', async () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    const statements = [ran('SELECT 1'), ran("SET PASSWORD = 'secret'"), ran('SELECT 2', { connectionId: 'quiet' })]
    await recordRan(store, statements, gate(new Set(['local'])))
    expect(sqlOf(store)).toEqual(['SELECT 1'])
    expect(sqlOf(store, 'quiet')).toEqual([])
  })

  it('keeps nothing of a connection deleted, or set to keep none, while the driver was looking', async () => {
    for (const change of ['deleted', 'set to keep none']) {
      const store = new HistoryStore(new DatabaseSync(':memory:'))
      const keeping = new Set(['local'])
      let answer: ((checks: { password?: true }[]) => void) | null = null
      const recording = recordRan(store, [ran('SELECT 1')], gate(keeping, () => new Promise((resolve) => (answer = resolve))))
      await vi.waitFor(() => expect(answer).not.toBeNull())
      keeping.delete('local')
      if (change === 'deleted') store.clear('local')
      answer!([{}])
      await recording
      expect(sqlOf(store), change).toEqual([])
    }
  })

  it('asks the driver nothing when no connection keeps a history', async () => {
    const check = vi.fn(mysql)
    await recordRan(new HistoryStore(new DatabaseSync(':memory:')), [ran('SELECT 1')], gate(new Set(), check))
    expect(check).not.toHaveBeenCalled()
  })
})
