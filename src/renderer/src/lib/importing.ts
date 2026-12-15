/**
 * Runs an import of rows read from a file: on a session of its own, so that
 * the tree and the tabs do not wait for it, and in one transaction, so that it
 * happens whole or not at all. A new table is made first, and dropped again if
 * the rows do not all go in, so that a failed or stopped import leaves nothing
 * behind. The calls it makes are handed in, so that it can be tested without a
 * database.
 */
import type { AppApi } from '@shared/api'
import type { StatementResult, TableRef } from '@shared/driver'
import { formatCount } from './format'

/** The calls an import makes. */
export type ImportApi = {
  sessions: Pick<AppApi['sessions'], 'open' | 'close' | 'usable' | 'execute' | 'cancel' | 'importRows' | 'planSchemaChange'>
}

/** What to import, and where. */
export interface ImportJob {
  connectionId: string
  table: TableRef
  /** For a new table, the statements that make it, as they were shown. Null for a table that is there. */
  create: string[] | null
  /** The table's columns the values go into. */
  columns: string[]
  /** The values of each row, in the order of `columns`. */
  rows: (string | null)[][]
  /** The line of the file each row starts on. */
  lines: number[]
}

export type ImportResult =
  | { ok: true; inserted: number }
  | {
      ok: false
      /** True when it was stopped, rather than refused. */
      stopped: boolean
      /** Why, in words fit to show a person as-is. Empty when it was stopped. */
      message: string
      /** The line of the file that holds the row the table refused, when one did. */
      line?: number
      /** Present when it cannot be said that nothing was left behind, saying what may have been. */
      notUndone?: string
    }

/** How many rows go to the driver at a time. It writes them as statements of about a megabyte each. */
export const IMPORT_BATCH = 1000

const options = { rowLimit: 1 }

export class ImportRun {
  private sessionId: string | null = null
  private stopping = false
  private committing = false
  /** Rows earlier batches added to a table that keeps no transactions. They stay, whatever comes after. */
  private kept = 0

  constructor(
    private readonly api: ImportApi,
    private readonly job: ImportJob,
    /** Told how many rows are in after each batch. They are not stored until the end. */
    private readonly progress: (inserted: number) => void = () => {},
  ) {}

  /** Stops the import, which then takes back what it did. Too late once the rows are being committed. */
  async stop(): Promise<void> {
    if (this.committing) return
    this.stopping = true
    if (this.sessionId) await this.api.sessions.cancel(this.sessionId).catch(() => {})
  }

  async run(): Promise<ImportResult> {
    const { api, job } = this
    /** True once the new table has been made, so that it has to be dropped again if the rows do not go in. */
    let created = false
    const execute = async (sql: string): Promise<StatementResult> => {
      const result = await api.sessions.execute(this.sessionId!, sql, options)
      if (result.kind === 'error') throw Object.assign(new Error(result.message), { connectionLost: result.connectionLost })
      return result
    }

    try {
      this.sessionId = (await api.sessions.open(job.connectionId, job.table.database)).sessionId
      for (const sql of job.create ?? []) {
        await execute(sql)
        created = true
      }
      if (this.stopping) return await this.undo(created, { stopped: true, message: '' })
      await execute('START TRANSACTION')

      let inserted = 0
      for (let first = 0; first < job.rows.length; first += IMPORT_BATCH) {
        if (this.stopping) return await this.undo(created, { stopped: true, message: '' })
        const rows = job.rows.slice(first, first + IMPORT_BATCH)
        const outcome = await api.sessions.importRows(this.sessionId, { table: job.table, columns: job.columns, rows })
        if (!outcome.ok) {
          const stopped = this.stopping || outcome.code === 'ER_QUERY_INTERRUPTED'
          return await this.undo(created, {
            stopped,
            message: stopped ? '' : outcome.message,
            ...(outcome.row !== undefined ? { line: job.lines[first + outcome.row] } : {}),
            ...(outcome.notUndone ? { notUndone: outcome.notUndone } : {}),
          })
        }
        inserted += outcome.inserted
        if (outcome.kept) this.kept += outcome.inserted
        this.progress(inserted)
      }

      if (this.stopping) return await this.undo(created, { stopped: true, message: '' })
      this.committing = true
      try {
        await execute('COMMIT')
      } catch (error) {
        if (!(error as { connectionLost?: boolean }).connectionLost) throw error
        return {
          ok: false,
          stopped: false,
          message: (error as Error).message,
          notUndone:
            'The connection failed while the rows were being committed, so it is not known whether they were ' +
            'stored. Look at the table to see what it holds now.',
        }
      }
      return { ok: true, inserted }
    } catch (error) {
      return await this.undo(created, {
        stopped: this.stopping,
        message: this.stopping ? '' : error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (this.sessionId) void api.sessions.close(this.sessionId).catch(() => {})
    }
  }

  /** Says which rows stay in a table that keeps no transactions, besides what the driver said of the last batch. */
  private withKept(failed: Extract<ImportResult, { ok: false }>): Extract<ImportResult, { ok: false }> {
    if (this.kept === 0) return failed
    const rows = this.kept === 1 ? 'the row' : `the ${formatCount(this.kept)} rows`
    const kept =
      `The table cannot take rows back, so ${rows} added before the import ${failed.stopped ? 'was stopped' : 'failed'} ` +
      `${this.kept === 1 ? 'stays' : 'stay'} in it` +
      (failed.notUndone ? ', and some of the rows after them may too.' : '.')
    return { ...failed, notUndone: kept }
  }

  /**
   * Takes back what the import did: rolls back the rows, and drops the table
   * it made. Says so when that may not have worked.
   */
  private async undo(created: boolean, why: Omit<Extract<ImportResult, { ok: false }>, 'ok'>): Promise<ImportResult> {
    const { api, job } = this
    const failed = this.withKept({ ok: false, ...why })
    let sessionId = this.sessionId
    // A session that failed is gone, and the server took back what it had not committed.
    if (sessionId && (await api.sessions.usable(sessionId).catch(() => false))) {
      await api.sessions.execute(sessionId, 'ROLLBACK', options).catch(() => {})
    } else {
      sessionId = null
    }
    if (!created) return failed
    let opened: string | null = null
    try {
      // The table outlasts a session that failed. Another one drops it.
      if (!sessionId) sessionId = opened = (await api.sessions.open(job.connectionId, job.table.database)).sessionId
      const plan = await api.sessions.planSchemaChange(sessionId, { kind: 'drop', table: job.table, view: false })
      for (const sql of plan.statements) {
        const result = await api.sessions.execute(sessionId, sql, options)
        if (result.kind === 'error') throw new Error(result.message)
      }
      // Rows that stayed in the new table went with it.
      const { notUndone: _gone, ...undone } = failed
      return undone
    } catch (error) {
      return {
        ...failed,
        notUndone: `The new table \`${job.table.table}\` was made, and could not be dropped again: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }
    } finally {
      if (opened) void api.sessions.close(opened).catch(() => {})
    }
  }
}
