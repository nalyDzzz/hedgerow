import type { DatabaseSync } from 'node:sqlite'
import type { HistoryEntry, HistoryPage, RanStatement } from '@shared/api'
import type { DriverId, StatementCheck } from '@shared/driver'

/** How many statements a connection's history holds. The oldest go first. */
export const HISTORY_SIZE = 5_000
/** The most a statement can hold, in characters, and still be kept. A pasted dump is not something to look for again. */
export const LONGEST_STATEMENT = 100_000
/** How many characters at the start of a statement the index that finds it again holds. */
const INDEXED = 200

interface Row {
  id: number
  connection_id: string
  database: string | null
  sql: string
  ran_at: number
  duration_ms: number
  failed: number
  explain_analyze: number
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
    !(ran.explainAnalyze === undefined || typeof ran.explainAnalyze === 'boolean') ||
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
    explainAnalyze: ran.explainAnalyze === true,
  }
}

/**
 * The statements that may be kept: those whose driver finds no password in them, such as
 * `CREATE USER ... IDENTIFIED BY '...'` has. Such a statement is left out whole rather than
 * kept with the password hidden, which a mistake in the quoting could give away. A statement
 * whose connection has no driver any more is left out too. Rejects when a driver cannot say,
 * so that nothing is kept that was not looked at.
 */
export async function withoutPasswords(
  statements: RanStatement[],
  driverOf: (connectionId: string) => DriverId | undefined,
  check: (driver: DriverId, statements: string[]) => Promise<StatementCheck[]>,
): Promise<RanStatement[]> {
  if (!Array.isArray(statements)) throw new Error('There are no statements to keep.')
  const all = statements.map(ranStatement)
  const byDriver = new Map<DriverId, RanStatement[]>()
  for (const ran of all) {
    const driver = driverOf(ran.connectionId)
    if (driver) byDriver.set(driver, [...(byDriver.get(driver) ?? []), ran])
  }
  const safe = new Set<RanStatement>()
  for (const [driver, ran] of byDriver) {
    const checks = await check(driver, ran.map((each) => each.sql))
    ran.forEach((each, at) => {
      if (checks[at] && !checks[at].password) safe.add(each)
    })
  }
  return all.filter((ran) => safe.has(ran))
}

/** What the history asks of the rest of the app before it keeps a statement. */
export interface HistoryGate {
  /** False for a connection set to keep no history, and for one that no longer exists. */
  keepsHistory(connectionId: string): boolean
  driverOf(connectionId: string): DriverId | undefined
  /** The driver's checks of statements, one for each, which say whether a statement carries a password. */
  check(driver: DriverId, statements: string[]): Promise<StatementCheck[]>
}

/**
 * Keeps statements that ran, except those of a connection that keeps no history and those that
 * carry a password. Whether a connection keeps a history is asked again once the driver has
 * answered: meanwhile the connection may have been deleted, and its history with it, or set to keep none.
 */
export async function recordRan(history: HistoryStore, statements: RanStatement[], gate: HistoryGate): Promise<void> {
  if (!Array.isArray(statements)) throw new Error('There are no statements to keep.')
  const keeps = (ran: RanStatement) => gate.keepsHistory(ran.connectionId)
  const wanted = statements.map(ranStatement).filter(keeps)
  if (wanted.length === 0) return
  const safe = await withoutPasswords(wanted, (id) => gate.driverOf(id), (driver, sql) => gate.check(driver, sql))
  history.record(safe.filter(keeps))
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
        failed        INTEGER NOT NULL,
        -- 1 when Explain Analyze ran it.
        explain_analyze INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS history_by_connection ON history (connection_id, id);
    `)
    // A history kept by a build from before the column was added.
    const columns = db.prepare('PRAGMA table_info(history)').all() as unknown as { name: string }[]
    if (!columns.some((column) => column.name === 'explain_analyze')) {
      db.exec('ALTER TABLE history ADD COLUMN explain_analyze INTEGER NOT NULL DEFAULT 0')
    }
    // Finds a statement that ran before without reading the whole history of its connection, which
    // made each save slower the fuller the history was. Only the start of the statement is in it, so
    // that a long one is not stored twice.
    db.exec(`CREATE INDEX IF NOT EXISTS history_by_statement ON history (connection_id, substr(sql, 1, ${INDEXED}))`)
    this.waitsForDisk = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode !== 'wal'
  }

  /**
   * Whether saving the history waits until the disk has it. With a write-ahead log it does not:
   * a power cut can then lose the last statements saved, but never the file, nor what the saved
   * connections and kept tabs that share it have saved, which still wait. Without one it waits,
   * since a power cut at the wrong moment could otherwise damage the file.
   */
  private readonly waitsForDisk: boolean

  /** Keeps statements that ran just now, in the order they ran. */
  record(statements: RanStatement[], now = Date.now()): void {
    if (!Array.isArray(statements)) throw new Error('There are no statements to keep.')
    const kept = statements
      .map(ranStatement)
      .filter((ran) => ran.sql.trim() !== '' && ran.sql.length <= LONGEST_STATEMENT)
    if (kept.length === 0) return

    // Explain Analyze of a statement and running it are listed apart.
    const forget = this.db.prepare(
      `DELETE FROM history WHERE connection_id = ? AND substr(sql, 1, ${INDEXED}) = substr(?, 1, ${INDEXED})
         AND database IS ? AND sql = ? AND explain_analyze = ?`,
    )
    const insert = this.db.prepare(
      `INSERT INTO history (connection_id, database, sql, ran_at, duration_ms, failed, explain_analyze)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    // Everything older than the newest HISTORY_SIZE.
    const trim = this.db.prepare(
      `DELETE FROM history WHERE connection_id = ? AND id <= (
         SELECT id FROM history WHERE connection_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
       )`,
    )
    const synchronous = this.waitsForDisk
      ? null
      : Number((this.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)
    if (synchronous !== null) this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('BEGIN')
    try {
      for (const ran of kept) {
        const analyze = ran.explainAnalyze ? 1 : 0
        forget.run(ran.connectionId, ran.sql, ran.database, ran.sql, analyze)
        insert.run(ran.connectionId, ran.database, ran.sql, now, ran.durationMs, ran.failed ? 1 : 0, analyze)
      }
      for (const connectionId of new Set(kept.map((ran) => ran.connectionId))) {
        trim.run(connectionId, connectionId, HISTORY_SIZE)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      if (synchronous !== null) this.db.exec(`PRAGMA synchronous = ${synchronous}`)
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
    explainAnalyze: row.explain_analyze !== 0,
  }
}
