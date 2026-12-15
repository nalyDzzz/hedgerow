/**
 * Which columns of a result the grid shows, in what order, and which of them
 * are pinned at the left while the rest scroll sideways.
 *
 * Only what the grid shows changes. The statement and the rows are untouched,
 * and a cell is still known by its column's place in the result, so what is
 * selected or staged stays with the same column however the columns are moved.
 */
import type { ResultColumn } from '@shared/driver'

/** Where the columns of a result are drawn. */
export interface ColumnLayout {
  /** How many columns are drawn. */
  count: number
  /** The columns drawn, by their place in the result, from the left. The pinned ones come first. */
  shown: number[]
  /** How many of the columns drawn, from the left, are pinned. */
  pinned: number
  /** The place in the result of the column drawn at a position, counted from the left. */
  colAt(position: number): number
  /** Where a column is drawn, or -1 while it is hidden. */
  positionOf(col: number): number
}

/**
 * Where each column is drawn. `shown` lists the columns on show, by their place
 * in the result and in the order they are drawn, when they were arranged; the
 * first `pinned` of them are pinned. Without it, every column is drawn where it
 * stands in the result.
 */
export function columnLayout(total: number, shown?: number[], pinned = 0): ColumnLayout {
  const list = shown ?? Array.from({ length: total }, (_, col) => col)
  const positions = new Int32Array(total).fill(-1)
  list.forEach((col, position) => {
    positions[col] = position
  })
  return {
    count: list.length,
    shown: list,
    pinned: Math.min(pinned, list.length),
    colAt: (position) => list[position],
    positionOf: (col) => positions[col] ?? -1,
  }
}

/**
 * How the columns of a result were arranged. Columns are known by their key, so
 * an arrangement made for a table still fits it after it gains or loses a column.
 */
export interface Arrangement {
  /** Every column, in the order they are drawn. The pinned ones come first. */
  order: string[]
  hidden: string[]
  pinned: string[]
}

/**
 * A key for each column: its table and its name. A name that comes twice from
 * the same table, as `SELECT id, id` gives, is told apart by which time it is.
 */
