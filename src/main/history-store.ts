import type { DatabaseSync } from 'node:sqlite'
import type { HistoryEntry, HistoryPage, RanStatement } from '@shared/api'

/** How many statements a connection's history holds. The oldest go first. */
export const HISTORY_SIZE = 5_000
/** The most a statement can hold, in characters, and still be kept. A pasted dump is not something to look for again. */
export const LONGEST_STATEMENT = 100_000

interface Row {
  id: number
  connection_id: string
  database: string | null
  sql: string
  ran_at: number
  duration_ms: number
  failed: number
}

/** Throws unless `value` is a statement as the renderer sends it, and gives back only the fields that are kept. */
function ranStatement(value: unknown): RanStatement {
  const ran = value as Partial<Record<keyof RanStatement, unknown>> | null
  if (
    typeof ran !== 'object' ||
    ran === null ||
    typeof ran.connectionId !== 'string' ||
    typeof ran.sql !== 'string' ||
    typeof ran.durationMs !== 'number' ||
    typeof ran.failed !== 'boolean' ||
    !(ran.database === null || typeof ran.database === 'string')
  ) {
    throw new Error('A statement to keep in the history is missing a field.')
  }
  return {
    connectionId: ran.connectionId,
    database: ran.database,
    sql: ran.sql,
    durationMs: Number.isFinite(ran.durationMs) ? ran.durationMs : 0,
    failed: ran.failed,
  }
}

/** `search` as conditions on the statement: each word it holds has to be in it, in any case. */
function searchTerms(search: string): { where: string; values: string[] } {
  const words = search.split(/\s+/).filter(Boolean)
  return {
    where: words.map(() => " AND sql LIKE ? ESCAPE '\\'").join(''),
    values: words.map((word) => `%${word.replace(/[\\%_]/g, (character) => `\\${character}`)}%`),
  }
}

/**
 * The statements run on each connection, kept in the app's SQLite file so that one can
 * be found and run again. Only the SQL is kept, with where and when it ran, how long it
 * took and whether it failed. What it returned never is.
 *
 * A statement that is run again moves to the top instead of being kept twice.
 */
export class HistoryStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS history (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        database      TEXT,
        sql           TEXT NOT NULL,
        ran_at        INTEGER NOT NULL,
        duration_ms   REAL NOT NULL,
        failed        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_by_connection ON history (connection_id, id);
    `)
  }

  /** Keeps statements that ran just now, in the order they ran. */
  record(statements: RanStatement[], now = Date.now()): void {
    if (!Array.isArray(statements)) throw new Error('There are no statements to keep.')
    const kept = statements
      .map(ranStatement)
      .filter((ran) => ran.sql.trim() !== '' && ran.sql.length <= LONGEST_STATEMENT)
    if (kept.length === 0) return

    const forget = this.db.prepare('DELETE FROM history WHERE connection_id = ? AND database IS ? AND sql = ?')
    const insert = this.db.prepare(
      'INSERT INTO history (connection_id, database, sql, ran_at, duration_ms, failed) VALUES (?, ?, ?, ?, ?, ?)',
    )
    // Everything older than the newest HISTORY_SIZE.
    const trim = this.db.prepare(
      `DELETE FROM history WHERE connection_id = ? AND id <= (
         SELECT id FROM history WHERE connection_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
       )`,
    )
    this.db.exec('BEGIN')
    try {
      for (const ran of kept) {
        forget.run(ran.connectionId, ran.database, ran.sql)
        insert.run(ran.connectionId, ran.database, ran.sql, now, ran.durationMs, ran.failed ? 1 : 0)
      }
      for (const connectionId of new Set(kept.map((ran) => ran.connectionId))) {
        trim.run(connectionId, connectionId, HISTORY_SIZE)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  list(connectionId: string, search: string, limit: number): HistoryPage {
    const { where, values } = searchTerms(typeof search === 'string' ? search : '')
    const count = Math.max(0, Math.floor(Number(limit) || 0))
    const rows = this.db
      .prepare(`SELECT * FROM history WHERE connection_id = ?${where} ORDER BY id DESC LIMIT ?`)
      .all(connectionId, ...values, count) as unknown as Row[]
    const { total } = this.db
      .prepare(`SELECT COUNT(*) AS total FROM history WHERE connection_id = ?${where}`)
      .get(connectionId, ...values) as { total: number }
    return { entries: rows.map(toEntry), total }
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM history WHERE id = ?').run(id)
  }

  clear(connectionId: string): void {
    this.db.prepare('DELETE FROM history WHERE connection_id = ?').run(connectionId)
  }
}

function toEntry(row: Row): HistoryEntry {
  return {
    id: row.id,
    connectionId: row.connection_id,
    database: row.database,
    sql: row.sql,
    ranAt: row.ran_at,
    durationMs: row.duration_ms,
    failed: row.failed !== 0,
  }
}
