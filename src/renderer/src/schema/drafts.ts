/**
 * A table while it is being edited in the table window.
 *
 * The driver describes a table by names: an index lists the names of its
 * columns. While a table is edited a name is the one thing that cannot be
 * relied on, since it may be half typed or about to change. So here every
 * column has a number that stays with it, indexes and foreign keys point at
 * columns by that number, and names are put back in when the driver is asked
 * what the edit comes to.
 *
 * Something the table already has is not removed from the draft when it is
 * dropped. It is marked, stays on screen struck through, and can be kept after
 * all: dropping a column is the one edit here that cannot be taken back once
 * it has run.
 */
import type {
  ColumnDefinition,
  DesignHints,
  ForeignKeyDefinition,
  IndexDefinition,
  IndexKind,
  IndexPart,
  ReferenceAction,
  TableDefinition,
} from '@shared/driver'

export interface ColumnDraft {
  /** Stays with the column however it is renamed or moved. */
  id: number
  name: string
  /** The name the column has in the database. Absent for one that is being added. */
  was?: string
  type: string
  nullable: boolean
  /** As it would follow DEFAULT. Empty for none. */
  default: string
  autoIncrement: boolean
  comment: string
  extra: string
  /** Marked to be dropped. Only a column the table already has can be. */
  dropped: boolean
}

/** One part of an index: a column, by its number, or an expression, which is kept as it was written. */
export type PartDraft =
  | { column: number; length?: number; descending?: boolean }
  | { expression: string; descending?: boolean }

export interface IndexDraft {
  id: number
  name: string
  was?: string
  kind: IndexKind
  parts: PartDraft[]
  extra: string
  dropped: boolean
}

export interface ForeignKeyDraft {
  id: number
  name: string
  was?: string
  /** This table's columns, by number. */
  columns: number[]
  /** The table pointed at, and its columns by name: it is not the one being edited. */
  database: string
  table: string
  referenced: string[]
  onDelete: ReferenceAction
  onUpdate: ReferenceAction
  dropped: boolean
}

export interface TableDraft {
  name: string
  comment: string
  columns: ColumnDraft[]
  indexes: IndexDraft[]
  foreignKeys: ForeignKeyDraft[]
}

let counter = 0

/** A number no other part of any draft has. */
export function nextId(): number {
  return ++counter
}

export function newColumn(type: string): ColumnDraft {
  return {
    id: nextId(),
    name: '',
    type,
    nullable: true,
    default: '',
    autoIncrement: false,
    comment: '',
    extra: '',
    dropped: false,
  }
}

/** A table as the driver described it, ready to be edited. */
export function draftOf(definition: TableDefinition): TableDraft {
  const columns = definition.columns.map(
    (column): ColumnDraft => ({ ...column, id: nextId(), default: column.default ?? '', dropped: false }),
  )
  const numbered = new Map(columns.map((column) => [column.name.toLowerCase(), column.id]))
  const numberOf = (name: string) => numbered.get(name.toLowerCase())
  return {
    name: definition.name,
    comment: definition.comment,
    columns,
    indexes: definition.indexes.map(
      (index): IndexDraft => ({
        ...index,
        id: nextId(),
        dropped: false,
        parts: index.parts.flatMap((part): PartDraft[] => {
          if ('expression' in part) return [part]
          const column = numberOf(part.column)
          // An index never names a column its table does not have. If it did, the part could not be shown.
          return column === undefined ? [] : [{ ...part, column }]
        }),
      }),
    ),
    foreignKeys: definition.foreignKeys.map(
      (key): ForeignKeyDraft => ({
        id: nextId(),
        name: key.name,
        was: key.was,
        columns: key.columns.flatMap((name) => numberOf(name) ?? []),
        database: key.references.database,
        table: key.references.table,
        referenced: key.references.columns,
        onDelete: key.onDelete,
        onUpdate: key.onUpdate,
        dropped: false,
      }),
    ),
  }
}

/** Where a new table starts: one numbered column, which is its primary key. Most tables want one. */
export function newTableDraft(hints: DesignHints): TableDraft {
  const id: ColumnDraft = { ...newColumn(hints.keyType), name: 'id', nullable: false, autoIncrement: true }
  return {
    name: '',
    comment: '',
    columns: [id],
    indexes: [{ id: nextId(), name: '', kind: 'primary', parts: [{ column: id.id }], extra: '', dropped: false }],
    foreignKeys: [],
  }
}

/**
 * The table the draft comes to, as the driver wants it. What is marked to be
 * dropped is left out, and so is what a dropped column takes with it: an index
 * or a foreign key that the table already has, and that is left with no column.
 * One left with some of its columns stays, for the driver or the person to settle.
 */
