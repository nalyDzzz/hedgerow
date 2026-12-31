import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { safeStorage } from 'electron'
import type { ConnectionInput, SavedConnection } from '@shared/api'
import type { ConnectionParams, DriverId, TlsMode } from '@shared/driver'

interface Row {
  id: string
  name: string
  driver: string
  host: string
  port: number
  user: string
  password: Uint8Array | null
  database: string
  tls: string
  ca: string
  hue: number
  keep_history: number
  read_only: number
}

/**
 * Saved connections, kept in the app's SQLite file in its data folder.
 * Passwords are encrypted with the operating system's credential storage
 * and never leave the main process.
 */
export class ConnectionStore {
  private readonly db: DatabaseSync
  /** Passwords held only until quit, for systems with no credential storage. */
  private readonly unsavedPasswords = new Map<string, string>()

  constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        driver     TEXT NOT NULL,
        host       TEXT NOT NULL,
        port       INTEGER NOT NULL,
        user       TEXT NOT NULL,
        password   BLOB,
        database   TEXT NOT NULL DEFAULT '',
        tls        TEXT NOT NULL DEFAULT 'disabled',
        ca         TEXT NOT NULL DEFAULT '',
        hue        INTEGER NOT NULL DEFAULT 250,
        created_at INTEGER NOT NULL,
        keep_history INTEGER NOT NULL DEFAULT 1,
        read_only  INTEGER NOT NULL DEFAULT 0
      )
    `)
    // A file made by an earlier version has no column for the certificate authorities.
    const columns = this.db.prepare('PRAGMA table_info(connections)').all() as unknown as { name: string }[]
    if (!columns.some((column) => column.name === 'ca')) {
      this.db.exec("ALTER TABLE connections ADD COLUMN ca TEXT NOT NULL DEFAULT ''")
    }
    // Nor one for whether a connection keeps a history of what is run on it. Every connection did.
    if (!columns.some((column) => column.name === 'keep_history')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN keep_history INTEGER NOT NULL DEFAULT 1')
    }
    // Nor one for whether a connection is read-only. None was.
    if (!columns.some((column) => column.name === 'read_only')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0')
    }
  }

  list(): SavedConnection[] {
    const rows = this.db.prepare('SELECT * FROM connections ORDER BY created_at').all()
    return rows.map((row) => this.toSaved(row as unknown as Row))
  }

  save(input: ConnectionInput): SavedConnection {
    const id = input.id ?? randomUUID()
    const existing = this.row(id)

    let password = existing?.password ?? null
    if (input.password !== undefined) {
      this.unsavedPasswords.delete(id)
      if (input.password === '') {
        password = null
      } else if (safeStorage.isEncryptionAvailable()) {
        password = safeStorage.encryptString(input.password)
      } else {
        password = null
        this.unsavedPasswords.set(id, input.password)
      }
    }

    this.db
      .prepare(
        `INSERT INTO connections (id, name, driver, host, port, user, password, database, tls, ca, hue, created_at, keep_history, read_only)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, driver = excluded.driver, host = excluded.host,
           port = excluded.port, user = excluded.user, password = excluded.password,
           database = excluded.database, tls = excluded.tls, ca = excluded.ca, hue = excluded.hue,
           keep_history = excluded.keep_history, read_only = excluded.read_only`,
      )
      .run(
        id,
        input.name.trim() || input.host.trim(),
        input.driver,
        input.host.trim(),
        input.port,
        input.user.trim(),
        password,
        input.database.trim(),
        input.tls,
        input.ca ?? '',
        input.hue,
        Date.now(),
        (input.keepHistory ?? (existing ? existing.keep_history !== 0 : true)) ? 1 : 0,
        (input.readOnly ?? (existing ? existing.read_only !== 0 : false)) ? 1 : 0,
      )

    return this.toSaved(this.row(id)!)
  }

  remove(id: string): void {
    this.unsavedPasswords.delete(id)
    this.db.prepare('DELETE FROM connections WHERE id = ?').run(id)
  }

  /** Everything a driver needs to connect, password included. Main process only. */
  resolve(id: string): { driver: DriverId; params: ConnectionParams } {
    const row = this.row(id)
    if (!row) throw new Error('That connection no longer exists.')
    return {
      driver: row.driver as DriverId,
      params: {
        host: row.host,
        port: row.port,
        user: row.user,
        password: this.password(row),
        database: row.database || undefined,
        tls: row.tls as TlsMode,
        ca: row.ca || undefined,
        readOnly: row.read_only !== 0,
      },
    }
  }

  /** Whether statements run on this connection go into its history. False for one that no longer exists. */
  keepsHistory(id: string): boolean {
    const row = this.row(id)
    return row !== undefined && row.keep_history !== 0
  }

  /** Whether a password outlasts the app. Without credential storage it is held only until quit. */
  keepsPasswords(): boolean {
    return safeStorage.isEncryptionAvailable()
  }

  /** The stored password, for testing an edited connection whose password field was left alone. */
  passwordFor(id: string): string {
    const row = this.row(id)
    return row ? this.password(row) : ''
  }

  private password(row: Row): string {
    const unsaved = this.unsavedPasswords.get(row.id)
    if (unsaved !== undefined) return unsaved
    if (!row.password) return ''
    return safeStorage.decryptString(Buffer.from(row.password))
  }

  private row(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as unknown as Row | undefined
  }

  private toSaved(row: Row): SavedConnection {
    return {
      id: row.id,
      name: row.name,
      driver: row.driver as DriverId,
      host: row.host,
      port: row.port,
      user: row.user,
      database: row.database,
      tls: row.tls as TlsMode,
      ca: row.ca,
      hue: row.hue,
      hasPassword: row.password !== null || this.unsavedPasswords.has(row.id),
      keepHistory: row.keep_history !== 0,
      readOnly: row.read_only !== 0,
    }
  }
}
