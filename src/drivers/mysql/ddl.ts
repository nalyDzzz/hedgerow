/**
 * Reading a table's definition, and writing the statements that change one.
 *
 * The definition is read from `SHOW CREATE TABLE`, because that is the one
 * place where MySQL says everything about a column in words it will take back
 * unchanged. That matters: to change anything about a column, MySQL has to be
 * given the whole of it again, and whatever is left out is lost. So what the
 * app lets a person edit is picked out (name, type, NULL, default, comment),
 * and the rest of each declaration is kept as the server wrote it and written
 * back that way.
 *
 * A definition that holds something this does not understand is refused as a
 * whole. A table is never changed on the strength of a guess.
 *
 * MySQL cannot undo a statement that changes a table, but one ALTER TABLE
 * either happens or does not. So every change to a table goes into a single
 * statement wherever MySQL allows it.
 */
import type {
  ColumnDefinition,
  ForeignKeyDefinition,
  IndexDefinition,
  IndexPart,
  ReferenceAction,
  SchemaChange,
  SchemaPlan,
  TableDefinition,
  TableDesign,
  TableRef,
} from '@shared/driver'
import { DriverError } from '../error'
import { dropProgramPlan } from './programs'
import { quoteIdentifier, quoteString, quoteTable, type SqlMode } from './sql'

/** What a statement has to be written for: how the session reads a string, and what the server can do. */
export interface DdlContext {
  mode: SqlMode
  /** False for a server too old for `RENAME COLUMN`, which is then told the whole column again. */
  renamesColumns: boolean
}

/**
 * True for a server that has `RENAME COLUMN`: MySQL from 8.0, and MariaDB from
 * 10.5.2. A server that says nothing readable about its version is taken for an old one.
 */
export function renamesColumns(serverVersion: string): boolean {
  const maria = /mariadb/i.test(serverVersion)
  // MariaDB can put a made-up MySQL version in front of its own, as in "5.5.5-10.11.6-MariaDB".
  const numbers = [...serverVersion.matchAll(/(\d+)\.(\d+)\.(\d+)/g)].at(maria ? -1 : 0)
  if (!numbers) return false
  const [major, minor, patch] = numbers.slice(1).map(Number)
  if (!maria) return major >= 8
  return major > 10 || (major === 10 && (minor > 5 || (minor === 5 && patch >= 2)))
}

/** One piece of SQL, with where it stands in the text it was read from. */
interface Piece {
  /**
   * A quoted name, a string, a bare word, a single other character, everything
   * inside a pair of brackets, or a comment the server runs (`/*! ... *\/`).
   */
  kind: 'name' | 'string' | 'word' | 'symbol' | 'group' | 'hint'
  start: number
  end: number
  /** A name without its quotes, a string as the text it holds, a word or symbol as written. */
  text: string
  /** What a group's brackets hold. */
  inner?: Piece[]
  /** What stands right before a string's quote and belongs to it, as in b'1' and _utf8mb4'text'. */
  prefix?: string
}

const WORD = /[\w$@\u0080-￿]+/y

const ESCAPES: Record<string, string> = { 0: '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' }

class Unreadable extends Error {}

/** Reads what is quoted from `at`, where the opening quote stands. */
function readQuoted(source: string, at: number, backslash: boolean): { text: string; end: number } {
  const quote = source[at]
  let text = ''
  for (let index = at + 1; index < source.length; index++) {
    const char = source[index]
    if (char === '\\' && backslash && quote === "'") {
      const next = source[index + 1] ?? ''
      // A backslash before these two stays: it matters to LIKE, and to nothing else.
      text += next === '%' || next === '_' ? `\\${next}` : (ESCAPES[next] ?? next)
      index += 1
    } else if (char === quote) {
      // Written twice, the quote is part of what it quotes.
      if (source[index + 1] !== quote) return { text, end: index + 1 }
      text += quote
      index += 1
    } else {
      text += char
    }
  }
  throw new Unreadable('A quote is not closed.')
}

/**
 * Takes SQL apart into pieces, keeping what brackets hold together. `backslash`
 * says whether a backslash in a string starts an escape. `nested` is set while
 * reading inside a bracket, up to the one that closes it.
 */
function scan(source: string, backslash: boolean, from = 0, nested = false): { pieces: Piece[]; end: number } {
  const pieces: Piece[] = []
  let at = from
  while (at < source.length) {
    const char = source[at]
    if (/\s/.test(char)) {
      at += 1
    } else if (char === ')') {
      if (!nested) throw new Unreadable('A bracket closes that was never opened.')
      return { pieces, end: at + 1 }
    } else if (char === '(') {
      const inside = scan(source, backslash, at + 1, true)
      pieces.push({ kind: 'group', start: at, end: inside.end, text: '', inner: inside.pieces })
      at = inside.end
    } else if (source.startsWith('/*', at)) {
      const end = source.indexOf('*/', at + 2)
      if (end < 0) throw new Unreadable('A comment is not closed.')
      // The server runs what a comment that starts with "!" holds, so it is part of the definition.
      if (source[at + 2] === '!') pieces.push({ kind: 'hint', start: at, end: end + 2, text: '' })
      at = end + 2
    } else if (char === '`' || char === '"') {
      const { text, end } = readQuoted(source, at, backslash)
      pieces.push({ kind: 'name', start: at, end, text })
      at = end
    } else if (char === "'") {
      const { text, end } = readQuoted(source, at, backslash)
      pieces.push({ kind: 'string', start: at, end, text })
      at = end
    } else {
      WORD.lastIndex = at
      const word = WORD.exec(source)?.[0]
      if (!word) {
        pieces.push({ kind: 'symbol', start: at, end: at + 1, text: char })
        at += 1
      } else if (source[at + word.length] === "'") {
        const { text, end } = readQuoted(source, at + word.length, backslash)
        pieces.push({ kind: 'string', start: at, end, text, prefix: word })
        at = end
      } else {
        pieces.push({ kind: 'word', start: at, end: at + word.length, text: word })
        at += word.length
      }
    }
  }
  if (nested) throw new Unreadable('A bracket is not closed.')
  return { pieces, end: at }
}

