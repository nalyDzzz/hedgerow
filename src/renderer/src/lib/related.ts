import type { CellValue, ForeignKeyInfo, ResultColumn, TableRef } from '@shared/driver'

/**
 * How a result's rows lead to rows of other tables along the foreign keys:
 * from a row to the row its key points at, and from a row to the rows of
 * another table that point at it.
 */

/** One way from a row of a result to the rows of a table. */
export interface RelatedRows {
  key: ForeignKeyInfo
  /** `out` follows the key from the rows that hold it. `in` comes back from the rows it points at. */
  direction: 'out' | 'in'
  /** The result's columns that hold the values to look for, in the order of the key. */
  columns: number[]
  /** The table whose rows are looked for, and its columns in the order of `columns`. */
  target: TableRef & { columns: string[] }
}

/** True when two names are the same table or database. MySQL may keep them in lower case, whatever was typed. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const sameTable = (a: TableRef, b: TableRef) => same(a.database, b.database) && same(a.table, b.table)

/**
 * The result column that shows a column of a table, or -1. A result that shows
 * a table twice, as a join of it to itself can, has no one column for it.
 */
function columnOf(columns: ResultColumn[], table: TableRef, column: string): number {
  const found = columns.flatMap((each, index) =>
    each.source && sameTable(each.source, table) && same(each.source.column, column) ? [index] : [],
  )
  return found.length === 1 ? found[0] : -1
}

/**
 * Every way the rows of a result lead to other rows: for each foreign key whose
 * columns all show in the result, to the rows it points at, and for each that
 * points at columns that all show in it, back from those rows. Keys a table
 * holds come first, each way in the order of the keys.
 */
export function relatedRows(columns: ResultColumn[], keys: ForeignKeyInfo[]): RelatedRows[] {
  const out: RelatedRows[] = []
  const back: RelatedRows[] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const id = JSON.stringify([key.table.database.toLowerCase(), key.table.table.toLowerCase(), key.name])
    // The same key read with two databases is one key.
    if (seen.has(id)) continue
    seen.add(id)
    const holding = key.columns.map((column) => columnOf(columns, key.table, column))
    if (holding.every((index) => index >= 0)) {
      out.push({ key, direction: 'out', columns: holding, target: { ...key.references, columns: key.references.columns } })
    }
    const pointedAt = key.references.columns.map((column) => columnOf(columns, key.references, column))
    if (pointedAt.every((index) => index >= 0)) {
      back.push({ key, direction: 'in', columns: pointedAt, target: { ...key.table, columns: key.columns } })
    }
  }
  return [...out, ...back]
}

/**
 * What to look for in the target's columns to find the rows related to a row,
 * as the row shows its values. Null when a value is NULL, so the row points at
 * nothing or nothing points at it, or when a value is not there to look for:
 * a cell of a new row that has none yet, or a binary value only partly loaded.
 */
export function relatedValues(related: RelatedRows, value: (column: number) => CellValue | undefined): CellValue[] | null {
  const values: CellValue[] = []
  for (const column of related.columns) {
    const held = value(column)
    if (held === undefined || held === null) return null
    if (typeof held === 'object' && held.preview.length !== held.bytes * 2) return null
    values.push(held)
  }
  return values
}

/**
 * The column of the target to filter on, written as a result column so that the
 * driver quotes the value for it as it would for the column the value came from:
 * a key and the key it points at hold the same kind of value.
 */
export function targetColumn(related: RelatedRows, columns: ResultColumn[], index: number): ResultColumn {
  const from = columns[related.columns[index]]
  const column = related.target.columns[index]
  return {
    ...from,
    name: column,
    table: related.target.table,
    source: { database: related.target.database, table: related.target.table, column },
  }
}

/** The key's columns, when the label needs them to tell two ways to one table apart. */
function columnsNote(related: RelatedRows): string {
  const columns = related.direction === 'out' ? related.key.columns : related.target.columns
  return columns.join(', ')
}

/**
 * What a menu calls each way: `Go to customers row` for a key followed from the
 * rows that hold it, and `orders (customer_id)` for the rows that point back,
 * by the columns that point. A key followed out says by which columns only
 * when another key reaches the same table.
 */
export function relatedLabels(all: RelatedRows[]): string[] {
  return all.map((related) => {
    if (related.direction === 'in') return `${related.target.table} (${columnsNote(related)})`
    const twin = all.some(
      (other) => other !== related && other.direction === 'out' && sameTable(other.target, related.target),
    )
    return `Go to ${related.target.table} row${twin ? ` (${columnsNote(related)})` : ''}`
  })
}

/** The databases a result shows columns of, whose foreign keys have to be read for the result to lead anywhere. */
export function sourceDatabases(columns: ResultColumn[]): string[] {
  return [...new Set(columns.flatMap((column) => (column.source ? [column.source.database] : [])))]
}
