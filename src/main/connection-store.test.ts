import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { ConnectionInput } from '@shared/api'
import { ConnectionStore } from './connection-store'

// No password, so the system's credential storage is not needed.
const input: ConnectionInput = {
  name: 'Local',
  driver: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  password: '',
  database: 'shop',
  tls: 'disabled',
  hue: 150,
}

describe('whether a connection keeps a history', () => {
  it('keeps one unless told not to', () => {
    const store = new ConnectionStore(new DatabaseSync(':memory:'))
    const kept = store.save(input)
    const quiet = store.save({ ...input, name: 'Private', keepHistory: false })
    expect([kept.keepHistory, quiet.keepHistory]).toEqual([true, false])
    expect(store.keepsHistory(kept.id)).toBe(true)
    expect(store.keepsHistory(quiet.id)).toBe(false)
  })

  it('stays as it was when a save leaves it out', () => {
    const store = new ConnectionStore(new DatabaseSync(':memory:'))
    const { id } = store.save({ ...input, keepHistory: false })
    expect(store.save({ ...input, id, name: 'Renamed' }).keepHistory).toBe(false)
    expect(store.save({ ...input, id, keepHistory: true }).keepHistory).toBe(true)
  })

  it('is no for a connection that does not exist', () => {
    expect(new ConnectionStore(new DatabaseSync(':memory:')).keepsHistory('gone')).toBe(false)
  })

  it('is yes for every connection saved by an earlier version', () => {
    const db = new DatabaseSync(':memory:')
    // The table as version 0.6.0 made it.
    db.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, driver TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
        user TEXT NOT NULL, password BLOB, database TEXT NOT NULL DEFAULT '', tls TEXT NOT NULL DEFAULT 'disabled',
        ca TEXT NOT NULL DEFAULT '', hue INTEGER NOT NULL DEFAULT 250, created_at INTEGER NOT NULL
      );
      INSERT INTO connections (id, name, driver, host, port, user, created_at)
      VALUES ('old', 'Old', 'mysql', 'db.example', 3306, 'app', 1);
    `)
    const store = new ConnectionStore(db)
    expect(store.list()).toMatchObject([{ id: 'old', name: 'Old', keepHistory: true }])
    expect(store.keepsHistory('old')).toBe(true)
  })
})