function isWord(piece: Piece | undefined, ...words: string[]): boolean {
  return piece?.kind === 'word' && words.includes(piece.text.toUpperCase())
}

function isSymbol(piece: Piece | undefined, symbol: string): boolean {
  return piece?.kind === 'symbol' && piece.text === symbol
}

/** The pieces between commas, as far as the commas are not inside brackets. */
function splitAtCommas(pieces: Piece[]): Piece[][] {
  const items: Piece[][] = [[]]
  for (const piece of pieces) {
    if (isSymbol(piece, ',')) items.push([])
    else items.at(-1)!.push(piece)
  }
  return items.filter((item) => item.length > 0)
}

/** The text a run of pieces was read from, exactly as it stood. */
function written(source: string, pieces: Piece[]): string {
  return pieces.length === 0 ? '' : source.slice(pieces[0].start, pieces.at(-1)!.end)
}

/**
 * `SHOW CREATE TABLE` writes a backslash in a string as two, whatever the
 * session's mode. A session under NO_BACKSLASH_ESCAPES would read that back as
 * two backslashes. So for such a session every string in what the server wrote
 * is written again the way the session reads one.
 */
function forSession(text: string, mode: SqlMode): string {
  if (mode.backslashEscapes || !text.includes("'")) return text
  const strings: Piece[] = []
  const collect = (pieces: Piece[]) => {
    for (const piece of pieces) {
      if (piece.kind === 'string') strings.push(piece)
      else if (piece.inner) collect(piece.inner)
    }
  }
  collect(scan(text, true).pieces)
  let out = ''
  let from = 0
  for (const piece of strings) {
    out += text.slice(from, piece.start) + (piece.prefix ?? '') + quoteString(piece.text, mode)
    from = piece.end
  }
  return out + text.slice(from)
}

/** The parts of a column's declaration that the app does not take apart, sorted by where they have to stand. */
interface Extras {
  /** CHARACTER SET and COLLATE. Part of the type, and only a type that holds text has them. */
  charset: string[]
  /** GENERATED ALWAYS AS (...). Has to follow the type directly. */
  generated: string[]
  /** Everything else, in the order it was written. */
  rest: string[]
}

/**
 * Sorts what a column's declaration says beyond the parts the app edits. This
 * reads the server's own writing when a table is described, and what a person
 * typed when a change is planned.
 */
function sortExtras(source: string, pieces: Piece[]): Extras {
  const extras: Extras = { charset: [], generated: [], rest: [] }
  let loose: Piece[] = []
  const flush = () => {
    if (loose.length > 0) extras.rest.push(written(source, loose))
    loose = []
  }
  for (let at = 0; at < pieces.length; ) {
    const piece = pieces[at]
    let taken = 0
    if (isWord(piece, 'CHARACTER') && isWord(pieces[at + 1], 'SET') && pieces[at + 2]) taken = 3
    else if (isWord(piece, 'CHARSET', 'COLLATE') && pieces[at + 1]) taken = 2
    if (taken > 0) {
      flush()
      extras.charset.push(written(source, pieces.slice(at, at + taken)))
      at += taken
      continue
    }
    let as = at
    if (isWord(piece, 'GENERATED') && isWord(pieces[at + 1], 'ALWAYS')) as = at + 2
    if (isWord(pieces[as], 'AS') && pieces[as + 1]?.kind === 'group') {
      const end = isWord(pieces[as + 2], 'VIRTUAL', 'STORED', 'PERSISTENT') ? as + 3 : as + 2
      flush()
      extras.generated.push(written(source, pieces.slice(at, end)))
      at = end
      continue
    }
    loose.push(piece)
    at += 1
  }
  flush()
  return extras
}

function extrasText(extras: Extras): string {
  return [...extras.charset, ...extras.generated, ...extras.rest].join(' ')
}

const REFERENCE_ACTIONS: ReferenceAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']

function unknown(table: string, what: string): DriverError {
  const said = what.length > 80 ? `${what.slice(0, 79)}…` : what
  return new DriverError(
    `The definition of \`${table}\` holds something that is not understood here (${said}), so the table cannot be ` +
      'changed from this window without the risk of losing it. It can still be changed with a statement.',
    'NOT_UNDERSTOOD',
  )
}

