/**
 * Narrows the schema tree to the tables, stored programs and databases whose
 * names hold some text. Only what the tree has read is searched: the databases
 * of a connection that is open, and what each database it has read holds.
 */
import type { ProgramKind } from '@shared/driver'
import { plural } from './format'
import { PROGRAM_GROUPS, treeProgramOrder } from './programs'

/** Databases the server keeps for itself. They come last in the tree, and are only searched once read. */
export const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

/**
 * The keys the tree knows its rows by, for opening and selecting them. Names may
 * hold any character, colons included, so the parts are kept apart by JSON and
 * not by a separator a name could contain.
 */
export const nodeKey = {
  connection: (connectionId: string) => JSON.stringify(['c', connectionId]),
  database: (connectionId: string, database: string) => JSON.stringify(['d', connectionId, database]),
  table: (connectionId: string, database: string, table: string) => JSON.stringify(['t', connectionId, database, table]),
  /** The group that holds a database's procedures, or its functions, triggers or events. */
  group: (connectionId: string, database: string, kind: ProgramKind) => JSON.stringify(['g', connectionId, database, kind]),
  program: (connectionId: string, database: string, kind: ProgramKind, name: string) =>
    JSON.stringify(['p', connectionId, database, kind, name]),
}

/** A connection's databases in the order the tree shows them: the server's own last, the rest by name. */
export function treeOrder(databases: string[]): string[] {
  return [...databases].sort(
    (a, b) => Number(SYSTEM_DATABASES.has(a)) - Number(SYSTEM_DATABASES.has(b)) || a.localeCompare(b),
  )
}

/** What the tree knows of one connection, as far as a search needs it. */
export interface SearchedConnection {
  id: string
  /** Absent for a connection that is not open, which has nothing to search. */
  live?: {
    status: 'connecting' | 'connected' | 'failed'
    databases: string[]
    schemas: Record<
      string,
      {
        status: 'loading' | 'ready' | 'failed'
        tables: { name: string }[]
        programs: { kind: ProgramKind; name: string }[]
      }
    >
  }
}

/** A procedure, function, trigger or event, by its kind and name. */
export interface FoundProgram {
  kind: ProgramKind
  name: string
}

export interface FoundDatabase {
  /** True when the database's own name holds the text. */
  named: boolean
  /** The names of its tables and views that hold the text, in the tree's order. */
  tables: string[]
  /** Its procedures, functions, triggers and events whose names hold the text, in the tree's order. */
  programs: FoundProgram[]
}

export interface FoundConnection {
  /** The databases to show, in the tree's order, with what was found in each. */
  databases: Map<string, FoundDatabase>
  /** Databases of the connection whose tables have not been read, and so were not searched. The server's own are left out. */
  unread: string[]
  /** Of those, the ones being read now. */
  reading: string[]
}

/** Something found, by where it is: a table or view, or a stored program. */
export interface FoundItem {
  connectionId: string
  database: string
  kind: 'table' | ProgramKind
  name: string
}

export interface TreeSearch {
  /** The connections that hold something found, by id. */
  connections: Map<string, FoundConnection>
  /** Every table and program found, in the order the tree shows them. The arrow keys go through these. */
  items: FoundItem[]
}

/** The key of the row in the tree that shows something found. */
export function foundKey(item: FoundItem): string {
  return item.kind === 'table'
    ? nodeKey.table(item.connectionId, item.database, item.name)
    : nodeKey.program(item.connectionId, item.database, item.kind, item.name)
}

/** Where `text` stands in `name`, case ignored, or -1 when it does not. */
export function matchAt(name: string, text: string): number {
  return text ? name.toLowerCase().indexOf(text.toLowerCase()) : -1
}

export function searchTree(connections: SearchedConnection[], text: string): TreeSearch {
  const wanted = text.trim()
  const found: TreeSearch = { connections: new Map(), items: [] }
  if (!wanted) return found

  for (const connection of connections) {
    const live = connection.live
    if (live?.status !== 'connected') continue
    const databases = new Map<string, FoundDatabase>()
    const unread: string[] = []
    const reading: string[] = []
    for (const database of treeOrder(live.databases)) {
      const schema = live.schemas[database]
      const named = matchAt(database, wanted) >= 0
      if (schema?.status !== 'ready' && !SYSTEM_DATABASES.has(database)) {
        unread.push(database)
        if (schema?.status === 'loading') reading.push(database)
      }
      // A database being read again still has what it had, and that is searched meanwhile.
      const tables = (schema?.tables ?? []).map((table) => table.name).filter((name) => matchAt(name, wanted) >= 0)
      const programs = treeProgramOrder(schema?.programs ?? [])
        .filter((program) => matchAt(program.name, wanted) >= 0)
        .map(({ kind, name }) => ({ kind, name }))
      if (!named && tables.length === 0 && programs.length === 0) continue
      databases.set(database, { named, tables, programs })
      for (const name of tables) found.items.push({ connectionId: connection.id, database, kind: 'table', name })
      for (const { kind, name } of programs) found.items.push({ connectionId: connection.id, database, kind, name })
    }
    if (databases.size > 0 || unread.length > 0) found.connections.set(connection.id, { databases, unread, reading })
  }
  return found
}

/** How many of each kind of thing a search found, in words: `3 tables and 1 procedure`. */
export function foundCount(items: FoundItem[]): string {
  const kinds: { kind: FoundItem['kind']; noun: string }[] = [
    { kind: 'table', noun: 'table' },
    ...PROGRAM_GROUPS.map(({ kind }) => ({ kind, noun: kind })),
  ]
  const parts = kinds
    .map(({ kind, noun }) => ({ noun, count: items.filter((item) => item.kind === kind).length }))
    .filter(({ count }) => count > 0)
    .map(({ noun, count }) => plural(count, noun))
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts.join('')
}