export function columnKeys(columns: Pick<ResultColumn, 'name' | 'table'>[]): string[] {
  const seen = new Map<string, number>()
  return columns.map((column) => {
    const base = `${column.table ?? ''}\u0000${column.name}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return `${base}\u0000${count}`
  })
}

/**
 * An arrangement made to fit the columns a result has: the columns it does not
 * have are left out, and a column it did not know of goes after the one that
 * comes before it in the result. Pinned columns come first, and at least one
 * column is shown.
 */
export function fitArrangement(keys: string[], arrangement: Arrangement | undefined): Arrangement {
  if (!arrangement) return { order: [...keys], hidden: [], pinned: [] }
  const present = new Set(keys)
  const order = arrangement.order.filter((key) => present.has(key))
  const placed = new Set(order)
  keys.forEach((key, index) => {
    if (placed.has(key)) return
    const after = index > 0 ? order.indexOf(keys[index - 1]) : -1
    order.splice(after + 1, 0, key)
    placed.add(key)
  })
  const pinned = new Set(arrangement.pinned.filter((key) => present.has(key)))
  const hidden = new Set(arrangement.hidden.filter((key) => present.has(key)))
  // A grid with no columns would have nothing to select or to find again.
  if (hidden.size === keys.length) hidden.clear()
  const sorted = [...order.filter((key) => pinned.has(key)), ...order.filter((key) => !pinned.has(key))]
  return {
    order: sorted,
    hidden: sorted.filter((key) => hidden.has(key)),
    pinned: sorted.filter((key) => pinned.has(key)),
  }
}

/** Where the columns are drawn under an arrangement, or where they stand in the result without one. */
export function arrangedLayout(keys: string[], arrangement: Arrangement | undefined): ColumnLayout {
  if (!arrangement) return columnLayout(keys.length)
  const fitted = fitArrangement(keys, arrangement)
  const place = new Map(keys.map((key, col) => [key, col]))
  const hidden = new Set(fitted.hidden)
  const shown = fitted.order.filter((key) => !hidden.has(key))
  const pinned = fitted.pinned.filter((key) => !hidden.has(key)).length
  return columnLayout(
    keys.length,
    shown.map((key) => place.get(key)!),
    pinned,
  )
}

/** A change to how the columns are arranged. Columns are named by their place in the result. */
export type ColumnChange =
  /** Shows or hides columns. One column stays shown: of those that would all be hidden, the first drawn. */
  | { kind: 'show'; columns: number[]; shown: boolean }
  /** Pins columns, after those pinned already, or unpins them, to the start of the rest. */
  | { kind: 'pin'; columns: number[]; pinned: boolean }
  /** Puts a column before or after another, which it joins whether that one is pinned or not. */
  | { kind: 'move'; column: number; beside: number; after: boolean }
  /**
   * Moves a column one place up or down the order. Past the last pinned column
   * it is pinned, and past the first column that is not, it is not.
   */
  | { kind: 'step'; column: number; by: -1 | 1 }
  /** Back to the order of the result, every column shown and none pinned. */
  | { kind: 'reset' }

/** The arrangement after a change. Undefined when it is the result's own: every column shown where it stands. */
export function rearrange(
  keys: string[],
  arrangement: Arrangement | undefined,
  change: ColumnChange,
): Arrangement | undefined {
  if (change.kind === 'reset') return undefined
  const { order, hidden: hiddenKeys, pinned: pinnedKeys } = fitArrangement(keys, arrangement)
  const hidden = new Set(hiddenKeys)
  const pinned = new Set(pinnedKeys)
  const named = (columns: number[]) => columns.map((col) => keys[col]).filter((key) => key !== undefined)
  let next = order

  switch (change.kind) {
    case 'show': {
      const changing = new Set(named(change.columns))
      if (change.shown) changing.forEach((key) => hidden.delete(key))
      else {
        // Hiding every column leaves the first of them, so that hiding all and showing a few is a way to start.
        if (order.every((key) => hidden.has(key) || changing.has(key))) {
          changing.delete(order.find((key) => !hidden.has(key))!)
        }
        changing.forEach((key) => hidden.add(key))
      }
      break
    }
    case 'pin': {
      // A column that is already where it is asked to be stays where it is.
      const changing = new Set(named(change.columns).filter((key) => pinned.has(key) !== change.pinned))
      if (changing.size === 0) return arrangement
      if (change.pinned) changing.forEach((key) => pinned.add(key))
      else changing.forEach((key) => pinned.delete(key))
      // Pinned columns are taken from where they stood to the end of those pinned, in the order they stood in.
      const stays = (key: string) => !changing.has(key)
      const before = order.filter((key) => stays(key) && pinnedKeys.includes(key))
      const moving = order.filter((key) => !stays(key))
      const after = order.filter((key) => stays(key) && !pinnedKeys.includes(key))
      next = [...before, ...moving, ...after]
      break
    }
    case 'move': {
      const key = keys[change.column]
      const target = keys[change.beside]
      if (key === undefined || target === undefined || key === target) return arrangement
      if (pinned.has(target)) pinned.add(key)
      else pinned.delete(key)
      next = order.filter((each) => each !== key)
      next.splice(next.indexOf(target) + (change.after ? 1 : 0), 0, key)
      break
    }
    case 'step': {
      const key = keys[change.column]
      const at = order.indexOf(key)
      if (at < 0) return arrangement
      const count = pinned.size
      if (change.by < 0 && at === count && count > 0) pinned.add(key)
      else if (change.by > 0 && at === count - 1) pinned.delete(key)
      else {
        const other = at + change.by
        if (other < 0 || other >= order.length) return arrangement
        next = [...order]
        next[at] = order[other]
        next[other] = key
      }
      break
    }
  }

  const result = fitArrangement(keys, { order: next, hidden: [...hidden], pinned: [...pinned] })
  const plain =
    result.hidden.length === 0 && result.pinned.length === 0 && result.order.every((key, index) => key === keys[index])
  return plain ? undefined : result
}
