import { describe, expect, it } from 'vitest'
import {
  arrangedLayout,
  columnKeys,
  columnLayout,
  fitArrangement,
  rearrange,
  type Arrangement,
  type ColumnChange,
} from './columns'

/** Keys for columns of one table, by name. */
const keysOf = (...names: string[]) => columnKeys(names.map((name) => ({ name, table: 't' })))
/** The names of the columns drawn, from the left. */
const drawn = (names: string[], arrangement: Arrangement | undefined) =>
  arrangedLayout(keysOf(...names), arrangement).shown.map((col) => names[col])

describe('where columns are drawn', () => {
  it('draws every column where it stands in the result when none were arranged', () => {
    const layout = columnLayout(3)
    expect(layout.count).toBe(3)
    expect(layout.pinned).toBe(0)
    expect([0, 1, 2].map(layout.colAt)).toEqual([0, 1, 2])
    expect([0, 1, 2].map(layout.positionOf)).toEqual([0, 1, 2])
  })

  it('draws only the columns on show, in their order, and finds no place for a hidden one', () => {
    const layout = columnLayout(5, [3, 0, 4], 1)
    expect(layout.count).toBe(3)
    expect(layout.pinned).toBe(1)
    expect([0, 1, 2].map(layout.colAt)).toEqual([3, 0, 4])
    expect([0, 1, 2, 3, 4].map(layout.positionOf)).toEqual([1, -1, -1, 0, 2])
  })
})

describe('column keys', () => {
  it('tells apart the same name from two tables, and the same name twice from one', () => {
    const keys = columnKeys([
      { name: 'id', table: 'orders' },
      { name: 'id', table: 'customers' },
      { name: 'id', table: 'orders' },
      { name: 'total' },
    ])
    expect(new Set(keys).size).toBe(4)
    // The same columns again get the same keys.
    expect(columnKeys([{ name: 'id', table: 'orders' }])[0]).toBe(keys[0])
  })
})

describe('an arrangement fitted to a result', () => {
  const names = ['id', 'name', 'email', 'created']
  const keys = keysOf(...names)

  it('is the result as it stands when nothing was arranged', () => {
    expect(fitArrangement(keys, undefined)).toEqual({ order: keys, hidden: [], pinned: [] })
  })

  it('leaves out the columns the result does not have', () => {
    const arrangement = { order: [keys[2], 'gone', keys[0], keys[1], keys[3]], hidden: ['gone'], pinned: ['gone'] }
    expect(fitArrangement(keys, arrangement)).toEqual({ order: [keys[2], keys[0], keys[1], keys[3]], hidden: [], pinned: [] })
  })

  it('puts a column it did not know of after the one before it in the result', () => {
    // A table that gained "name" after the arrangement was made.
    const arrangement = { order: [keys[3], keys[0], keys[2]], hidden: [], pinned: [] }
    expect(fitArrangement(keys, arrangement).order).toEqual([keys[3], keys[0], keys[1], keys[2]])
    // A new first column goes first.
    expect(fitArrangement(keys, { order: [keys[2], keys[1], keys[3]], hidden: [], pinned: [] }).order[0]).toBe(keys[0])
  })

  it('puts the pinned columns first, in the order they stood in', () => {
    const arrangement = { order: keys, hidden: [], pinned: [keys[3], keys[1]] }
    expect(fitArrangement(keys, arrangement)).toEqual({
      order: [keys[1], keys[3], keys[0], keys[2]],
      hidden: [],
      pinned: [keys[1], keys[3]],
    })
  })

  it('shows every column rather than none', () => {
    expect(fitArrangement(keys, { order: keys, hidden: keys, pinned: [] }).hidden).toEqual([])
  })
})

