/**
 * Which cells of a result are selected.
 *
 * A selection is kept as two cells: the one it was started from, and the one
 * the keyboard is on. Each is known by its row's number in the result and its
 * column's place in it, which stay the same while a search hides rows or an
 * order moves them, and while columns are hidden or moved. What lies between
 * the two is worked out from where the rows and columns are drawn at the
 * moment, so it is always the block the person sees.
 */
import type { CellValue } from '@shared/driver'
import type { CellRef, StagedChanges } from '../store'
import type { ColumnLayout } from './columns'

export interface CellSelection extends CellRef {
  /** The cell the selection was started from, when it spans more than one cell. */
  anchor?: CellRef
  /**
   * Set when whole rows were selected from their numbers, whole columns from
   * their headers, or everything. The selection then reaches across every
   * column, or down every row, that is on show, whatever its corners say.
   */
  whole?: 'rows' | 'columns' | 'all'
}

/** Where the rows of a result are drawn. */
export interface RowLayout {
  /** How many rows are drawn, new rows included. */
  count: number
  /** The number of the row drawn at a position, counted from the top. */
  rowAt(position: number): number
  /** Where a row is drawn, or -1 while a search hides it. */
  positionOf(row: number): number
}

/**
 * Where each row is drawn. `visible` lists the rows of the result on show, by
 * number and in the order they are drawn, when a search has narrowed them or an
 * order has moved them. New rows always come after them, numbered on from the
 * last row of the result.
 */
export function rowLayout(stored: number, added: number, visible?: number[]): RowLayout {
  const showing = visible ? visible.length : stored
  let positions: Int32Array | null = null
  if (visible) {
    positions = new Int32Array(stored).fill(-1)
    visible.forEach((row, position) => {
      positions![row] = position
    })
  }
  return {
    count: showing + added,
    rowAt: (position) => (position >= showing ? stored + (position - showing) : visible ? visible[position] : position),
    positionOf: (row) => {
      if (row >= stored) return showing + (row - stored)
      return positions ? (positions[row] ?? -1) : row
    },
  }
}

/** A block of cells by where they are drawn: rows counted from the top, columns from the left. Both ends are in it. */
export interface Block {
  top: number
  bottom: number
  left: number
  right: number
}

/**
 * The block a selection covers in the rows and columns as they are drawn now.
 * Null when there is nothing selected, or the cell the keyboard is on is
 * hidden. A corner a search or a hidden column has taken out of view, or a new
 * row that was taken away, leaves the one cell the keyboard is on.
 */
export function selectedBlock(
  selection: CellSelection | null,
  rows: RowLayout,
  columns: ColumnLayout,
): Block | null {
  if (!selection || rows.count === 0 || columns.count === 0) return null
  const focus = rows.positionOf(selection.row)
  const focusCol = columns.positionOf(selection.col)
  if (focus < 0 || focus >= rows.count || focusCol < 0) return null
  const lastColumn = columns.count - 1

  const anchor = selection.anchor
  const from = anchor ? rows.positionOf(anchor.row) : -1
  const fromCol = anchor ? columns.positionOf(anchor.col) : -1
  const start =
    anchor && from >= 0 && from < rows.count && fromCol >= 0
      ? { position: from, col: fromCol }
      : { position: focus, col: focusCol }

  const block: Block = {
    top: Math.min(start.position, focus),
    bottom: Math.max(start.position, focus),
    left: Math.min(start.col, focusCol),
    right: Math.max(start.col, focusCol),
  }
  if (selection.whole === 'rows' || selection.whole === 'all') {
    block.left = 0
    block.right = lastColumn
  }
  if (selection.whole === 'columns' || selection.whole === 'all') {
    block.top = 0
    block.bottom = rows.count - 1
  }
  return block
}

/** How many cells a block holds. */
export function blockSize(block: Block): number {
  return (block.bottom - block.top + 1) * (block.right - block.left + 1)
}

/** The rows of a block by their number in the result, top to bottom as they are drawn. */
export function blockRows(block: Block, rows: RowLayout): number[] {
  const numbers: number[] = []
  for (let position = block.top; position <= block.bottom; position++) numbers.push(rows.rowAt(position))
  return numbers
}

/** The columns of a block by their place in the result, left to right as they are drawn. */
export function blockColumns(block: Block, columns: ColumnLayout): number[] {
  const places: number[] = []
  for (let position = block.left; position <= block.right; position++) places.push(columns.colAt(position))
  return places
}

/**
 * The value a cell shows: the one staged for it, if it has one, otherwise what
 * is stored. A row marked to be deleted shows what is stored. Undefined for a
 * cell of a new row that has not been given a value, which the table decides.
 */
export function shownValue(
  rows: CellValue[][],
  staged: StagedChanges | undefined,
  row: number,
  col: number,
): CellValue | undefined {
  if (row >= rows.length) return staged?.added[row - rows.length]?.cells[col]
  const change = staged?.cells[row]?.[col]
  return change !== undefined && !staged?.deleted[row] ? change : rows[row][col]
}

/**
 * The values the cells of a block show, row by row as they are drawn, each row
 * left to right. A cell of a new row that has not been given a value is undefined.
 */
export function blockValues(
  block: Block,
  layout: RowLayout,
  columnsDrawn: ColumnLayout,
  rows: CellValue[][],
  staged: StagedChanges | undefined,
): (CellValue | undefined)[][] {
  const columns = blockColumns(block, columnsDrawn)
  return blockRows(block, layout).map((row) => columns.map((col) => shownValue(rows, staged, row, col)))
}
