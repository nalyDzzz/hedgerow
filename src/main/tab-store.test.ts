import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { KeptTab, KeptTabs } from '@shared/api'
import { TabStore } from './tab-store'

const first: KeptTab = { id: 'a', connectionId: 'local', title: 'Query 1', database: 'shop', sql: 'SELECT 1;' }
const second: KeptTab = { id: 'b', connectionId: 'local', title: 'orders', database: 'shop', sql: 'SELECT * FROM orders' }
const third: KeptTab = { id: 'c', connectionId: 'staging', title: 'Query 2', database: null, sql: '' }

describe('keeping query tabs', () => {
  let folder: string | null = null

  afterEach(() => {
    if (folder) rmSync(folder, { recursive: true, force: true })
    folder = null
  })

  it('has nothing kept at first', () => {
    expect(new TabStore(new DatabaseSync(':memory:')).load()).toEqual({ tabs: [], activeTabId: null })
  })

  it('gives back the tabs in their order, with the one that was showing', () => {
    const store = new TabStore(new DatabaseSync(':memory:'))
    store.keep({ tabs: [first, second, third], activeTabId: 'b' })
    expect(store.load()).toEqual({ tabs: [first, second, third], activeTabId: 'b' })
  })

  it('replaces what was kept before', () => {
    const store = new TabStore(new DatabaseSync(':memory:'))
    store.keep({ tabs: [first, second, third], activeTabId: 'b' })
    store.keep({ tabs: [third, first], activeTabId: null })
    expect(store.load()).toEqual({ tabs: [third, first], activeTabId: null })
    store.keep({ tabs: [], activeTabId: null })
    expect(store.load()).toEqual({ tabs: [], activeTabId: null })
  })

  it('keeps only what a tab was set to run', () => {
    const store = new TabStore(new DatabaseSync(':memory:'))
    const tab = { ...first, results: [{ rows: [[1]] }], sessionId: 'session', running: true }
    store.keep({ tabs: [tab], activeTabId: 'a' })
    expect(store.load().tabs).toEqual([first])
  })

  it('keeps them in the file, for the next time the app starts', () => {
    folder = mkdtempSync(join(tmpdir(), 'hedgerow-tabs-'))
    const file = join(folder, 'app.db')
    const before = new DatabaseSync(file)
    new TabStore(before).keep({ tabs: [first, third], activeTabId: 'c' })
    before.close()

    const after = new DatabaseSync(file)
    expect(new TabStore(after).load()).toEqual({ tabs: [first, third], activeTabId: 'c' })
    after.close()
  })

  it('keeps nothing new when a tab is not one, and leaves what was kept alone', () => {
    const store = new TabStore(new DatabaseSync(':memory:'))
    store.keep({ tabs: [first], activeTabId: 'a' })
    const broken = { tabs: [second, { ...third, sql: undefined }], activeTabId: 'b' } as unknown as KeptTabs
    expect(() => store.keep(broken)).toThrow()
    expect(() => store.keep({ activeTabId: null } as unknown as KeptTabs)).toThrow()
    expect(store.load()).toEqual({ tabs: [first], activeTabId: 'a' })
  })
})