describe('changing the arrangement', () => {
  const names = ['id', 'name', 'email', 'created', 'notes']
  const keys = keysOf(...names)
  const change = (arrangement: Arrangement | undefined, ...changes: ColumnChange[]) =>
    changes.reduce((current, next) => rearrange(keys, current, next), arrangement)

  it('hides columns and shows them again', () => {
    const hidden = change(undefined, { kind: 'show', columns: [1, 3], shown: false })
    expect(drawn(names, hidden)).toEqual(['id', 'email', 'notes'])
    expect(change(hidden, { kind: 'show', columns: [3], shown: true }, { kind: 'show', columns: [1], shown: true })).toBeUndefined()
  })

  it('keeps one column shown: of those that would all be hidden, the first drawn', () => {
    const hidden = change(undefined, { kind: 'show', columns: [0, 1, 2, 3], shown: false })
    expect(drawn(names, hidden)).toEqual(['notes'])
    expect(drawn(names, change(hidden, { kind: 'show', columns: [4], shown: false }))).toEqual(['notes'])
    expect(drawn(names, change(undefined, { kind: 'show', columns: [0, 1, 2, 3, 4], shown: false }))).toEqual(['id'])
    const moved = change(undefined, { kind: 'move', column: 3, beside: 0, after: false })
    expect(drawn(names, change(moved, { kind: 'show', columns: [4, 3, 2, 1, 0], shown: false }))).toEqual(['created'])
  })

  it('pins columns after those pinned already, and unpins them to the start of the rest', () => {
    const pinned = change(undefined, { kind: 'pin', columns: [2], pinned: true }, { kind: 'pin', columns: [4, 0], pinned: true })
    expect(drawn(names, pinned)).toEqual(['email', 'id', 'notes', 'name', 'created'])
    expect(arrangedLayout(keys, pinned).pinned).toBe(3)
    const unpinned = change(pinned, { kind: 'pin', columns: [2], pinned: false })
    expect(drawn(names, unpinned)).toEqual(['id', 'notes', 'email', 'name', 'created'])
    expect(arrangedLayout(keys, unpinned).pinned).toBe(2)
  })

  it('leaves a column that is pinned already where it is when it is pinned again', () => {
    const pinned = change(undefined, { kind: 'pin', columns: [3, 1], pinned: true })
    expect(change(pinned, { kind: 'pin', columns: [1], pinned: true })).toBe(pinned)
  })

  it('counts only the pinned columns that are shown as pinned in the grid', () => {
    const arrangement = change(undefined, { kind: 'pin', columns: [0, 1], pinned: true }, { kind: 'show', columns: [1], shown: false })
    const layout = arrangedLayout(keys, arrangement)
    expect(layout.pinned).toBe(1)
    expect(layout.shown.map((col) => names[col])).toEqual(['id', 'email', 'created', 'notes'])
  })

  it('moves a column before or after another', () => {
    expect(drawn(names, change(undefined, { kind: 'move', column: 4, beside: 1, after: false }))).toEqual([
      'id',
      'notes',
      'name',
      'email',
      'created',
    ])
    expect(drawn(names, change(undefined, { kind: 'move', column: 0, beside: 3, after: true }))).toEqual([
      'name',
      'email',
      'created',
      'id',
      'notes',
    ])
    // Put back where it was, the arrangement is the result's own again.
    const moved = change(undefined, { kind: 'move', column: 0, beside: 3, after: true })
    expect(change(moved, { kind: 'move', column: 0, beside: 1, after: false })).toBeUndefined()
  })

  it('pins a column moved among the pinned ones, and unpins one moved out of them', () => {
    const pinned = change(undefined, { kind: 'pin', columns: [0, 1], pinned: true })
    // After the last pinned column, it joins them.
    const joined = change(pinned, { kind: 'move', column: 3, beside: 1, after: true })
    expect(drawn(names, joined)).toEqual(['id', 'name', 'created', 'email', 'notes'])
    expect(arrangedLayout(keys, joined).pinned).toBe(3)
    // Before the first column that is not pinned, it does not.
    const apart = change(pinned, { kind: 'move', column: 3, beside: 2, after: false })
    expect(drawn(names, apart)).toEqual(['id', 'name', 'created', 'email', 'notes'])
    expect(arrangedLayout(keys, apart).pinned).toBe(2)
    // A pinned column moved among the rest is no longer pinned.
    const out = change(pinned, { kind: 'move', column: 0, beside: 4, after: true })
    expect(drawn(names, out)).toEqual(['name', 'email', 'created', 'notes', 'id'])
    expect(arrangedLayout(keys, out).pinned).toBe(1)
  })

  it('steps a column up and down, across the edge of the pinned ones', () => {
    const pinned = change(undefined, { kind: 'pin', columns: [0], pinned: true })
    const down = change(pinned, { kind: 'step', column: 2, by: 1 })
    expect(drawn(names, down)).toEqual(['id', 'name', 'created', 'email', 'notes'])
    // The first column that is not pinned, stepped up, is pinned in its place.
    const up = change(pinned, { kind: 'step', column: 1, by: -1 })
    expect(drawn(names, up)).toEqual(names)
    expect(arrangedLayout(keys, up).pinned).toBe(2)
    // And the last pinned one, stepped down, is not.
    expect(change(up, { kind: 'step', column: 1, by: 1 })).toEqual(pinned)
    // Nothing is pinned by stepping when nothing is pinned.
    expect(change(undefined, { kind: 'step', column: 0, by: -1 })).toBeUndefined()
    expect(change(undefined, { kind: 'step', column: 4, by: 1 })).toBeUndefined()
  })

  it('goes back to the result as it stands', () => {
    const arranged = change(undefined, { kind: 'pin', columns: [3], pinned: true }, { kind: 'show', columns: [1], shown: false })
    expect(change(arranged, { kind: 'reset' })).toBeUndefined()
  })
})
