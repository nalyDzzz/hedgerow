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

/** Column names are the same in any case in MySQL. */
const sameColumn = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const tableId = (ref: TableRef) => JSON.stringify([ref.database, ref.table])
const sameTable = (a: TableRef, b: TableRef) => a.database === b.database && a.table === b.table

/**
 * Names a table by the name its database lists it under. Table and database
 * names are told apart by case where the server does, such as `stock` and
 * `STOCK` on Linux. Where it does not, the result and the keys may spell a name
 * in different cases, so a name listed in no case of its own is matched in any
 * case, when that finds one table.
 */
function listing(tables: TableRef[]): (ref: TableRef) => string {
  const exact = new Set(tables.map(tableId))
  const loose = new Map<string, string[]>()
  for (const table of tables) {
    const id = tableId(table)
    loose.set(id.toLowerCase(), [...(loose.get(id.toLowerCase()) ?? []), id])
  }
  return (ref) => {
    const id = tableId(ref)
    if (exact.has(id)) return id
    const found = loose.get(id.toLowerCase())
    return found?.length === 1 ? found[0] : id
  }
}

/**
 * The result column that shows a column of a table, or -1. A result that shows
 * a table twice, as a join of it to itself can, has no one column for it.
 */
function columnOf(columns: ResultColumn[], sources: (string | null)[], table: string, column: string): number {
  const found = columns.flatMap((each, index) =>
    each.source && sources[index] === table && sameColumn(each.source.column, column) ? [index] : [],
  )
  return found.length === 1 ? found[0] : -1
}

/**
 * The result columns that hold all of a key's columns, or null. They have to come
 * from one row of the table: a join of a table to itself may show one column of
 * a key from each side, and the two together are no key's values.
 */
function keyColumns(columns: ResultColumn[], sources: (string | null)[], table: string, names: string[]): number[] | null {
  const found = names.map((name) => columnOf(columns, sources, table, name))
  if (found.some((index) => index < 0)) return null
  return new Set(found.map((index) => columns[index].table)).size === 1 ? found : null
}

/**
 * Every way the rows of a result lead to other rows: for each foreign key whose
 * columns all show in the result, to the rows it points at, and for each that
 * points at columns that all show in it, back from those rows. Keys a table
 * holds come first, each way in the order of the keys. `tables` are the tables
 * of the databases read, by the names they are listed under.
 */
export function relatedRows(columns: ResultColumn[], keys: ForeignKeyInfo[], tables: TableRef[]): RelatedRows[] {
  const listed = listing(tables)
  const sources = columns.map((column) => (column.source ? listed(column.source) : null))
  const out: RelatedRows[] = []
  const back: RelatedRows[] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const holder = listed(key.table)
    const id = JSON.stringify([holder, key.name])
    // The same key read with two databases is one key.
    if (seen.has(id)) continue
    seen.add(id)
    const holding = keyColumns(columns, sources, holder, key.columns)
    if (holding) {
      out.push({ key, direction: 'out', columns: holding, target: { ...key.references, columns: key.references.columns } })
    }
    const pointedAt = keyColumns(columns, sources, listed(key.references), key.references.columns)
    if (pointedAt) {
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
