import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { RanStatement } from '@shared/api'
import { HISTORY_SIZE, HistoryStore, LONGEST_STATEMENT } from './history-store'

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
      { connectionId: 'local', database: null, sql: 'USE mysql', ranAt: 2_000, durationMs: 1.5, failed: false },
      { connectionId: 'local', database: 'shop', sql: 'SELECT nope', ranAt: 1_000, durationMs: 0.25, failed: true },
      { connectionId: 'local', database: 'shop', sql: 'SELECT 1', ranAt: 1_000, durationMs: 1.5, failed: false },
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

  it('keeps nothing from a batch that holds something that is not a statement', () => {
    const store = new HistoryStore(new DatabaseSync(':memory:'))
    const broken = [ran('SELECT 1'), { ...ran('SELECT 2'), failed: 'no' }] as unknown as RanStatement[]
    expect(() => store.record(broken)).toThrow()
    expect(() => store.record('SELECT 1' as unknown as RanStatement[])).toThrow()
    expect(sqlOf(store)).toEqual([])
  })
})