export function definitionOf(draft: TableDraft): TableDefinition {
  const kept = new Map(draft.columns.filter((column) => !column.dropped).map((column) => [column.id, column.name.trim()]))
  const droppedIds = new Set(draft.columns.filter((column) => column.dropped).map((column) => column.id))

  const columns = draft.columns
    .filter((column) => !column.dropped)
    .map((column): ColumnDefinition => {
      const { id: _id, dropped: _dropped, default: value, ...rest } = column
      return { ...rest, name: column.name.trim(), default: value.trim() === '' ? null : value.trim() }
    })

  const indexes = draft.indexes.flatMap((index): IndexDefinition[] => {
    if (index.dropped) return []
    const lost = index.parts.some((part) => 'column' in part && droppedIds.has(part.column))
    const parts = index.parts.flatMap((part): IndexPart[] => {
      if ('expression' in part) return [part]
      const name = kept.get(part.column)
      return name === undefined ? [] : [{ ...part, column: name }]
    })
    if (parts.length === 0 && lost && index.was !== undefined) return []
    const { id: _id, dropped: _dropped, ...rest } = index
    return [{ ...rest, name: index.name.trim(), parts }]
  })

  const foreignKeys = draft.foreignKeys.flatMap((key): ForeignKeyDefinition[] => {
    if (key.dropped) return []
    const lost = key.columns.some((column) => droppedIds.has(column))
    const names = key.columns.flatMap((column) => kept.get(column) ?? [])
    if (names.length === 0 && lost && key.was !== undefined) return []
    return [
      {
        name: key.name.trim(),
        ...(key.was === undefined ? {} : { was: key.was }),
        columns: names,
        references: { database: key.database, table: key.table, columns: key.referenced },
        onDelete: key.onDelete,
        onUpdate: key.onUpdate,
      },
    ]
  })

  return { name: draft.name.trim(), comment: draft.comment, columns, indexes, foreignKeys }
}

/** The primary key of a draft, if it has one that is not marked to be dropped. */
export function primaryKey(draft: TableDraft): IndexDraft | undefined {
  return draft.indexes.find((index) => index.kind === 'primary' && !index.dropped)
}

export function inPrimaryKey(draft: TableDraft, column: number): boolean {
  return Boolean(primaryKey(draft)?.parts.some((part) => 'column' in part && part.column === column))
}

/**
 * Puts a column into the primary key, or takes it out. A key that is left
 * with no column goes: a new one is removed, and one the table has is marked
 * to be dropped, to be picked up again if a column is put back in.
 */
export function togglePrimaryKey(draft: TableDraft, column: number): TableDraft {
  const key = primaryKey(draft)
  if (!key) {
    const dropped = draft.indexes.find((index) => index.kind === 'primary')
    if (dropped) {
      return {
        ...draft,
        indexes: draft.indexes.map((index) => (index === dropped ? { ...index, dropped: false, parts: [{ column }] } : index)),
      }
    }
    const added: IndexDraft = { id: nextId(), name: '', kind: 'primary', parts: [{ column }], extra: '', dropped: false }
    return { ...draft, indexes: [added, ...draft.indexes] }
  }
  const has = key.parts.some((part) => 'column' in part && part.column === column)
  const parts = has ? key.parts.filter((part) => !('column' in part) || part.column !== column) : [...key.parts, { column }]
  if (parts.length === 0) {
    return {
      ...draft,
      indexes:
        key.was === undefined
          ? draft.indexes.filter((index) => index !== key)
          : draft.indexes.map((index) => (index === key ? { ...index, dropped: true } : index)),
    }
  }
  return { ...draft, indexes: draft.indexes.map((index) => (index === key ? { ...index, parts } : index)) }
}

/**
 * Takes a column out of the table. One the table already has is marked and
 * stays where it is, to be seen and to be kept after all. A new one just goes,
 * and with it every mention of it.
 */
export function removeColumn(draft: TableDraft, id: number): TableDraft {
  const column = draft.columns.find((each) => each.id === id)
  if (!column) return draft
  if (column.was !== undefined) {
    return { ...draft, columns: draft.columns.map((each) => (each === column ? { ...each, dropped: !each.dropped } : each)) }
  }
  return {
    ...draft,
    columns: draft.columns.filter((each) => each !== column),
    indexes: draft.indexes
      .map((index) => ({ ...index, parts: index.parts.filter((part) => !('column' in part) || part.column !== id) }))
      // A new index made only of the column that is gone has nothing left to say.
      .filter((index, at) => index.parts.length > 0 || draft.indexes[at].parts.length === 0 || index.was !== undefined),
    foreignKeys: draft.foreignKeys.map((key) => {
      const at = key.columns.indexOf(id)
      if (at < 0) return key
      // Its match on the other side goes with it.
      return { ...key, columns: key.columns.filter((each) => each !== id), referenced: key.referenced.filter((_, index) => index !== at) }
    }),
  }
}

/** Moves a column one place up or down, past the column next to it. */
export function moveColumn(draft: TableDraft, id: number, by: -1 | 1): TableDraft {
  const from = draft.columns.findIndex((column) => column.id === id)
  const to = from + by
  if (from < 0 || to < 0 || to >= draft.columns.length) return draft
  const columns = [...draft.columns]
  ;[columns[from], columns[to]] = [columns[to], columns[from]]
  return { ...draft, columns }
}

/** How a part of an index reads on a chip. */
export function partLabel(part: PartDraft, columns: ColumnDraft[]): string {
  const direction = part.descending ? ' ↓' : ''
  if ('expression' in part) return `(${part.expression})${direction}`
  const name = columns.find((column) => column.id === part.column)?.name.trim() || 'unnamed'
  return `${name}${part.length ? `(${part.length})` : ''}${direction}`
}