function parseColumn(source: string, table: string, item: Piece[], mode: SqlMode): ColumnDefinition {
  const [name, first] = item
  if (first?.kind !== 'word') throw unknown(table, written(source, item))
  // The type runs on through its size and the words that belong to it: varchar(20), int unsigned zerofill.
  let at = 2
  if (item[at]?.kind === 'group' && item[at].start === item[at - 1].end) at += 1
  while (isWord(item[at], 'UNSIGNED', 'SIGNED', 'ZEROFILL')) at += 1
  const column: ColumnDefinition = {
    name: name.text,
    was: name.text,
    // An ENUM lists strings, which the session has to read as the values they are.
    type: forSession(written(source, item.slice(1, at)), mode),
    nullable: true,
    default: null,
    autoIncrement: false,
    comment: '',
    extra: '',
  }

  const others: Piece[] = []
  while (at < item.length) {
    const piece = item[at]
    if (isWord(piece, 'NOT') && isWord(item[at + 1], 'NULL')) {
      column.nullable = false
      at += 2
    } else if (isWord(piece, 'NULL')) {
      at += 1
    } else if (isWord(piece, 'DEFAULT') && item[at + 1]) {
      // A value is one piece, except a signed number and a function with its brackets.
      let end = at + 2
      if (isSymbol(item[at + 1], '-') || isSymbol(item[at + 1], '+')) end += 1
      if (item[end - 1]?.kind === 'word' && item[end]?.kind === 'group' && item[end].start === item[end - 1].end) end += 1
      const value = written(source, item.slice(at + 1, end))
      // For a column that takes NULL, DEFAULT NULL says what having no default says.
      column.default = /^null$/i.test(value) ? null : forSession(value, mode)
      at = end
    } else if (isWord(piece, 'AUTO_INCREMENT')) {
      column.autoIncrement = true
      at += 1
    } else if (isWord(piece, 'COMMENT') && item[at + 1]?.kind === 'string' && !item[at + 1].prefix) {
      column.comment = item[at + 1].text
      at += 2
    } else {
      others.push(piece)
      at += 1
    }
  }
  // Pieces that stood apart are written with a space between them, and ones that touched stay together.
  const runs: Piece[][] = []
  for (const piece of others) {
    const last = runs.at(-1)
    if (last && item[item.indexOf(piece) - 1] === last.at(-1)) last.push(piece)
    else runs.push([piece])
  }
  const kept = runs.map((run) => written(source, run)).join(' ')
  column.extra = forSession(extrasText(sortExtras(kept, scan(kept, true).pieces)), mode)
  return column
}

function parseParts(source: string, table: string, group: Piece): IndexPart[] {
  return splitAtCommas(group.inner ?? []).map((item): IndexPart => {
    const [first, ...rest] = item
    let descending = false
    const last = rest.at(-1)
    if (isWord(last, 'ASC', 'DESC')) {
      descending = isWord(last, 'DESC')
      rest.pop()
    }
    const direction = descending ? { descending } : {}
    if (first.kind === 'group' && rest.length === 0) {
      return { expression: source.slice(first.start + 1, first.end - 1), ...direction }
    }
    if (first.kind === 'name' && rest.length === 0) return { column: first.text, ...direction }
    const length = rest[0]?.inner?.length === 1 ? Number(rest[0].inner[0].text) : NaN
    if (first.kind === 'name' && rest.length === 1 && Number.isInteger(length)) {
      return { column: first.text, length, ...direction }
    }
    throw unknown(table, written(source, item))
  })
}

function parseIndex(source: string, table: string, item: Piece[], mode: SqlMode): IndexDefinition | null {
  let at = 0
  let kind: IndexDefinition['kind'] = 'index'
  if (isWord(item[0], 'PRIMARY')) kind = 'primary'
  else if (isWord(item[0], 'UNIQUE')) kind = 'unique'
  else if (isWord(item[0], 'FULLTEXT')) kind = 'fulltext'
  else if (isWord(item[0], 'SPATIAL')) kind = 'spatial'
  else if (!isWord(item[0], 'KEY', 'INDEX')) return null
  if (kind !== 'index') at += 1
  if (isWord(item[at], 'KEY', 'INDEX')) at += 1
  else if (kind === 'primary' || kind === 'index') return null

  let name = ''
  if (kind !== 'primary') {
    if (item[at]?.kind !== 'name') throw unknown(table, written(source, item))
    name = item[at].text
    at += 1
  }
  const group = item[at]
  if (group?.kind !== 'group') throw unknown(table, written(source, item))
  return {
    name,
    was: kind === 'primary' ? 'PRIMARY' : name,
    kind,
    parts: parseParts(source, table, group),
    extra: forSession(written(source, item.slice(at + 1)), mode),
  }
}

/** A foreign key, a check constraint (which is kept and not shown), or null for neither. */
function parseConstraint(source: string, table: string, database: string, item: Piece[]): ForeignKeyDefinition | 'check' | null {
  if (!isWord(item[0], 'CONSTRAINT') || item[1]?.kind !== 'name') return null
  if (isWord(item[2], 'CHECK')) return 'check'
  if (!isWord(item[2], 'FOREIGN') || !isWord(item[3], 'KEY')) return null
  const fail = () => unknown(table, written(source, item))

  const names = (group: Piece | undefined): string[] => {
    if (group?.kind !== 'group') throw fail()
    return splitAtCommas(group.inner ?? []).map((part) => {
      if (part.length !== 1 || part[0].kind !== 'name') throw fail()
      return part[0].text
    })
  }
  const columns = names(item[4])
  if (!isWord(item[5], 'REFERENCES') || item[6]?.kind !== 'name') throw fail()
  let at = 7
  let target: TableRef = { database, table: item[6].text }
  if (isSymbol(item[at], '.') && item[at + 1]?.kind === 'name') {
    target = { database: item[6].text, table: item[at + 1].text }
    at += 2
  }
  const referenced = names(item[at])
  at += 1

  const key: ForeignKeyDefinition = {
    name: item[1].text,
    was: item[1].text,
    columns,
    references: { ...target, columns: referenced },
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
  }
  while (at < item.length) {
    if (!isWord(item[at], 'ON') || !isWord(item[at + 1], 'DELETE', 'UPDATE')) throw fail()
    const two = `${item[at + 2]?.text} ${item[at + 3]?.text}`.toUpperCase() as ReferenceAction
    const one = String(item[at + 2]?.text).toUpperCase() as ReferenceAction
    const action = REFERENCE_ACTIONS.includes(two) ? two : REFERENCE_ACTIONS.includes(one) ? one : null
    if (!action) throw fail()
    if (isWord(item[at + 1], 'DELETE')) key.onDelete = action
    else key.onUpdate = action
    at += action === two ? 4 : 3
  }
  return key
}

