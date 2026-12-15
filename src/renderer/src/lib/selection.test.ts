import { describe, expect, it } from 'vitest'
import type { StagedChanges } from '../store'
import { columnLayout } from './columns'
import { blockColumns, blockRows, blockSize, blockValues, rowLayout, selectedBlock, shownValue } from './selection'

describe('where rows are drawn', () => {
  it('draws the rows of a result in their order, then the new rows', () => {
    const layout = rowLayout(3, 2)
    expect(layout.count).toBe(5)
    expect([0, 1, 2, 3, 4].map(layout.rowAt)).toEqual([0, 1, 2, 3, 4])
    expect([0, 1, 2, 3, 4].map(layout.positionOf)).toEqual([0, 1, 2, 3, 4])
  })

  it('draws only the rows a search kept, in the order they stand in, with the new rows after them', () => {
    const layout = rowLayout(5, 1, [4, 1, 2])
    expect(layout.count).toBe(4)
    expect([0, 1, 2, 3].map(layout.rowAt)).toEqual([4, 1, 2, 5])
    expect([0, 1, 2, 3, 4, 5].map(layout.positionOf)).toEqual([-1, 1, 2, -1, 0, 3])
  })
})

describe('the block a selection covers', () => {
  const plain = rowLayout(10, 0)

  it('is one cell when nothing more was selected', () => {
    expect(selectedBlock({ row: 4, col: 2 }, plain, columnLayout(5))).toEqual({ top: 4, bottom: 4, left: 2, right: 2 })
  })

  it('reaches from where it started to the cell the keyboard is on, whichever way that is', () => {
    expect(selectedBlock({ row: 2, col: 1, anchor: { row: 6, col: 3 } }, plain, columnLayout(5))).toEqual({
      top: 2,
      bottom: 6,
      left: 1,
      right: 3,
    })
    expect(selectedBlock({ row: 6, col: 3, anchor: { row: 2, col: 1 } }, plain, columnLayout(5))).toEqual({
      top: 2,
      bottom: 6,
      left: 1,
      right: 3,
    })
  })

  it('takes in every column for whole rows, and every row for whole columns', () => {
    expect(selectedBlock({ row: 3, col: 2, anchor: { row: 1, col: 2 }, whole: 'rows' }, plain, columnLayout(5))).toEqual({
      top: 1,
      bottom: 3,
      left: 0,
      right: 4,
    })
    expect(selectedBlock({ row: 3, col: 4, anchor: { row: 3, col: 1 }, whole: 'columns' }, plain, columnLayout(5))).toEqual({
      top: 0,
      bottom: 9,
      left: 1,
      right: 4,
    })
  })

  it('takes in everything, wherever the keyboard is', () => {
    expect(selectedBlock({ row: 3, col: 2, whole: 'all' }, plain, columnLayout(5))).toEqual({ top: 0, bottom: 9, left: 0, right: 4 })
  })

  it('goes by where rows are drawn, so the rows a search hides are left out', () => {
    // Rows 7, 3, 5 and 1 are on show, in that order.
    const searched = rowLayout(10, 0, [7, 3, 5, 1])
    const block = selectedBlock({ row: 5, col: 0, anchor: { row: 7, col: 0 } }, searched, columnLayout(2))!
    expect(block).toEqual({ top: 0, bottom: 2, left: 0, right: 0 })
    expect(blockRows(block, searched)).toEqual([7, 3, 5])
    const whole = selectedBlock({ row: 3, col: 1, whole: 'columns' }, searched, columnLayout(2))!
    expect(blockRows(whole, searched)).toEqual([7, 3, 5, 1])
  })

  it('is the one cell the keyboard is on when the other corner is hidden or gone', () => {
    const searched = rowLayout(10, 0, [7, 3])
    expect(selectedBlock({ row: 3, col: 1, anchor: { row: 4, col: 0 } }, searched, columnLayout(2))).toEqual({
      top: 1,
      bottom: 1,
      left: 1,
      right: 1,
    })
    // A new row that was the other corner has been taken away.
    expect(selectedBlock({ row: 1, col: 0, anchor: { row: 12, col: 0 } }, rowLayout(10, 1), columnLayout(2))).toEqual({
      top: 1,
      bottom: 1,
      left: 0,
      right: 0,
    })
  })

  it('is nothing when the cell the keyboard is on is hidden, or there is nothing to select', () => {
    expect(selectedBlock({ row: 4, col: 0 }, rowLayout(10, 0, [1, 2]), columnLayout(3))).toBeNull()
    expect(selectedBlock(null, plain, columnLayout(3))).toBeNull()
    expect(selectedBlock({ row: 0, col: 0 }, rowLayout(0, 0), columnLayout(3))).toBeNull()
  })

  it('is nothing for a column the result does not have', () => {
    expect(selectedBlock({ row: 0, col: 9, anchor: { row: 0, col: 1 } }, plain, columnLayout(3))).toBeNull()
  })

  it('counts its cells and lists its columns', () => {
    const block = { top: 2, bottom: 4, left: 1, right: 2 }
    expect(blockSize(block)).toBe(6)
    expect(blockColumns(block, columnLayout(3))).toEqual([1, 2])
    expect(blockRows(block, plain)).toEqual([2, 3, 4])
  })

  it('goes by where columns are drawn, so hidden columns are left out and moved ones are taken in', () => {
    // Columns 4, 0 and 2 are on show, in that order; 1 and 3 are hidden.
    const arranged = columnLayout(5, [4, 0, 2], 1)
    const block = selectedBlock({ row: 2, col: 2, anchor: { row: 1, col: 4 } }, plain, arranged)!
    expect(block).toEqual({ top: 1, bottom: 2, left: 0, right: 2 })
    expect(blockColumns(block, arranged)).toEqual([4, 0, 2])
    const rows = Array.from({ length: 3 }, (_, row) => [0, 1, 2, 3, 4].map((col) => `${row}:${col}`))
    expect(blockValues(block, rowLayout(3, 0), arranged, rows, undefined)).toEqual([
      ['1:4', '1:0', '1:2'],
      ['2:4', '2:0', '2:2'],
    ])
    // Whole rows reach across the columns on show, and no further.
    const whole = selectedBlock({ row: 0, col: 0, whole: 'rows' }, plain, arranged)!
    expect(blockColumns(whole, arranged)).toEqual([4, 0, 2])
  })

  it('is the one cell the keyboard is on when the other corner is in a hidden column', () => {
    const arranged = columnLayout(5, [4, 0, 2])
    expect(selectedBlock({ row: 2, col: 0, anchor: { row: 5, col: 3 } }, plain, arranged)).toEqual({
      top: 2,
      bottom: 2,
      left: 1,
      right: 1,
    })
  })

  it('is nothing when the cell the keyboard is on is in a hidden column', () => {
    expect(selectedBlock({ row: 2, col: 3 }, plain, columnLayout(5, [4, 0, 2]))).toBeNull()
  })
})

