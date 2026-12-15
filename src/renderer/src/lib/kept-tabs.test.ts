import { describe, expect, it } from 'vitest'
import type { KeptTab } from '@shared/api'
import { keptRowLimit, lastQueryNumber, restorableTabs, snapshotTabs } from './kept-tabs'

function tab(id: string, connectionId = 'local'): KeptTab {
  return { id, connectionId, title: `Query ${id}`, database: 'shop', sql: `SELECT ${id}` }
}

const local = new Set(['local'])

describe('what is kept of the open tabs', () => {
  it('keeps what each tab was set to run, and none of what it holds', () => {
    const open = { ...tab('1'), sessionId: 's', results: [{}], running: true, transaction: true }
    expect(snapshotTabs([open, tab('2')], '2')).toEqual({ tabs: [tab('1'), tab('2')], activeTabId: '2' })
  })

  it('keeps the row limit, and none of the values given for parameters', () => {
    const open = { ...tab('1'), rowLimit: 5000, parameters: { customer: { text: '7', kind: 'number' } } }
    expect(snapshotTabs([open], '1')).toEqual({ tabs: [{ ...tab('1'), rowLimit: 5000 }], activeTabId: '1' })
    expect(JSON.stringify(snapshotTabs([open], '1'))).not.toContain('customer')
  })

  it('names no tab as showing when none is', () => {
    expect(snapshotTabs([], null)).toEqual({ tabs: [], activeTabId: null })
    expect(snapshotTabs([tab('1')], 'closed')).toEqual({ tabs: [tab('1')], activeTabId: null })
  })
})

describe('which kept tabs come back', () => {
  it('brings back every tab whose connection is still saved, in order', () => {
    const kept = { tabs: [tab('1'), tab('2'), tab('3')], activeTabId: '2' }
    expect(restorableTabs(kept, local)).toEqual(kept)
  })

  it('drops a tab whose connection was deleted', () => {
    const kept = { tabs: [tab('1'), tab('2', 'deleted'), tab('3')], activeTabId: '1' }
    expect(restorableTabs(kept, local)).toEqual({ tabs: [tab('1'), tab('3')], activeTabId: '1' })
  })

  it('shows the tab after the one that was showing, when that one is dropped', () => {
    const kept = { tabs: [tab('1'), tab('2', 'deleted'), tab('3'), tab('4')], activeTabId: '2' }
    expect(restorableTabs(kept, local).activeTabId).toBe('3')
  })

  it('shows the last tab when the one that was showing was the last and is dropped', () => {
    const kept = { tabs: [tab('1'), tab('2'), tab('3', 'deleted')], activeTabId: '3' }
    expect(restorableTabs(kept, local).activeTabId).toBe('2')
  })

  it('brings back nothing when every connection is gone', () => {
    const kept = { tabs: [tab('1'), tab('2')], activeTabId: '1' }
    expect(restorableTabs(kept, new Set())).toEqual({ tabs: [], activeTabId: null })
  })

  it('brings a tab back once, even if it was kept twice', () => {
    const kept = { tabs: [tab('1'), tab('2'), { ...tab('1'), sql: 'SELECT again' }], activeTabId: '1' }
    expect(restorableTabs(kept, local)).toEqual({ tabs: [tab('1'), tab('2')], activeTabId: '1' })
  })
})

describe('the row limit of a tab that comes back', () => {
  const choices = [500, 1000, 5000]

  it('is the one it was kept with', () => {
    expect(keptRowLimit({ ...tab('1'), rowLimit: 5000 }, choices, 1000)).toBe(5000)
  })

  it('is the usual one for a tab kept before the row limit was, or with one that can no longer be chosen', () => {
    expect(keptRowLimit(tab('1'), choices, 1000)).toBe(1000)
    expect(keptRowLimit({ ...tab('1'), rowLimit: 2500 }, choices, 1000)).toBe(1000)
  })
})

describe('numbering new tabs after the ones that came back', () => {
  it('counts on from the highest number of a query tab', () => {
    expect(lastQueryNumber(['Query 2', 'orders', 'Query 11', 'Query 3'])).toBe(11)
  })

  it('reads only titles the app gave', () => {
    expect(lastQueryNumber([])).toBe(0)
    expect(lastQueryNumber(['orders', 'Query', 'Query 4 copy', 'My Query 9'])).toBe(0)
  })
})