/**
 * Reads what `SHOW CREATE TABLE` answered for a table of `database`. `mode` is
 * the session's, which the text handed back is written for.
 */
export function parseCreateTable(sql: string, database: string, mode: SqlMode): TableDesign {
  let pieces: Piece[]
  try {
    // The server's own writing, which always has a backslash start an escape.
    pieces = scan(sql, true).pieces
  } catch {
    throw unknown('this table', sql.split('\n')[0])
  }
  let at = 0
  if (!isWord(pieces[at], 'CREATE')) throw unknown('this table', sql.split('\n')[0])
  at += 1
  if (isWord(pieces[at], 'TEMPORARY')) at += 1
  const name = pieces[at + 1]
  const body = pieces[at + 2]
  if (!isWord(pieces[at], 'TABLE') || name?.kind !== 'name' || body?.kind !== 'group') {
    throw unknown('this table', sql.split('\n')[0])
  }

  const definition: TableDefinition = { name: name.text, comment: '', columns: [], indexes: [], foreignKeys: [] }
  let checks = 0
  for (const item of splitAtCommas(body.inner ?? [])) {
    if (item[0].kind === 'name') {
      definition.columns.push(parseColumn(sql, name.text, item, mode))
      continue
    }
    const index = parseIndex(sql, name.text, item, mode)
    if (index) {
      definition.indexes.push(index)
      continue
    }
    const constraint = parseConstraint(sql, name.text, database, item)
    if (constraint === 'check') checks += 1
    else if (constraint) definition.foreignKeys.push(constraint)
    else throw unknown(name.text, written(sql, item))
  }

  const options = pieces.slice(at + 3)
  const comment = options.findIndex((piece, index) => isWord(piece, 'COMMENT') && isSymbol(options[index + 1], '='))
  if (comment >= 0 && options[comment + 2]?.kind === 'string') definition.comment = options[comment + 2].text

  const notes: string[] = []
  if (checks > 0) {
    notes.push(
      checks === 1
        ? 'This table has a check constraint. It is kept as it is.'
        : `This table has ${checks} check constraints. They are kept as they are.`,
    )
  }
  if (options.some((piece) => piece.kind === 'hint' && /^\/\*!\d*\s*PARTITION\b/i.test(sql.slice(piece.start, piece.end)))) {
    notes.push('This table is partitioned. Its partitions are kept as they are.')
  }
  return { definition, notes }
}

// ---------------------------------------------------------------------------
// Writing statements
// ---------------------------------------------------------------------------

function refuse(message: string): DriverError {
  return new DriverError(message, 'BAD_CHANGE')
}

/** A type with everything taken out that does not change what it means: case and spacing, but not inside a quote. */
export function plainType(type: string): string {
  let out = ''
  for (let at = 0; at < type.length; at++) {
    const char = type[at]
    if (char === "'") {
      const end = type.indexOf("'", at + 1)
      const stop = end < 0 ? type.length : end + 1
      out += type.slice(at, stop)
      at = stop - 1
    } else if (/\s/.test(char)) {
      if (out && !out.endsWith(' ') && !out.endsWith('(') && !out.endsWith(',')) out += ' '
    } else if (char === ')' || char === ',' || char === '(') {
      out = out.trimEnd() + char
    } else {
      out += char.toLowerCase()
    }
  }
  return out.trim()
}

/** True for a type that holds text, and so has a character set and a collation. */
function holdsText(type: string): boolean {
  return /^(?:national |n)?(?:var)?char(?:acter)?\b|^(?:tiny|medium|long)?text\b|^(?:enum|set|long)\b/.test(plainType(type))
}

/** Everything after a column's name in its declaration. */
export function columnDeclaration(column: ColumnDefinition, context: DdlContext): string {
  const label = `\`${column.name}\``
  const type = column.type.trim()
  if (!type) throw refuse(`${label} has no type.`)
  let extras: Extras
  try {
    extras = sortExtras(column.extra, scan(column.extra, context.mode.backslashEscapes).pieces)
  } catch {
    throw refuse(`What is written under Extra for ${label} has a bracket or a quote that is not closed.`)
  }
  const parts = [type]
  // Left on a column that no longer holds text, a character set is a syntax error.
  if (holdsText(type)) parts.push(...extras.charset)
  parts.push(...extras.generated)
  if (!column.nullable) parts.push('NOT NULL')
  // A TIMESTAMP is the one type an old server takes for NOT NULL unless it is told otherwise.
  else if (/^timestamp\b/.test(plainType(type))) parts.push('NULL')
  const value = column.default?.trim()
  if (value && !/^null$/i.test(value)) parts.push(`DEFAULT ${value}`)
  parts.push(...extras.rest)
  if (column.autoIncrement) parts.push('AUTO_INCREMENT')
  if (column.comment) parts.push(`COMMENT ${quoteString(column.comment, context.mode)}`)
  return parts.join(' ')
}

function partText(part: IndexPart): string {
  const direction = part.descending ? ' DESC' : ''
  if ('expression' in part) return `(${part.expression})${direction}`
  return `${quoteIdentifier(part.column)}${part.length ? `(${part.length})` : ''}${direction}`
}

function indexLabel(index: IndexDefinition): string {
  return index.kind === 'primary' ? 'The primary key' : index.name ? `The index \`${index.name}\`` : 'A new index'
}