describe('the value a cell shows', () => {
  const rows = [
    [1, 'a'],
    [2, 'b'],
  ]
  const staged: StagedChanges = {
    cells: { 0: { 1: 'changed' }, 1: { 1: null } },
    deleted: { 1: true },
    added: [{ id: 1, cells: { 0: '9' } }],
  }

  it('is the staged value where there is one, and what is stored otherwise', () => {
    expect(shownValue(rows, staged, 0, 1)).toBe('changed')
    expect(shownValue(rows, staged, 0, 0)).toBe(1)
    expect(shownValue(rows, undefined, 0, 1)).toBe('a')
  })

  it('is what is stored in a row that will be deleted', () => {
    expect(shownValue(rows, staged, 1, 1)).toBe('b')
  })

  it('is what a new row was given, and nothing where it was given nothing', () => {
    expect(shownValue(rows, staged, 2, 0)).toBe('9')
    expect(shownValue(rows, staged, 2, 1)).toBeUndefined()
  })

  it('is read row by row for a block, in the order the rows are drawn', () => {
    // An order made here draws row 1 first, so the block from the second row down is row 0 and the new row.
    const layout = rowLayout(2, 1, [1, 0])
    expect(blockValues({ top: 1, bottom: 2, left: 0, right: 1 }, layout, columnLayout(2), rows, staged)).toEqual([
      [1, 'changed'],
      ['9', undefined],
    ])
  })
})
