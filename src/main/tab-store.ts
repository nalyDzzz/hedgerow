import type { DatabaseSync } from 'node:sqlite'
import type { KeptTab, KeptTabs } from '@shared/api'

interface Row {
  id: string
  connection_id: string
  title: string
  database: string | null
  sql: string
  active: number
  row_limit: number | null
}

/** Throws unless `value` is a tab as the renderer sends it, and gives back only the fields that are kept. */
function keptTab(value: unknown): KeptTab {
  const tab = value as Partial<Record<keyof KeptTab, unknown>> | null
  if (
    typeof tab !== 'object' ||
    tab === null ||
    typeof tab.id !== 'string' ||
    typeof tab.connectionId !== 'string' ||
    typeof tab.title !== 'string' ||
    typeof tab.sql !== 'string' ||
    !(tab.database === null || typeof tab.database === 'string')
  ) {
    throw new Error('A tab to keep is missing a field.')
  }
  const kept: KeptTab = { id: tab.id, connectionId: tab.connectionId, title: tab.title, database: tab.database, sql: tab.sql }
  // A row limit that is not a whole number of rows is left out, and the tab comes back with the usual one.
  if (Number.isSafeInteger(tab.rowLimit) && (tab.rowLimit as number) > 0) kept.rowLimit = tab.rowLimit as number
  return kept
}

/**
 * The query tabs that were open when the app last closed, kept in the app's SQLite
 * file so that they come back when it starts again. A tab is kept as what it was set
 * to run: its SQL, its connection, its database and its row limit. Its results never
 * are, and nor are the values given for its parameters.
 */
export class TabStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tabs (
        position      INTEGER PRIMARY KEY,
        id            TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        title         TEXT NOT NULL,
        database      TEXT,
        sql           TEXT NOT NULL,
        active        INTEGER NOT NULL DEFAULT 0,
        row_limit     INTEGER
      )
    `)
    // Tabs kept by a build from before the row limit was.
    const columns = db.prepare('PRAGMA table_info(tabs)').all() as unknown as { name: string }[]
    if (!columns.some((column) => column.name === 'row_limit')) db.exec('ALTER TABLE tabs ADD COLUMN row_limit INTEGER')
  }

  /** The tabs as they were last kept, in the order they were in. */
  load(): KeptTabs {
    const rows = this.db.prepare('SELECT * FROM tabs ORDER BY position').all() as unknown as Row[]
    return {
      tabs: rows.map((row) => ({
        id: row.id,
        connectionId: row.connection_id,
        title: row.title,
        database: row.database,
        sql: row.sql,
        ...(row.row_limit === null ? {} : { rowLimit: row.row_limit }),
      })),
      activeTabId: rows.find((row) => row.active)?.id ?? null,
    }
  }

  /** Keeps these tabs in place of the ones kept before, all of them or none. */
  keep(kept: KeptTabs): void {
    if (!Array.isArray(kept?.tabs)) throw new Error('There are no tabs to keep.')
    const tabs = kept.tabs.map(keptTab)
    const insert = this.db.prepare(
      'INSERT INTO tabs (position, id, connection_id, title, database, sql, active, row_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM tabs')
      tabs.forEach((tab, position) => {
        const active = tab.id === kept.activeTabId ? 1 : 0
        insert.run(position, tab.id, tab.connectionId, tab.title, tab.database, tab.sql, active, tab.rowLimit ?? null)
      })
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