/** An index as it is declared, in CREATE TABLE and after ADD alike. */
function indexDeclaration(index: IndexDefinition): string {
  if (index.parts.length === 0) throw refuse(`${indexLabel(index)} has no columns.`)
  const parts = `(${index.parts.map(partText).join(', ')})`
  const extra = index.extra.trim() ? ` ${index.extra.trim()}` : ''
  if (index.kind === 'primary') return `PRIMARY KEY ${parts}${extra}`
  const kind = index.kind === 'index' ? '' : `${index.kind.toUpperCase()} `
  // Left without a name, the database gives it one.
  const name = index.name.trim() ? `${quoteIdentifier(index.name.trim())} ` : ''
  return `${kind}INDEX ${name}${parts}${extra}`
}

function foreignKeyLabel(key: ForeignKeyDefinition): string {
  return key.name ? `The foreign key \`${key.name}\`` : 'A new foreign key'
}

function foreignKeyDeclaration(key: ForeignKeyDefinition): string {
  const label = foreignKeyLabel(key)
  if (key.columns.length === 0) throw refuse(`${label} has no columns.`)
  if (!key.references.table.trim()) throw refuse(`${label} has no table to point at.`)
  if (key.references.columns.length !== key.columns.length) {
    throw refuse(
      `${label} names ${key.columns.length} of this table's columns and ${key.references.columns.length} of ` +
        `\`${key.references.table}\`. Each column needs the one it points at.`,
    )
  }
  const list = (names: string[]) => `(${names.map(quoteIdentifier).join(', ')})`
  const name = key.name.trim() ? `CONSTRAINT ${quoteIdentifier(key.name.trim())} ` : ''
  // Named in full: left bare, the table would be looked for in whichever database the session has selected.
  const target = quoteTable({ database: key.references.database, table: key.references.table.trim() })
  return (
    `${name}FOREIGN KEY ${list(key.columns)} REFERENCES ${target} ${list(key.references.columns)}` +
    (key.onDelete === 'NO ACTION' ? '' : ` ON DELETE ${key.onDelete}`) +
    (key.onUpdate === 'NO ACTION' ? '' : ` ON UPDATE ${key.onUpdate}`)
  )
}

/** Refuses a table that could not be written, with words for the person who is editing it. */
function check(table: TableDefinition): void {
  if (!table.name.trim()) throw refuse('Give the table a name.')
  if (table.columns.length === 0) throw refuse('A table needs at least one column.')
  const columns = new Set<string>()
  table.columns.forEach((column, index) => {
    if (!column.name.trim()) throw refuse(`Column ${index + 1} has no name.`)
    const name = column.name.toLowerCase()
    if (columns.has(name)) throw refuse(`Two columns are named \`${column.name}\`.`)
    columns.add(name)
  })
  if (table.indexes.filter((index) => index.kind === 'primary').length > 1) {
    throw refuse('A table has one primary key. It can span several columns.')
  }
  const names = new Set<string>()
  for (const index of table.indexes) {
    for (const part of index.parts) {
      if ('column' in part && !columns.has(part.column.toLowerCase())) {
        throw refuse(`${indexLabel(index)} uses \`${part.column}\`, which is not a column of this table.`)
      }
    }
    const name = index.name.trim().toLowerCase()
    if (index.kind === 'primary' || !name) continue
    if (names.has(name)) throw refuse(`Two indexes are named \`${index.name}\`.`)
    names.add(name)
  }
  const keys = new Set<string>()
  for (const key of table.foreignKeys) {
    for (const column of key.columns) {
      if (!columns.has(column.toLowerCase())) {
        throw refuse(`${foreignKeyLabel(key)} uses \`${column}\`, which is not a column of this table.`)
      }
    }
    const name = key.name.trim().toLowerCase()
    if (!name) continue
    if (keys.has(name)) throw refuse(`Two foreign keys are named \`${key.name}\`.`)
    keys.add(name)
  }
}

function createTable(database: string, table: TableDefinition, context: DdlContext): SchemaPlan {
  check(table)
  const lines = [
    ...table.columns.map((column) => `${quoteIdentifier(column.name)} ${columnDeclaration(column, context)}`),
    ...table.indexes.map(indexDeclaration),
    ...table.foreignKeys.map(foreignKeyDeclaration),
  ]
  const comment = table.comment ? ` COMMENT=${quoteString(table.comment, context.mode)}` : ''
  return {
    statements: [
      `CREATE TABLE ${quoteTable({ database, table: table.name.trim() })} (\n  ${lines.join(',\n  ')}\n)${comment}`,
    ],
    warnings: [],
  }
}

// ---- What a change of type can cost --------------------------------------

interface TypeShape {
  base: string
  /** What its brackets hold, split at the commas. */
  sizes: string[]
  unsigned: boolean
}

function shapeOf(type: string): TypeShape | null {
  const match = /^([a-z]+(?: [a-z]+)*?)(?:\((.*)\))?((?: (?:unsigned|signed|zerofill))*)$/s.exec(plainType(type))
  if (!match) return null
  const sizes: string[] = []
  let current = ''
  let quoted = false
  for (const char of match[2] ?? '') {
    if (char === "'") quoted = !quoted
    if (char === ',' && !quoted) {
      sizes.push(current)
      current = ''
    } else current += char
  }
  if (match[2] !== undefined) sizes.push(current)
  return { base: match[1], sizes, unsigned: match[3].includes('unsigned') }
}

const INTEGERS: Record<string, number> = { bool: 1, boolean: 1, tinyint: 1, smallint: 2, mediumint: 3, int: 4, integer: 4, bigint: 5 }
/** How many bytes each kind of TEXT and BLOB holds. */
const LONG_VALUES: Record<string, number> = { tiny: 255, '': 65_535, medium: 16_777_215, long: 4_294_967_295 }

/** Which kind of thing a type holds, for telling a narrower type from a different one. */
function family(shape: TypeShape): string {
  if (INTEGERS[shape.base]) return 'whole number'
  if (/^(?:(?:var)?char|(?:tiny|medium|long)?text)$/.test(shape.base)) return 'text'
  if (/^(?:(?:var)?binary|(?:tiny|medium|long)?blob)$/.test(shape.base)) return 'bytes'
  if (/^(?:decimal|numeric|dec|fixed)$/.test(shape.base)) return 'decimal'
  if (/^(?:float|double|real|double precision)$/.test(shape.base)) return 'approximate number'
  return shape.base
}

/** True when every value the first type can hold fits the second unchanged. Anything not known to fit does not. */
function holdsAll(before: TypeShape, after: TypeShape): boolean {
  const size = (shape: TypeShape, at: number, missing: number) =>
    shape.sizes[at] === undefined ? missing : Number(shape.sizes[at])
  const kind = family(before)
  if (kind !== family(after)) return before.base === 'date' && after.base === 'datetime'

  if (kind === 'whole number') {
    const from = INTEGERS[before.base]
    const to = INTEGERS[after.base]
    // A signed type of the same size loses the upper half of an unsigned one, and an unsigned type every number below zero.
    return before.unsigned === after.unsigned ? to >= from : before.unsigned && to > from
  }
  if (kind === 'text' || kind === 'bytes') {
    const long = (shape: TypeShape) => /(tiny|medium|long)?(?:text|blob)$/.exec(shape.base)
    // The most bytes a value can take. A character can take four.
    const room = (shape: TypeShape) => {
      const found = long(shape)
      if (found) return LONG_VALUES[found[1] ?? '']
      return size(shape, 0, 1) * (kind === 'text' ? 4 : 1)
    }
    // CHAR drops the spaces at the end of a value, and BINARY pads one with zero bytes.
    if (/^(?:char|binary)$/.test(after.base) && after.base !== before.base) return false
    if (long(before) && !long(after)) return false
    return room(after) >= room(before)
  }
  if (kind === 'decimal') {
    const whole = (shape: TypeShape) => size(shape, 0, 10) - size(shape, 1, 0)
    return size(after, 1, 0) >= size(before, 1, 0) && whole(after) >= whole(before)
  }
  if (kind === 'approximate number') {
    // Given digits, as in FLOAT(7,4), it holds no more than those.
    const sized = after.sizes.length > 0 && after.sizes.join() !== before.sizes.join()
    return !sized && (before.base === after.base || after.base !== 'float')
  }
  if (/^(?:datetime|timestamp|time)$/.test(kind)) return size(after, 0, 0) >= size(before, 0, 0)
  if (kind === 'enum' || kind === 'set') return before.sizes.every((member) => after.sizes.includes(member))
  // The same type with every size at least as large, as BIT(1) to BIT(8).
  return (
    before.sizes.length === after.sizes.length &&
    before.sizes.every((given, at) => /^\d+$/.test(given) && /^\d+$/.test(after.sizes[at]) && Number(after.sizes[at]) >= Number(given))
  )
}

/** What changing a column's type may do to the values it holds, or null when they all fit the new type as they are. */
export function typeChangeRisk(name: string, before: string, after: string): string | null {
  if (plainType(before) === plainType(after)) return null
  const from = shapeOf(before)
  const to = shapeOf(after)
  if (from && to && holdsAll(from, to)) return null
  const outcome = 'is cut short, changed or refused, depending on how strict the server is set to be.'
  return from && to && family(from) === family(to)
    ? `\`${name}\` goes from ${before.trim()} to ${after.trim()}, which holds less. A value that does not fit ${outcome}`
    : `\`${name}\` changes from ${before.trim()} to ${after.trim()}. Every value is converted, and one that does not fit ${outcome}`
}

/**
 * The character set a column's declaration names, by itself or through its
 * collation, in lower case. Null when it names none and has the table's own.
 */
function characterSetOf(column: ColumnDefinition, context: DdlContext): string | null {
  const { charset } = sortExtras(column.extra, scan(column.extra, context.mode.backslashEscapes).pieces)
  let throughCollation: string | null = null
  for (const clause of charset) {
    const words = clause.trim().split(/\s+/)
    const name = words.at(-1)!.replace(/^[`'"]|[`'"]$/g, '').toLowerCase()
    // A collation is named after its character set: utf8mb4_0900_ai_ci, latin1_bin.
    const set = /^collate$/i.test(words[0]) ? name.split('_')[0] : name
    // Two names for one set.
    const known = set === 'utf8' ? 'utf8mb3' : set
    if (!/^collate$/i.test(words[0])) return known
    throughCollation = known
  }
  return throughCollation
}

/**
 * What giving a column another character set may do to the text it holds, or
 * null when it stays the same set or goes to one that holds every character.
 * A change of collation alone orders the text differently and converts nothing.
 */
export function characterSetRisk(old: ColumnDefinition, now: ColumnDefinition, context: DdlContext): string | null {
  // A column that starts or stops holding text is converted as a whole, and warned of as that.
  if (!holdsText(old.type) || !holdsText(now.type)) return null
  const from = characterSetOf(old, context)
  const to = characterSetOf(now, context)
  if (from === to || to === 'utf8mb4') return null
  const said = (set: string | null) => set ?? "the table's own"
  return (
    `\`${now.name}\` changes its character set from ${said(from)} to ${said(to)}. A character the new one cannot ` +
    'hold is replaced with a question mark or the change is refused, depending on how strict the server is set to be.'
  )
}

// ---- Changing a table ----------------------------------------------------

/** The places in `values` of a longest run that only rises. Those are the ones that can stay where they are. */
function longestRising(values: number[]): Set<number> {
  const length = values.map(() => 1)
  const previous = values.map(() => -1)
  let best = -1
  values.forEach((value, at) => {
    for (let before = 0; before < at; before++) {
      if (values[before] < value && length[before] + 1 > length[at]) {
        length[at] = length[before] + 1
        previous[at] = before
      }
    }
    if (best < 0 || length[at] > length[best]) best = at
  })
  const kept = new Set<number>()
  for (let at = best; at >= 0; at = previous[at]) kept.add(at)
  return kept
}

function sameParts(a: IndexPart[], b: IndexPart[]): boolean {
  return a.length === b.length && a.every((part, at) => partText(part) === partText(b[at]))
}

function alterTable(change: Extract<SchemaChange, { kind: 'alter' }>, context: DdlContext): SchemaPlan {
  const { table, before, after } = change
  check(after)
  const warnings: string[] = []
  const lower = (name: string) => name.toLowerCase()
  const named = <T extends { name: string }>(list: T[], name: string | undefined) =>
    name === undefined ? undefined : list.find((each) => lower(each.name) === lower(name))

  // ---- Columns ----
  for (const column of after.columns) {
    if (column.was !== undefined && !named(before.columns, column.was)) {
      throw refuse(`\`${column.name}\` is said to have been \`${column.was}\`, which this table has no column called.`)
    }
  }
  const claimed = new Set(after.columns.flatMap((column) => (column.was === undefined ? [] : [lower(column.was)])))
  const dropped = before.columns.filter((column) => !claimed.has(lower(column.name)))
  const gone = new Set(dropped.map((column) => lower(column.name)))
  /** The name each column that stays will have. */
  const renamed = new Map(after.columns.flatMap((column) => (column.was === undefined ? [] : [[lower(column.was), column.name]])))
  const nowCalled = (name: string) => renamed.get(lower(name)) ?? name

  const dropColumns = dropped.map((column) => `DROP COLUMN ${quoteIdentifier(column.name)}`)
  for (const column of dropped) warnings.push(`Dropping \`${column.name}\` deletes every value it holds.`)

  // A column stays where it is unless the order of the columns that stay has changed around it.
  const staying = after.columns.filter((column) => column.was !== undefined)
  const places = staying.map((column) => before.columns.findIndex((each) => lower(each.name) === lower(column.was!)))
  const inPlace = longestRising(places)
  const settled = new Set(staying.filter((_, at) => inPlace.has(at)))
  const lastStaying = after.columns.findLastIndex((column) => column.was !== undefined)

  const renames: string[] = []
  const columns: string[] = []
  after.columns.forEach((column, at) => {
    const name = quoteIdentifier(column.name)
    const declaration = columnDeclaration(column, context)
    const place = at === 0 ? ' FIRST' : ` AFTER ${quoteIdentifier(after.columns[at - 1].name)}`
    if (column.was === undefined) {
      // New columns go to the end by themselves, in the order they are named.
      columns.push(`ADD COLUMN ${name} ${declaration}${at > lastStaying ? '' : place}`)
      return
    }
    const old = named(before.columns, column.was)!
    const moved = !settled.has(column)
    const changed = declaration !== columnDeclaration({ ...old, name: column.name }, context)
    const isRenamed = old.name !== column.name
    if (changed) {
      const risk = typeChangeRisk(column.name, old.type, column.type) ?? characterSetRisk(old, column, context)
      if (risk) warnings.push(risk)
      if (old.nullable && !column.nullable) {
        warnings.push(
          `\`${column.name}\` will no longer take NULL. If a row holds NULL there, the change is refused or the ` +
            'NULL is replaced, depending on how strict the server is set to be.',
        )
      }
    }
    if (!changed && !moved) {
      if (!isRenamed) return
      renames.push(
        context.renamesColumns
          ? `RENAME COLUMN ${quoteIdentifier(old.name)} TO ${name}`
          : `CHANGE COLUMN ${quoteIdentifier(old.name)} ${name} ${declaration}`,
      )
      return
    }
    columns.push(
      (isRenamed ? `CHANGE COLUMN ${quoteIdentifier(old.name)} ${name}` : `MODIFY COLUMN ${name}`) +
        ` ${declaration}${moved ? place : ''}`,
    )
  })

  // ---- Indexes ----
  // The server takes a dropped column out of every index, drops an index left with none, and
  // follows a renamed column. So an index is compared with what the server will have made of it.
  const afterServer = (parts: IndexPart[]): IndexPart[] =>
    parts
      .filter((part) => !('column' in part) || !gone.has(lower(part.column)))
      .map((part) => ('column' in part ? { ...part, column: nowCalled(part.column) } : part))
  const indexName = (index: IndexDefinition) => (index.kind === 'primary' ? 'PRIMARY' : index.name)
  const dropIndex = (index: IndexDefinition) =>
    index.kind === 'primary' ? 'DROP PRIMARY KEY' : `DROP INDEX ${quoteIdentifier(index.name)}`

  const dropIndexes: string[] = []
  const renameIndexes: string[] = []
  const addIndexes: string[] = []
  for (const old of before.indexes) {
    const left = afterServer(old.parts)
    const kept = after.indexes.find((index) => index.was !== undefined && lower(index.was) === lower(indexName(old)))
    if (!kept) {
      if (left.length > 0) dropIndexes.push(dropIndex(old))
      continue
    }
    const same = kept.kind === old.kind && sameParts(kept.parts, left) && kept.extra.trim() === old.extra.trim()
    if (!same || left.length === 0) {
      if (left.length > 0) dropIndexes.push(dropIndex(old))
      addIndexes.push(`ADD ${indexDeclaration(kept)}`)
    } else if (kept.kind !== 'primary' && kept.name.trim() !== old.name) {
      if (!kept.name.trim()) throw refuse(`The index that was \`${old.name}\` has no name.`)
      renameIndexes.push(`RENAME INDEX ${quoteIdentifier(old.name)} TO ${quoteIdentifier(kept.name.trim())}`)
    }
  }
  for (const index of after.indexes) {
    if (index.was === undefined) addIndexes.push(`ADD ${indexDeclaration(index)}`)
    else if (!before.indexes.some((old) => lower(indexName(old)) === lower(index.was!))) {
      throw refuse(`${indexLabel(index)} is said to have been \`${index.was}\`, which this table has no index called.`)
    }
  }

  // ---- Foreign keys ----
  const sameKey = (old: ForeignKeyDefinition, kept: ForeignKeyDefinition) => {
    // A key that points at its own table follows a renamed column on that side too.
    const own = lower(old.references.database) === lower(table.database) && lower(old.references.table) === lower(before.name)
    const pointed = own ? old.references.columns.map(nowCalled) : old.references.columns
    const list = (names: string[]) => names.map(lower).join('\0')
    return (
      kept.name.trim() === old.name &&
      list(kept.columns) === list(old.columns.map(nowCalled)) &&
      lower(kept.references.database) === lower(old.references.database) &&
      lower(kept.references.table) === lower(old.references.table) &&
      list(kept.references.columns) === list(pointed) &&
      kept.onDelete === old.onDelete &&
      kept.onUpdate === old.onUpdate
    )
  }
  const dropKeys: string[] = []
  const addKeys: string[] = []
  /** Keys MySQL will not add in the statement that drops one of the same name. */
  const addKeysAfter: string[] = []
  const droppedKeys = new Set<string>()
  for (const old of before.foreignKeys) {
    const kept = after.foreignKeys.find((key) => key.was !== undefined && lower(key.was) === lower(old.name))
    if (kept && sameKey(old, kept)) continue
    dropKeys.push(`DROP FOREIGN KEY ${quoteIdentifier(old.name)}`)
    droppedKeys.add(lower(old.name))
  }
  for (const key of after.foreignKeys) {
    const old = key.was === undefined ? undefined : before.foreignKeys.find((each) => lower(each.name) === lower(key.was!))
    if (key.was !== undefined && !old) {
      throw refuse(`${foreignKeyLabel(key)} is said to have been \`${key.was}\`, which this table has no foreign key called.`)
    }
    if (old && sameKey(old, key)) continue
    const add = `ADD ${foreignKeyDeclaration(key)}`
    if (key.name.trim() && droppedKeys.has(lower(key.name.trim()))) {
      addKeysAfter.push(add)
      warnings.push(
        `MySQL cannot replace a foreign key in one statement, so \`${key.name.trim()}\` is dropped by the first ` +
          'statement and added again by the second. If the second is refused, the table is left without it.',
      )
    } else addKeys.push(add)
  }

  // ---- The table itself ----
  const options: string[] = []
  if (after.comment !== before.comment) options.push(`COMMENT = ${quoteString(after.comment, context.mode)}`)
  const name = after.name.trim()
  const final: TableRef = { database: table.database, table: name }
  if (name !== before.name) {
    options.push(`RENAME TO ${quoteTable(final)}`)
    warnings.push(renameWarning(before.name, name))
  }

  // The order matters in places: a column is put after another by its new name, and one named
  // later in the statement is placed later.
  const clauses = [
    ...dropKeys,
    ...dropIndexes,
    ...dropColumns,
    ...renames,
    ...columns,
    ...renameIndexes,
    ...addIndexes,
    ...addKeys,
    ...options,
  ]
  const alter = (target: TableRef, list: string[]) => `ALTER TABLE ${quoteTable(target)}\n  ${list.join(',\n  ')}`
  const statements: string[] = []
  if (clauses.length > 0) statements.push(alter(table, clauses))
  if (addKeysAfter.length > 0) statements.push(alter(final, addKeysAfter))
  return { statements, warnings }
}

function renameWarning(from: string, to: string): string {
  return `Views and stored code that name \`${from}\` are not changed, and fail until they name \`${to}\`.`
}

/** The statements that make a change to what a database holds, with what they lose. Nothing is run. */
export function schemaPlan(change: SchemaChange, context: DdlContext): SchemaPlan {
  switch (change.kind) {
    case 'create':
      return createTable(change.database, change.table, context)
    case 'alter':
      return alterTable(change, context)
    case 'rename': {
      const to = change.to.trim()
      if (!to) throw refuse('Give the table a name.')
      if (to === change.table.table) return { statements: [], warnings: [] }
      return {
        statements: [`RENAME TABLE ${quoteTable(change.table)} TO ${quoteTable({ ...change.table, table: to })}`],
        warnings: [renameWarning(change.table.table, to)],
      }
    }
    case 'truncate':
      return {
        statements: [`TRUNCATE TABLE ${quoteTable(change.table)}`],
        warnings: [
          `Every row of \`${change.table.table}\` is deleted, and that cannot be undone. Triggers do not run for ` +
            'it, and the numbering of new rows starts over.',
        ],
      }
    case 'drop':
      return change.view
        ? { statements: [`DROP VIEW ${quoteTable(change.table)}`], warnings: [] }
        : {
            statements: [`DROP TABLE ${quoteTable(change.table)}`],
            warnings: [`\`${change.table.table}\` is deleted with every row in it, and that cannot be undone.`],
          }
    case 'dropProgram':
      return dropProgramPlan(change.program)
  }
}
