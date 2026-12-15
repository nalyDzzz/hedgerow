/**
 * How MySQL writes names and values in a statement. Every statement the app
 * generates for MySQL is put together here, so quoting lives in one place.
 */
import type {
  CellChange,
  CellValue,
  EditRequest,
  EveryRowChange,
  ParameterValue,
  ResultColumn,
  RowsAsSql,
  TableRef,
  TableView,
  ViewChange,
} from '@shared/driver'
import { DriverError } from '../error'

/** The parts of a session's sql_mode that change how a statement has to be written. */
export interface SqlMode {
  /** False under NO_BACKSLASH_ESCAPES, where a backslash is an ordinary character. */
  backslashEscapes: boolean
}

export function quoteIdentifier(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

export function quoteTable(table: TableRef): string {
  return `${quoteIdentifier(table.database)}.${quoteIdentifier(table.table)}`
}

/**
 * A string literal that reads back as exactly `text`. Only what has to be
 * escaped is: line breaks and tabs stay as they are, so the statement shows the
 * value the way it was typed.
 */
export function quoteString(text: string, mode: SqlMode): string {
  let body = text
  if (mode.backslashEscapes) body = body.replaceAll('\\', '\\\\').replaceAll('\0', '\\0')
  return `'${body.replaceAll("'", "''")}'`
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const HEX = /^0x[0-9a-f]+$/i

/**
 * Writes a value so that MySQL reads it as that value for that column. Numbers
 * are written bare: compared as text, MySQL would turn a large integer into a
 * double and lose its last digits.
 */
export function literal(value: CellValue, column: ResultColumn, mode: SqlMode): string {
  if (value === null) return 'NULL'

  if (typeof value === 'object') {
    // Only the first bytes of a binary value are loaded. If that is not all of it, the value is unknown.
    if (value.preview.length !== value.bytes * 2 || !/^[0-9a-f]*$/i.test(value.preview)) {
      throw new DriverError(
        `The value of \`${column.name}\` is binary and longer than was loaded, so it cannot be written in a statement.`,
        'VALUE_INCOMPLETE',
      )
    }
    return `X'${value.preview.toUpperCase()}'`
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DriverError(`${value} cannot be stored in \`${column.name}\`.`, 'NOT_A_NUMBER')
    }
    return String(value)
  }

  if (column.kind === 'number') {
    const text = value.trim()
    if (NUMBER.test(text) || (column.dbType === 'BIT' && HEX.test(text))) return text
    throw new DriverError(
      `“${value}” is not a number, and \`${column.name}\` (${column.dbType}) holds numbers.`,
      'NOT_A_NUMBER',
    )
  }

  return quoteString(value, mode)
}

/** What a person typed after WHERE or ORDER BY, without the space and the semicolon that may trail it. */
function fragment(text: string): string {
  return text.trim().replace(/[;\s]+$/, '')
}

/**
 * Reads a table under its own name, never an alias, so the result can be
 * edited. Each part of a view starts a line of its own: a `--` comment typed at
 * the end of a condition then ends with that line, and cannot swallow the order.
 */
export function tableQuery(table: TableRef, view?: TableView, key: string[] = []): string {
  const where = fragment(view?.where ?? '')
  const orderBy = fragment(view?.orderBy ?? '')
  return (
    `SELECT * FROM ${quoteTable(table)}` +
    (where ? `\nWHERE ${where}` : '') +
    (orderBy ? `\nORDER BY ${orderBy}${thenBy(orderBy, key)}` : '')
  )
}

/**
 * The columns of a unique key to order by after `orderBy`, so that rows it
 * sorts alike still come in one order every time. Nothing when the order
 * already ends with them or names them, or when there is no key.
 */
function thenBy(orderBy: string, key: string[]): string {
  if (key.length === 0) return ''
  // The names the order sorts by, each alone, as a header click writes them: `price` or `price` DESC.
  const named = new Set<string>()
  let term: Token[] = []
  const take = () => {
    const [first, second] = term
    if (first && first.kind !== 'symbol' && first.kind !== 'string' && (term.length === 1 || (term.length === 2 && /^(?:ASC|DESC)$/i.test(second.text)))) {
      named.add(first.text.toLowerCase())
    }
    term = []
  }
  let depth = 0
  for (const token of tokenize(orderBy, { backslashEscapes: true })) {
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    else if (token.kind === 'symbol' && token.text === ')') depth -= 1
    if (depth === 0 && token.kind === 'symbol' && token.text === ',') take()
    else term.push(token)
  }
  take()
  if (key.every((column) => named.has(column.toLowerCase()))) return ''
  // After a comment at the end of the order, on a line of its own.
  const comma = /--|#|\/\*/.test(orderBy) ? '\n, ' : ', '
  return comma + key.map(quoteIdentifier).join(', ')
}

/** The stored column a result column shows, quoted. A view can only name what the table holds. */
function storedName(column: ResultColumn): string {
  if (!column.source) {
    throw new DriverError(
      `\`${column.name}\` is worked out by the query and not stored in the table, so it cannot be used here.`,
      'NOT_STORED',
    )
  }
  return quoteIdentifier(column.source.column)
}

/** True for a column of approximate numbers, which a row cannot be reliably found by. */
function isApproximate(column: ResultColumn): boolean {
  return /^(FLOAT|DOUBLE)/.test(column.dbType)
}

/** A value, already written as a literal, made ready to be compared with what a column holds. */
function comparable(written: string, column: ResultColumn): string {
  // Compared with plain text, a JSON document matches nothing: the text has to be read as JSON too.
  return column.kind === 'json' ? `CAST(${written} AS JSON)` : written
}

/** The test that a column holds a value, or with `exclude` that it does not, as it would stand after WHERE. */
export function columnTest(column: ResultColumn, value: CellValue, exclude: boolean, mode: SqlMode): string {
  const name = storedName(column)
  if (value === null) return `${name} IS ${exclude ? 'NOT ' : ''}NULL`
  if (isApproximate(column)) {
    throw new DriverError(
      `\`${column.name}\` holds approximate numbers (${column.dbType}), and rows cannot be reliably found by one. ` +
        'Type a range into the filter instead.',
      'INEXACT',
    )
  }
  const written = comparable(literal(value, column, mode), column)
  if (!exclude) return `${name} = ${written}`
  // A row that holds NULL does not hold this value either, but `<>` alone would drop it.
  return column.nullable ? `(${name} <> ${written} OR ${name} IS NULL)` : `${name} <> ${written}`
}

/**
 * Where a comment that runs to the end of the line starts in a piece of SQL
 * typed on one line, or -1 when it has none. A `--` or `#` inside a string, a
 * quoted name or a closed comment is not one, and neither is `--` with no space
 * after it, which MySQL reads as two minus signs.
 */
export function lineCommentStart(text: string, mode: SqlMode): number {
  /** What has been opened and not closed yet: a quote character, or a block comment. */
  let inside: string | null = null
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (inside === '*/') {
      if (text.startsWith('*/', at)) {
        inside = null
        at += 1
      }
    } else if (inside) {
      // A backslash keeps the next character from ending a string, unless the session takes it literally.
      if (char === '\\' && inside !== '`' && mode.backslashEscapes) at += 1
      else if (char === inside) {
        // Written twice, the quote is part of what it quotes.
        if (text[at + 1] === inside) at += 1
        else inside = null
      }
    } else if (char === "'" || char === '"' || char === '`') {
      inside = char
    } else if (text.startsWith('/*', at)) {
      inside = '*/'
      at += 1
    } else if (char === '#') {
      return at
    } else if (text.startsWith('--', at) && (at + 2 === text.length || /\s/.test(text[at + 2]))) {
      return at
    }
  }
  return -1
}

/** Adds a condition to the ones a view already has, so that all of them must hold. */
export function andCondition(where: string, condition: string, mode: SqlMode): string {
  const existing = fragment(where)
  if (!existing) return condition
  // A comment at the end runs to the end of the line. Anything put after it, a closing
  // bracket included, would be swallowed, so the condition goes in before it.
  const comment = lineCommentStart(existing, mode)
  const said = fragment(comment < 0 ? existing : existing.slice(0, comment))
  const trailing = comment < 0 ? '' : ` ${existing.slice(comment)}`
  if (!said) return `${condition}${trailing}`
  // Asking for the same thing twice changes nothing.
  if (said.split(/\s+AND\s+/i).includes(condition)) return existing
  // AND binds tighter than OR, so what is there keeps its meaning only inside brackets.
  const kept = /\bx?or\b|\|\|/i.test(said) ? `(${said})` : said
  return `${kept} AND ${condition}${trailing}`
}

/** The view after one change asked for in the grid. */
export function changedView(view: TableView, change: ViewChange, mode: SqlMode): TableView {
  if (change.kind === 'sort') {
    const name = storedName(change.column)
    const orderBy = change.direction === null ? '' : change.direction === 'desc' ? `${name} DESC` : name
    return { where: fragment(view.where), orderBy }
  }
  return {
    where: andCondition(view.where, columnTest(change.column, change.value, change.exclude, mode), mode),
    orderBy: fragment(view.orderBy),
  }
}

/**
 * One statement per change, in the order given. A change to a row that exists
 * names it by the result's key, so it can only ever reach that row. A new row
 * names the columns that were given a value and leaves the rest to the table.
 */
export function editStatements({ columns, editing, changes }: EditRequest, mode: SqlMode): string[] {
  const table = quoteTable(editing.table)

  const stored = (index: number): string => {
    const source = columns[index]?.source
    if (!source) throw new DriverError('A change refers to a column that is not stored in the table.', 'BAD_CHANGE')
    return quoteIdentifier(source.column)
  }

  /** The columns a change gives a value, each with that value written out. */
  const assignments = (set: CellChange[]): { name: string; value: string }[] => {
    const seen = new Set<string>()
    return set.map(({ column, value }) => {
      const name = columns[column]?.name ?? `column ${column + 1}`
      if (!editing.editable.includes(column)) {
        throw new DriverError(`\`${name}\` cannot be changed.`, 'BAD_CHANGE')
      }
      if (value === null && !editing.nullable.includes(column)) {
        throw new DriverError(`\`${name}\` does not accept NULL.`, 'BAD_CHANGE')
      }
      const target = stored(column)
      if (seen.has(target)) {
        throw new DriverError(`${target} is given a value twice in the same row.`, 'BAD_CHANGE')
      }
      seen.add(target)
      return { name: target, value: literal(value, columns[column], mode) }
    })
  }

  const changed = new Set<string>()

  return changes.map((change) => {
    if (change.kind === 'insert') {
      if (!editing.adding) {
        throw new DriverError(editing.cannotAdd ?? 'Rows cannot be added to this result.', 'BAD_CHANGE')
      }
      // With no column named, every column takes its default.
      const given = assignments(change.set)
      const names = given.map(({ name }) => name).join(', ')
      return `INSERT INTO ${table} (${names}) VALUES (${given.map(({ value }) => value).join(', ')})`
    }

    if (change.key.length !== editing.key.length) {
      throw new DriverError('A change does not say which row it is for.', 'BAD_CHANGE')
    }
    // Two statements for one row would both succeed, and the second would undo part of the first.
    const row = JSON.stringify(change.key)
    if (changed.has(row)) {
      throw new DriverError(
        `Two of these changes are to the same row of \`${editing.table.table}\`, so one would overwrite the other.`,
        'BAD_CHANGE',
      )
    }
    changed.add(row)
    const where = editing.key
      .map((index, position) => {
        const value = change.key[position]
        if (value === null) {
          throw new DriverError(
            `A row whose \`${columns[index].name}\` is NULL cannot be told from other rows, so it cannot be changed.`,
            'NO_KEY',
          )
        }
        return `${stored(index)} = ${literal(value, columns[index], mode)}`
      })
      .join(' AND ')

    if (change.kind === 'delete') return `DELETE FROM ${table} WHERE ${where}`

    if (change.set.length === 0) throw new DriverError('A change sets nothing.', 'BAD_CHANGE')
    const set = assignments(change.set)
      .map(({ name, value }) => `${name} = ${value}`)
      .join(', ')

    return `UPDATE ${table} SET ${set} WHERE ${where}`
  })
}

/** Rows written out as SQL for a person to copy, as `RowsAsSql` asks. */
export function rowsAsSql({ kind, columns, rows, tables }: RowsAsSql): string {
  if (columns.length === 0 || rows.length === 0) throw new DriverError('There are no values to write.', 'NOTHING_TO_WRITE')
  return kind === 'insert' ? insertStatements(columns, rows) : whereClause(columns, rows, tables)
}

/**
 * A value written for SQL that is copied, and may be run in another session
 * than the one it was read in. It reads the same whether or not that session
 * takes a backslash as an escape: a quote is doubled, which both read alike,
 * and text that holds a backslash or a NUL is written as the hex of its UTF-8
 * bytes. Written for one way and run the other, a backslash would change the
 * value, or end the string early and run what follows it.
 */
function copiedLiteral(value: CellValue, column: ResultColumn): string {
  if (typeof value === 'string' && column.kind !== 'number' && /[\\\0]/.test(value)) {
    const hex = Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `_utf8mb4 X'${hex.toUpperCase()}'`
  }
  // With no backslash in it, text is written the same for either kind of session.
  return literal(value, column, { backslashEscapes: false })
}

/**
 * One INSERT statement for each row, into the table the columns are stored in,
 * naming the columns as the table does. The table is named in full, so the
 * statements mean the same whichever database they are run in.
 */
export function insertStatements(columns: ResultColumn[], rows: CellValue[][]): string {
  const table = columns[0].source
  for (const column of columns) {
    if (!column.source) {
      throw new DriverError(
        `\`${column.name}\` is worked out by the query and not stored in a table, so there is nowhere to insert it.`,
        'NOT_STORED',
      )
    }
    if (column.source.database !== table!.database || column.source.table !== table!.table) {
      throw new DriverError(
        'These columns are stored in more than one table, and an INSERT statement adds to one.',
        'MANY_TABLES',
      )
    }
  }
  const names = columns.map((column) => quoteIdentifier(column.source!.column))
  const twice = names.find((name, at) => names.indexOf(name) !== at)
  if (twice) throw new DriverError(`${twice} is there twice, and a row can give a column only one value.`, 'TWICE')

  const into = `INSERT INTO ${quoteTable(table!)} (${names.join(', ')}) VALUES`
  return rows.map((row) => `${into} (${row.map((value, at) => copiedLiteral(value, columns[at])).join(', ')});`).join('\n')
}

/** A column rows are imported into: its name, and its type as `information_schema.COLUMNS.DATA_TYPE` gives it. */
export interface ImportColumn {
  name: string
  type: string
}

/** Types whose values are numbers, which a number from a file goes into as it is written. */
const NUMBER_TYPES = new Set([
  'tinyint',
  'smallint',
  'mediumint',
  'int',
  'integer',
  'bigint',
  'decimal',
  'numeric',
  'float',
  'double',
  'real',
  'year',
])
/** Types whose values are bytes, which a value written in hex, as `0xBEEF`, goes into as those bytes. */
const BYTE_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit'])
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/i

/**
 * A value from a file, written for the column it goes into. Text is a string
 * the column reads as its own kind of value, as MySQL reads `'2026-01-02'` as a
 * date and `'42'` as a number, and refuses what it cannot read. A number going
 * into a number column is written as it stands, so that a BIT column takes 5 as
 * five and not as the character 5. A value written in hex, as Hedgerow exports
 * a binary value, goes into a binary or BIT column as those bytes.
 */
export function importLiteral(value: string | null, column: ImportColumn, mode: SqlMode): string {
  if (value === null) return 'NULL'
  const type = column.type.toLowerCase()
  const trimmed = value.trim()
  if ((NUMBER_TYPES.has(type) || type === 'bit') && NUMBER.test(trimmed)) return trimmed
  if (BYTE_TYPES.has(type) && HEX_BYTES.test(trimmed)) return trimmed.length === 2 ? "X''" : `X'${trimmed.slice(2).toUpperCase()}'`
  return quoteString(value, mode)
}

/** Each statement of an import, with the rows it adds: from row `first`, `count` of them. */
export interface ImportStatement {
  sql: string
  first: number
  count: number
}

/**
 * INSERT statements that add rows from a file to a table, as many rows to a
 * statement as fit in about `size` characters, so that none comes near the
 * largest statement a server takes. A row longer than that has a statement of
 * its own. Columns that are not named get their defaults.
 */
export function importStatements(
  table: TableRef,
  columns: ImportColumn[],
  rows: (string | null)[][],
  mode: SqlMode,
  size = 1_000_000,
): ImportStatement[] {
  if (columns.length === 0) throw new DriverError('No column was chosen to import into.', 'NOTHING_TO_WRITE')
  const into = `INSERT INTO ${quoteTable(table)} (${columns.map((column) => quoteIdentifier(column.name)).join(', ')}) VALUES\n`
  const statements: ImportStatement[] = []
  let values: string[] = []
  let length = into.length
  let first = 0
  rows.forEach((row, at) => {
    if (row.length !== columns.length) {
      throw new DriverError(`Row ${at + 1} has ${row.length} values for ${columns.length} columns.`, 'ROW_SHAPE')
    }
    const written = `(${row.map((value, col) => importLiteral(value, columns[col], mode)).join(', ')})`
    if (values.length > 0 && length + written.length + 2 > size) {
      statements.push({ sql: into + values.join(',\n'), first, count: values.length })
      values = []
      length = into.length
      first = at
    }
    values.push(written)
    length += written.length + 2
  })
  if (values.length > 0) statements.push({ sql: into + values.join(',\n'), first, count: values.length })
  return statements
}

/**
 * A WHERE clause that finds the rows holding these values: every value of a
 * row must match, and any of the rows may. The values of one column are put in
 * a list. When the columns come from more than one table of a join, each is
 * named by the table the query read it as, so the clause fits that query.
 */
export function whereClause(columns: ResultColumn[], rows: CellValue[][], tables: string[] = []): string {
  // A column of a query that joins tables may have a name another one has too.
  const qualify = new Set([...columns.map((column) => column.table), ...tables]).size > 1
  const names = columns.map((column) => {
    if (isApproximate(column)) {
      throw new DriverError(
        `\`${column.name}\` holds approximate numbers (${column.dbType}), and rows cannot be reliably found by one. ` +
          'Leave it out of the selection.',
        'INEXACT',
      )
    }
    const stored = storedName(column)
    return qualify && column.table ? `${quoteIdentifier(column.table)}.${stored}` : stored
  })
  const unique = (items: string[]) => [...new Set(items)]

  // A JSON document is compared one at a time: it has to be read as JSON first.
  if (columns.length === 1 && columns[0].kind !== 'json') {
    const [name] = names
    const values = unique(rows.flatMap(([value]) => (value === null ? [] : [copiedLiteral(value, columns[0])])))
    const terms =
      values.length === 0 ? [] : values.length === 1 ? [`${name} = ${values[0]}`] : [`${name} IN (${values.join(', ')})`]
    if (rows.some(([value]) => value === null)) terms.push(`${name} IS NULL`)
    return `WHERE ${terms.join(' OR ')}`
  }

  const conditions = unique(
    rows.map((row) =>
      row
        .map((value, at) =>
          value === null ? `${names[at]} IS NULL` : `${names[at]} = ${comparable(copiedLiteral(value, columns[at]), columns[at])}`,
        )
        .join(' AND '),
    ),
  )
  if (conditions.length === 1) return `WHERE ${conditions[0]}`
  return `WHERE ${conditions.map((condition) => (columns.length > 1 ? `(${condition})` : condition)).join('\n   OR ')}`
}

/** One piece of a statement, as far as finding a name in it needs. */
interface Token {
  /**
   * A bare word, a name in backticks, text in double quotes (which is a name
   * too under ANSI_QUOTES), a string in single quotes, or any other character.
   */
  kind: 'word' | 'name' | 'text' | 'string' | 'symbol'
  /** A word or symbol as written. A quoted name or string without its quotes. */
  text: string
}

const WORD = /[\w$\u0080-\uffff]+/y

/**
 * Takes a statement apart into words, quoted things and single characters.
 * Comments and white space are left out, except that what a `/*! ... *\/`
 * comment holds is kept: the server runs it. With `executable` false, such a
 * comment is left out too, as a server older than the version it names leaves it.
 * With a version number, as a server of that version reads it: only a comment
 * that names that version, an older one or none is kept.
 */
export function tokenize(sql: string, mode: SqlMode, executable: boolean | number = true): Token[] {
  const found: Token[] = []
  let at = 0
  while (at < sql.length) {
    const char = sql[at]
    if (/\s/.test(char)) {
      at += 1
    } else if (char === '#' || (sql.startsWith('--', at) && (at + 2 === sql.length || /\s/.test(sql[at + 2])))) {
      const end = sql.indexOf('\n', at)
      at = end < 0 ? sql.length : end + 1
    } else if (
      sql.startsWith('/*!', at) &&
      (executable === true || (executable !== false && versionNamed(sql, at) <= executable))
    ) {
      // Only the marker and the version number go. The end of the comment goes below.
      at += 3
      while (/\d/.test(sql[at] ?? '')) at += 1
    } else if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2)
      at = end < 0 ? sql.length : end + 2
    } else if (sql.startsWith('*/', at)) {
      at += 2
    } else if (char === "'" || char === '"' || char === '`') {
      let text = ''
      let end = at + 1
      for (; end < sql.length; end++) {
        const next = sql[end]
        if (next === '\\' && char !== '`' && mode.backslashEscapes) {
          text += sql[end + 1] ?? ''
          end += 1
        } else if (next === char) {
          // Written twice, the quote is part of what it quotes.
          if (sql[end + 1] !== char) break
          text += char
          end += 1
        } else {
          text += next
        }
      }
      found.push({ kind: char === '`' ? 'name' : char === '"' ? 'text' : 'string', text })
      at = end + 1
    } else {
      WORD.lastIndex = at
      const word = WORD.exec(sql)
      if (word) {
        found.push({ kind: 'word', text: word[0] })
        at += word[0].length
      } else {
        found.push({ kind: 'symbol', text: char })
        at += 1
      }
    }
  }
  return found
}

const VERSION = /\d*/y

/** The version the `/*!` comment at `at` names, such as 80000 for 8.0.0. 0 when it names none: every server runs it. */
function versionNamed(sql: string, at: number): number {
  VERSION.lastIndex = at + 3
  return Number(VERSION.exec(sql)?.[0] || 0)
}

/**
 * True when a statement gives the name of a table to something else: a
 * subquery in brackets, or a WITH clause. The server then reports what that
 * returns as columns of the table, under whatever names it gave them, so
 * `SELECT ref AS id ...` passes for the table's `id`. Nothing the server says
 * about such a result tells it from the table read directly; only the statement does.
 */
export function givesNameAway(sql: string, name: string): boolean {
  const wanted = name.toLowerCase()
  // Read both ways a session may read a string: a quote that only one of them closes could hide the name.
  return [true, false].some((backslashEscapes) => {
    const list = tokenize(sql, { backslashEscapes })
    const symbol = (at: number, text: string) => list[at]?.kind === 'symbol' && list[at].text === text
    const word = (at: number, text: string) => list[at]?.kind === 'word' && list[at].text.toUpperCase() === text
    /** Where the bracket opened at `at` closes, or past the end if it never does. */
    const closing = (at: number) => {
      let depth = 0
      for (let index = at; index < list.length; index++) {
        if (symbol(index, '(')) depth += 1
        else if (symbol(index, ')') && --depth === 0) return index
      }
      return list.length
    }

    return list.some((token, at) => {
      if (token.kind === 'symbol' || token.kind === 'string' || token.text.toLowerCase() !== wanted) return false
      // `shop.people` is the table, and `people.id` one of its columns.
      if (symbol(at - 1, '.') || symbol(at + 1, '.')) return false
      // (subquery) people, and (subquery) AS people
      if (symbol(at - 1, ')') || (word(at - 1, 'AS') && symbol(at - 2, ')'))) return true
      // WITH people AS (subquery)
      if (word(at + 1, 'AS') && symbol(at + 2, '(')) return true
      // WITH people (id, name) AS (subquery)
      if (symbol(at + 1, '(')) {
        const end = closing(at + 1)
        return word(end + 1, 'AS') && symbol(end + 2, '(')
      }
      return false
    })
  })
}

/**
 * True for a SELECT that writes its rows to a file on the server instead of
 * returning them. The limit on rows returned applies to such a statement too,
 * and would cut the file short without anything saying so.
 */
export function writesFile(sql: string): boolean {
  // Nearly no statement has the word at all, and a long one is not worth taking apart to find that out.
  // Only the one word is looked for: a comment may stand between INTO and it, and the tokens leave that out.
  if (!/outfile|dumpfile/i.test(sql)) return false
  // Read both ways a session may read a string. Wrongly taken for one, a statement only loses its row limit.
  return [true, false].some((backslashEscapes) => {
    const list = tokenize(sql, { backslashEscapes })
    return list.some(
      (token, at) =>
        token.kind === 'word' &&
        token.text.toUpperCase() === 'INTO' &&
        list[at + 1]?.kind === 'word' &&
        /^(OUTFILE|DUMPFILE)$/i.test(list[at + 1].text),
    )
  })
}

/** True for a statement `editStatements` writes. A save runs nothing else. */
export function isEditStatement(sql: string): boolean {
  return /^(?:UPDATE|DELETE FROM|INSERT INTO) `/.test(sql)
}

/** True for one that adds a row. */
export function isInsert(sql: string): boolean {
  return sql.startsWith('INSERT INTO ')
}

const LEADING_SPACE_AND_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/

/**
 * Every way the server may read a statement: a quote that only one way of
 * reading strings closes could hide a word, and a server older than the
 * version a `/*!` comment names leaves out what the comment holds. Comments
 * that name different versions are read as each of those servers reads them:
 * one between two versions runs the older comment and leaves out the newer.
 */
function readings(sql: string): Token[][] {
  const servers: (boolean | number)[] = [false]
  for (const comment of sql.matchAll(/\/\*!/g)) {
    const version = versionNamed(sql, comment.index)
    if (!servers.includes(version)) servers.push(version)
  }
  return [true, false].flatMap((backslashEscapes) =>
    servers.map((server) => tokenize(sql, { backslashEscapes }, server)),
  )
}

/** Finds things in a list of tokens. */
function tokenTests(list: Token[]) {
  const symbol = (at: number, text: string) => list[at]?.kind === 'symbol' && list[at].text === text
  const word = (at: number, ...texts: string[]) => list[at]?.kind === 'word' && texts.includes(list[at].text.toUpperCase())
  /** Where the bracket opened at `at` closes, or past the end if it never does. */
  const closing = (at: number) => {
    let depth = 0
    for (let index = at; index < list.length; index++) {
      if (symbol(index, '(')) depth += 1
      else if (symbol(index, ')') && --depth === 0) return index
    }
    return list.length
  }
  return { symbol, word, closing }
}

/**
 * Where the main part of a statement starts: past a WITH clause, which can
 * come before an UPDATE or a DELETE as well as a SELECT. -1 when the WITH
 * clause does not end the way one does.
 */
function mainPart(list: Token[]): number {
  const { symbol, word, closing } = tokenTests(list)
  let at = 0
  while (symbol(at, '(')) at += 1
  if (!word(at, 'WITH')) return 0
  at += word(at + 1, 'RECURSIVE') ? 2 : 1
  for (;;) {
    // name, name (columns), each AS (query), with commas between
    at += 1
    if (symbol(at, '(')) at = closing(at) + 1
    if (!word(at, 'AS') || !symbol(at + 1, '(')) return -1
    at = closing(at + 1) + 1
    if (!symbol(at, ',')) return at
    at += 1
  }
}

/**
 * True when a query does something besides return rows that would happen again
 * if it ran again: puts values in variables or a file, takes or lets go of a
 * named lock, or sets the value LAST_INSERT_ID() returns. A function of the
 * database's own that writes cannot be told from one that does not.
 */
function hasSideEffects(list: Token[]): boolean {
  const { symbol, word } = tokenTests(list)
  return list.some(
    (_, at) =>
      word(at, 'INTO') ||
      (symbol(at, ':') && symbol(at + 1, '=')) ||
      (word(at, 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS') && symbol(at + 1, '(')) ||
      (word(at, 'LAST_INSERT_ID') && symbol(at + 1, '(') && !symbol(at + 2, ')')),
  )
}

/**
 * True for a statement that only reads: one it is safe to run again, to show
 * what a save stored or another page of its rows. A SELECT, TABLE or WITH ...
 * SELECT, in brackets or not, that does nothing else as it reads.
 */
export function isQuery(sql: string): boolean {
  // Most statements are told apart by their first word, before anything is taken apart.
  const start = LEADING_SPACE_AND_COMMENTS.exec(sql)?.[0].length ?? 0
  if (!/^(?:\(|(?:select|table|with)\b)/i.test(sql.slice(start))) return false
  return readings(sql).every((list) => {
    const { symbol, word } = tokenTests(list)
    let at = mainPart(list)
    if (at < 0) return false
    while (symbol(at, '(')) at += 1
    return word(at, 'SELECT', 'TABLE') && !hasSideEffects(list)
  })
}

/** True for a query that locks the rows it reads, until its transaction ends. */
export function locksRows(sql: string): boolean {
  if (!/\b(?:for|lock)\b/i.test(sql)) return false
  return readings(sql).some((list) => {
    const { word } = tokenTests(list)
    return list.some(
      (_, at) =>
        (word(at, 'FOR') && word(at + 1, 'UPDATE', 'SHARE')) ||
        (word(at, 'LOCK') && word(at + 1, 'IN') && word(at + 2, 'SHARE') && word(at + 3, 'MODE')),
    )
  })
}

/** Said of a statement that could make a read-only session able to write. */
const LIFTS_READ_ONLY = 'This connection is read-only, and this statement could turn that off.'
/** Said of a statement that changes how the server runs, for every connection. */
const CHANGES_SETTINGS = "This connection is read-only, and this statement changes the server's settings."
/** The first words of statements that act on the server itself, which a read-only transaction does not stop. */
const SERVER_STATEMENTS = new Set(['BINLOG', 'CHANGE', 'CLONE', 'FLUSH', 'KILL', 'PURGE', 'RESET', 'RESTART', 'SHUTDOWN'])
/** What START and STOP start and stop, when it is replication. */
const REPLICATION = ['REPLICA', 'SLAVE', 'GROUP_REPLICATION']
/** The scopes of a setting that reach past this session. */
const SERVER_SCOPES = ['GLOBAL', 'PERSIST', 'PERSIST_ONLY']
/** The settings that say whether a session's transactions may write. */
const ACCESS_MODE = new Set(['TRANSACTION_READ_ONLY', 'TX_READ_ONLY'])

/**
 * Why a session that was opened read-only must not run a statement, in a
 * sentence fit to show a person as-is. Null when it may: the server itself
 * refuses whatever would write to a table, change what the database holds or
 * change an account. This is what it lets through all the same: a statement
 * that turns the read-only mode off, for the session or for one transaction; a
 * prepared statement, whose text is read only when it runs; a change to the
 * server's settings; administering the server, such as KILL, FLUSH or
 * replication; and writing a file on the server.
 */
export function readOnlyRefusal(sql: string): string | null {
  for (const list of readings(sql)) {
    const { symbol, word } = tokenTests(list)
    const first = list[0]?.kind === 'word' ? list[0].text.toUpperCase() : ''
    /** True when READ WRITE is among the characteristics of a transaction the statement starts or sets. */
    const readWrite = () => list.some((_, at) => word(at, 'READ') && word(at + 1, 'WRITE'))

    if (first === 'START' && word(1, 'TRANSACTION') && readWrite()) return LIFTS_READ_ONLY
    if (first === 'PREPARE') {
      return (
        'This connection is read-only, and a prepared statement is only read when it runs, so it could change ' +
        'the database or turn read-only off unseen.'
      )
    }
    const what =
      (first === 'START' || first === 'STOP') && word(1, ...REPLICATION)
        ? `${first} ${list[1].text.toUpperCase()}`
        : first === 'LOCK' && word(1, 'INSTANCE')
          ? 'LOCK INSTANCE'
          : SERVER_STATEMENTS.has(first)
            ? first
            : null
    if (what) return `This connection is read-only, and ${what} acts on the server itself.`
    if (first !== 'SET') continue

    // SET [GLOBAL | SESSION | ...] TRANSACTION characteristic, ...
    const scope = word(1, ...SERVER_SCOPES, 'SESSION', 'LOCAL') ? 2 : 1
    if (word(scope, 'TRANSACTION')) {
      if (word(1, ...SERVER_SCOPES)) return CHANGES_SETTINGS
      if (readWrite()) return LIFTS_READ_ONLY
      continue
    }
    // Setting whether transactions may write, at any scope and in any form: `SESSION transaction_read_only = 0`,
    // `@@transaction_read_only := 0`, and MariaDB's `SET STATEMENT transaction_read_only = 0 FOR ...`. The name
    // may be in double quotes too, which ANSI_QUOTES makes a name, and which the session can turn on unseen.
    const setsAccessMode = list.some(
      (token, at) =>
        (token.kind === 'word' || token.kind === 'name' || token.kind === 'text') &&
        ACCESS_MODE.has(token.text.toUpperCase()) &&
        (symbol(at + 1, '=') || (symbol(at + 1, ':') && symbol(at + 2, '='))),
    )
    if (setsAccessMode) return LIFTS_READ_ONLY
    // Assignments are separated by commas outside brackets. One that names a scope past the session changes the
    // server: `GLOBAL max_connections = 10`, `@@PERSIST.max_connections = 10`.
    let depth = 0
    for (let at = 1; at < list.length; at++) {
      if (symbol(at, '(')) depth += 1
      else if (symbol(at, ')')) depth -= 1
      const starts = at === 1 || (depth === 0 && symbol(at - 1, ','))
      if (!starts) continue
      if (word(at, ...SERVER_SCOPES)) return CHANGES_SETTINGS
      if (symbol(at, '@') && symbol(at + 1, '@') && word(at + 2, ...SERVER_SCOPES) && symbol(at + 3, '.')) {
        return CHANGES_SETTINGS
      }
    }
  }
  return writesFile(sql) ? 'This connection is read-only, and this statement writes a file on the server.' : null
}

/** A statement without the space and the semicolons after it, ready to have something put after it or around it. */
export function statementBody(sql: string): string {
  return sql.replace(/[\s;]+$/, '')
}

/**
 * A query with a LIMIT after it that has the server pass over `offset` rows
 * and return at most `count`, so that a later page of a large result is not
 * sent in full only to be read past. Null when a LIMIT cannot simply go at the
 * end: the query has one of its own, has a clause that must come after it,
 * such as FOR UPDATE, or puts its rows somewhere with INTO. Also when the whole
 * query is in brackets: the server takes a LIMIT after them in place of one
 * inside, and the page would hold rows the query never returns. Such a query
 * is paged by reading past the rows before the page instead.
 */
export function pagedQuery(sql: string, offset: number, count: number): string | null {
  if (!isQuery(sql)) return null
  const body = statementBody(sql)
  // A comment that is never closed would take in the LIMIT too.
  if (/\/\*(?![\s\S]*\*\/)/.test(body)) return null
  const plain = readings(body).every((list) => {
    const { symbol, closing } = tokenTests(list)
    const main = mainPart(list)
    const whole = (at: number) => symbol(at, '(') && closing(at) === list.length - 1
    if (main < 0 || whole(0) || whole(main)) return false
    let depth = 0
    for (const token of list) {
      if (token.kind === 'symbol') {
        if (token.text === '(') depth += 1
        else if (token.text === ')') depth -= 1
        // A second statement, which the LIMIT would end up on.
        else if (token.text === ';') return false
      } else if (depth === 0 && token.kind === 'word' && /^(?:LIMIT|INTO|FOR|LOCK|PROCEDURE)$/i.test(token.text)) {
        return false
      }
    }
    return depth === 0
  })
  // On a line of its own, so that a comment at the end of the query ends before it.
  return plain ? `${body}\nLIMIT ${Math.floor(offset)}, ${Math.floor(count)}` : null
}

/** A value worked out without reading a row. SQL's NULL is null. */
type Constant = number | string | null

/** How MySQL reads a value as a condition: true, false, or NULL, which is neither. Undefined when it is not a constant. */
function truth(value: Constant | undefined): boolean | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value === 'number') return value !== 0
  // Text is read as the number it starts with, and as 0 when it starts with none.
  const number = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(value)
  return number ? Number(number[0]) !== 0 : false
}

function fromTruth(value: boolean | null | undefined): Constant | undefined {
  return value === undefined || value === null ? value : value ? 1 : 0
}

/** Compares two constants as MySQL would, where that does not depend on anything but them. */
function compare(left: Constant | undefined, operator: string, right: Constant | undefined): Constant | undefined {
  if (left === undefined || right === undefined) return undefined
  if (left === null || right === null) return operator === '<=>' ? fromTruth(left === right) : null
  if (typeof left !== typeof right) return undefined
  if (typeof left === 'string') {
    // How text compares depends on its collation. Only the same text is sure to be equal.
    if (left !== right) return undefined
    return fromTruth(['=', '<=>', '<=', '>='].includes(operator))
  }
  const [l, r] = [left, right as number]
  const holds: Record<string, boolean> = {
    '=': l === r,
    '<=>': l === r,
    '<>': l !== r,
    '!=': l !== r,
    '<': l < r,
    '>': l > r,
    '<=': l <= r,
    '>=': l >= r,
  }
  return fromTruth(holds[operator])
}

/** AND as SQL reads it: false when either side is, else NULL when either side is NULL. */
function both(a: boolean | null | undefined, b: boolean | null | undefined): boolean | null | undefined {
  if (a === false || b === false) return false
  if (a === undefined || b === undefined) return undefined
  return a === null || b === null ? null : true
}

/** OR as SQL reads it: true when either side is, else NULL when either side is NULL. */
function either(a: boolean | null | undefined, b: boolean | null | undefined): boolean | null | undefined {
  if (a === true || b === true) return true
  if (a === undefined || b === undefined) return undefined
  return a === null || b === null ? null : false
}

const COMPARISONS = ['<=>', '<>', '!=', '<=', '>=', '=', '<', '>']

/**
 * The value of an expression that is made only of constants, such as `1`,
 * `TRUE`, `1 = 1` or `'a' = 'a'`, joined by AND, OR, XOR and NOT. Undefined
 * for anything that reads a column, calls a function or is not understood
 * here: such an expression is taken to depend on the row. An OR is true when
 * one side is, whatever the other side is.
 */
function constantOf(list: Token[]): Constant | undefined {
  const { closing } = tokenTests(list)
  let at = 0
  const symbol = (text: string, ahead = 0) => list[at + ahead]?.kind === 'symbol' && list[at + ahead].text === text
  const word = (...texts: string[]) => list[at]?.kind === 'word' && texts.includes(list[at].text.toUpperCase())
  const wordAhead = (ahead: number, ...texts: string[]) =>
    list[at + ahead]?.kind === 'word' && texts.includes(list[at + ahead].text.toUpperCase())

  const negate = (value: Constant | undefined) => {
    const holds = truth(value)
    return holds === undefined || holds === null ? holds : fromTruth(!holds)
  }

  /** A name, `db`.`table`.`column` or less, which reads the row. */
  const pastName = () => {
    at += 1
    while (symbol('.') && list[at + 1] && list[at + 1].kind !== 'symbol' && list[at + 1].kind !== 'string') at += 2
  }

  const operand = (): Constant | undefined => {
    const token = list[at]
    if (!token) return undefined
    if (token.kind === 'string' || token.kind === 'text') {
      // Text in double quotes is text, unless ANSI_QUOTES makes it a name. Then it reads the row, but is
      // compared with itself all the same. Strings written one after the other are one string.
      let text = ''
      while (list[at]?.kind === 'string' || list[at]?.kind === 'text') text += list[at++].text
      return text
    }
    if (token.kind === 'name') {
      pastName()
      return undefined
    }
    if (token.kind === 'symbol') {
      at += 1
      if (token.text === '(') {
        const end = closing(at - 1)
        const inside = constantOf(list.slice(at, end))
        at = end + 1
        return inside
      }
      if (token.text === '-' || token.text === '+') {
        const value = operand()
        return typeof value === 'number' ? (token.text === '-' ? -value : value) : undefined
      }
      if (token.text === '!') return negate(operand())
      if (token.text === '.' && list[at]?.kind === 'word' && /^\d+$/.test(list[at].text)) return Number(`.${list[at++].text}`)
      if (token.text === '@') {
        // A variable, set by another statement, so not known here.
        if (symbol('@')) at += 1
        if (list[at] && list[at].kind !== 'symbol') pastName()
      }
      return undefined
    }
    const upper = token.text.toUpperCase()
    if (/^\d+(?:e\d+)?$/i.test(token.text)) {
      at += 1
      // 1.5 is three tokens: 1, the point and 5.
      if (symbol('.') && list[at + 1]?.kind === 'word' && /^\d*(?:e\d+)?$/i.test(list[at + 1].text)) {
        at += 2
        return Number(`${token.text}.${list[at - 1].text}`)
      }
      return Number(token.text)
    }
    if (upper === 'TRUE' || upper === 'FALSE' || upper === 'NULL') {
      at += 1
      return upper === 'TRUE' ? 1 : upper === 'FALSE' ? 0 : null
    }
    if (upper === 'CASE') {
      // Its branches may read the row. Passed over, down to its END.
      let depth = 0
      for (; at < list.length; at++) {
        if (wordAhead(0, 'CASE')) depth += 1
        else if (wordAhead(0, 'END') && --depth === 0) break
      }
      at += 1
      return undefined
    }
    if (symbol('(', 1)) {
      // A function, or EXISTS, which may read the row and may not give the same answer twice.
      at = closing(at + 1) + 1
      return undefined
    }
    if (list[at + 1]?.kind === 'string') {
      // A string with something before it that says how to read it: _utf8mb4'a', X'0A', DATE '2026-01-01'.
      at += 2
      return undefined
    }
    pastName()
    return undefined
  }

  /** Arithmetic and bits bind tighter than a comparison. None of it is worked out here. */
  const term = (): Constant | undefined => {
    let value = operand()
    for (;;) {
      if ((symbol('|') && symbol('|', 1)) || (symbol('&') && symbol('&', 1))) return value
      if (symbol('-') && symbol('>', 1)) at += symbol('>', 2) ? 3 : 2
      else if ((symbol('<') && symbol('<', 1)) || (symbol('>') && symbol('>', 1))) at += 2
      else if (['+', '-', '*', '/', '%', '^', '|', '&'].some((char) => symbol(char)) || word('DIV', 'MOD')) at += 1
      else return value
      operand()
      value = undefined
    }
  }

  const comparison = (): Constant | undefined => {
    let left = term()
    for (;;) {
      const operator = COMPARISONS.find((each) => [...each].every((char, index) => symbol(char, index)))
      if (operator) {
        at += operator.length
        left = compare(left, operator, term())
        continue
      }
      if (word('IS')) {
        at += 1
        const not = word('NOT')
        if (not) at += 1
        const holds = truth(left)
        let result: boolean | undefined
        if (word('NULL')) result = left === undefined ? undefined : left === null
        else if (word('TRUE')) result = holds === undefined ? undefined : holds === true
        else if (word('FALSE')) result = holds === undefined ? undefined : holds === false
        else if (word('UNKNOWN')) result = holds === undefined ? undefined : holds === null
        else return undefined
        at += 1
        left = result === undefined ? undefined : fromTruth(not ? !result : result)
        continue
      }
      // The rest of what compares is not worked out here: [NOT] LIKE, IN, BETWEEN, REGEXP, SOUNDS LIKE, MEMBER OF.
      const not = wordAhead(0, 'NOT') ? 1 : 0
      if (wordAhead(not, 'LIKE', 'REGEXP', 'RLIKE', 'IN')) {
        at += not + 1
        term()
        if (word('ESCAPE')) {
          at += 1
          term()
        }
      } else if (wordAhead(not, 'BETWEEN')) {
        at += not + 1
        term()
        if (word('AND')) at += 1
        term()
      } else if (word('SOUNDS') && wordAhead(1, 'LIKE')) {
        at += 2
        term()
      } else if (word('MEMBER') && wordAhead(1, 'OF')) {
        at += 2
        term()
      } else {
        return left
      }
      left = undefined
    }
  }

  const not = (): Constant | undefined => {
    if (!word('NOT')) return comparison()
    at += 1
    return negate(not())
  }

  const and = (): Constant | undefined => {
    let left = not()
    while (word('AND') || (symbol('&') && symbol('&', 1))) {
      at += word('AND') ? 1 : 2
      left = fromTruth(both(truth(left), truth(not())))
    }
    return left
  }

  const xor = (): Constant | undefined => {
    let left = and()
    while (word('XOR')) {
      at += 1
      const [a, b] = [truth(left), truth(and())]
      left = fromTruth(a === undefined || b === undefined ? undefined : a === null || b === null ? null : a !== b)
    }
    return left
  }

  const or = (): Constant | undefined => {
    let left = xor()
    while (word('OR') || (symbol('|') && symbol('|', 1))) {
      at += word('OR') ? 1 : 2
      left = fromTruth(either(truth(left), truth(xor())))
    }
    return left
  }

  const value = or()
  // Anything left over was not understood, and may change the meaning of what was.
  return at === list.length ? value : undefined
}

/** A table in the table references of a statement, and the name it goes by there: its alias, or its own name. */
interface Reference {
  /** As the statement names it, without quotes: `shop.orders`, or `orders`. */
  name: string
  alias: string
}

/** Words that can follow a table in a list of table references and are not its alias. */
const NOT_ALIASES = new Set([
  'JOIN',
  'INNER',
  'CROSS',
  'LEFT',
  'RIGHT',
  'NATURAL',
  'OUTER',
  'STRAIGHT_JOIN',
  'ON',
  'USING',
  'SET',
  'WHERE',
  'PARTITION',
  'USE',
  'IGNORE',
  'FORCE',
  'ORDER',
  'LIMIT',
  'FROM',
])

/** A name written in one part or more, `shop`.`orders` or orders, that starts at `at`. */
function qualifiedName(list: Token[], at: number): { name: string; end: number } | null {
  const isPart = (index: number) => list[index] !== undefined && list[index].kind !== 'symbol' && list[index].kind !== 'string'
  if (!isPart(at)) return null
  const parts = [list[at].text]
  let end = at + 1
  while (list[end]?.kind === 'symbol' && list[end].text === '.' && isPart(end + 1)) {
    parts.push(list[end + 1].text)
    end += 2
  }
  return { name: parts.join('.'), end }
}

/** The tables in table references, as they follow UPDATE or FROM, from `from` up to `to`. A subquery is no table. */
function tableReferences(list: Token[], from: number, to: number): Reference[] {
  const { symbol, word, closing } = tokenTests(list)
  const found: Reference[] = []
  // True where a table can start: at the start, after a comma, and after a JOIN.
  let expected = true
  let at = from
  while (at < to) {
    if (symbol(at, '(')) {
      let first = at
      while (symbol(first, '(')) first += 1
      if (expected && !word(first, 'SELECT', 'WITH', 'TABLE', 'VALUES')) {
        // Brackets that only group joined tables.
        at += 1
        continue
      }
      // A subquery, a condition or a list of columns.
      at = closing(at) + 1
      expected = false
      continue
    }
    const named = expected ? qualifiedName(list, at) : null
    if (named && !word(at, 'LATERAL')) {
      at = named.end
      let alias = named.name.split('.').at(-1)!
      if (word(at, 'AS')) at += 1
      const next = list[at]
      const keyword = next?.kind === 'word' && NOT_ALIASES.has(next.text.toUpperCase())
      if (next && next.kind !== 'symbol' && next.kind !== 'string' && !keyword) {
        alias = next.text
        at += 1
      }
      found.push({ name: named.name, alias })
      expected = false
      continue
    }
    // An index hint can say FOR JOIN. No table follows that.
    expected = symbol(at, ',') || (word(at, 'JOIN', 'STRAIGHT_JOIN') && !word(at - 1, 'FOR'))
    at += 1
  }
  return found
}

/** The table a name in a statement stands for: one of its references, by alias or by name. */
function referredTo(references: Reference[], name: string): string {
  const wanted = name.toLowerCase()
  const found =
    references.find((each) => each.alias.toLowerCase() === wanted) ??
    references.find((each) => each.name.toLowerCase() === wanted)
  return found?.name ?? name
}

/** Where in a statement the first of `words` is from `from` on, outside brackets, or -1. */
function firstOutsideBrackets(list: Token[], from: number, ...words: string[]): number {
  const { symbol, word } = tokenTests(list)
  let depth = 0
  for (let at = from; at < list.length; at++) {
    if (symbol(at, '(')) depth += 1
    else if (symbol(at, ')')) depth -= 1
    else if (depth === 0 && word(at, ...words)) return at
  }
  return -1
}

/** What `changesEveryRow` finds in one reading of a statement. */
function everyRowIn(all: Token[]): EveryRowChange | null {
  let list = all
  // EXPLAIN ANALYZE runs the statement it explains, a multi-table UPDATE or DELETE among them.
  const explain = tokenTests(all)
  if (explain.word(0, 'EXPLAIN', 'DESCRIBE', 'DESC') && explain.word(1, 'ANALYZE')) {
    list = all.slice(explain.word(2, 'FORMAT') ? 5 : 2)
  }
  const { symbol, word, closing } = tokenTests(list)
  let at = mainPart(list)
  if (at < 0) return null

  if (word(at, 'TRUNCATE')) {
    at += word(at + 1, 'TABLE') ? 2 : 1
    const named = qualifiedName(list, at)
    if (!named) return null
    return {
      tables: [named.name],
      deletes: true,
      whole: true,
      reason: 'TRUNCATE empties the table at once, and cannot be rolled back.',
    }
  }

  const deletes = word(at, 'DELETE')
  if (!deletes && !word(at, 'UPDATE')) return null
  at += 1
  while (word(at, 'LOW_PRIORITY', 'QUICK', 'IGNORE')) at += 1

  /** The names of the tables a multi-table DELETE deletes from, as it lists them: `a`, `shop.b`, `c.*`. */
  const targetsBetween = (from: number, to: number): string[] => {
    const names: string[] = []
    for (let index = from; index < to; index++) {
      const named = qualifiedName(list, index)
      if (!named) continue
      names.push(named.name)
      index = named.end
      if (symbol(index, '.') && symbol(index + 1, '*')) index += 1
    }
    return names
  }

  let references: Reference[]
  /** Names of the tables whose rows change. Each is a table, an alias or a name a reference goes by. */
  let targets: string[]
  /** Where what follows the tables starts: SET, WHERE, ORDER BY or LIMIT. */
  let after: number
  if (deletes) {
    const from = word(at, 'FROM') ? at : firstOutsideBrackets(list, at, 'FROM')
    if (from < 0) return null
    const using = from === at ? firstOutsideBrackets(list, from + 1, 'USING', 'WHERE') : -1
    const start = using >= 0 && word(using, 'USING') ? using + 1 : from + 1
    after = firstOutsideBrackets(list, start, 'WHERE', 'ORDER', 'LIMIT')
    references = tableReferences(list, start, after < 0 ? list.length : after)
    // DELETE a FROM a JOIN b, and DELETE FROM a USING a JOIN b, name the tables they delete from first.
    if (from > at) targets = targetsBetween(at, from)
    else if (start > from + 1) targets = targetsBetween(from + 1, start - 1)
    else targets = references.map((each) => each.name)
  } else {
    after = firstOutsideBrackets(list, at, 'SET')
    if (after < 0) return null
    references = tableReferences(list, at, after)
    // With several tables, the ones whose columns SET names are the ones that change. A column named
    // without its table could be in any of them.
    const assigned: string[] = []
    let start = after + 1
    for (let index = start; index < list.length; index++) {
      if (index === start) {
        const named = qualifiedName(list, index)
        assigned.push(named && named.name.includes('.') ? named.name.slice(0, named.name.lastIndexOf('.')) : '')
      }
      if (symbol(index, '(')) index = closing(index)
      else if (symbol(index, ',')) start = index + 1
      else if (word(index, 'WHERE', 'ORDER', 'LIMIT')) break
    }
    targets = references.length > 1 && !assigned.includes('') ? assigned : references.map((each) => each.name)
  }
  if (references.length === 0) return null

  const several = references.length > 1
  const where = firstOutsideBrackets(list, after < 0 ? at : after, 'WHERE')
  const limited = !several && firstOutsideBrackets(list, after < 0 ? at : after, 'LIMIT') >= 0
  let reason: string
  if (where < 0) {
    reason = several
      ? 'It has no WHERE, so it reaches every row the join finds.'
      : limited
        ? 'It has no WHERE, only a LIMIT on how many rows.'
        : 'It has no WHERE.'
  } else {
    const end = firstOutsideBrackets(list, where + 1, 'ORDER', 'LIMIT')
    if (truth(constantOf(list.slice(where + 1, end < 0 ? list.length : end))) !== true) return null
    reason = several
      ? 'Its WHERE holds for every row the join finds.'
      : limited
        ? 'Its WHERE holds for every row, and only a LIMIT says how many.'
        : 'Its WHERE holds for every row.'
  }
  const tables = [...new Set(targets.map((name) => referredTo(references, name)))]
  return { tables, deletes, whole: !several && !limited, reason }
}

/**
 * What an UPDATE or DELETE changes when nothing in it narrows down the rows:
 * it has no WHERE, or one that holds for every row, such as WHERE 1 or
 * WHERE TRUE. A TRUNCATE too. Null for any other statement.
 *
 * The statement is read every way the server may read it, and found to reach
 * every row if any of them does: a quote that only one way of reading strings
 * closes could hide a WHERE, and so could a `/*!` comment for a newer server.
 */
export function changesEveryRow(sql: string): EveryRowChange | null {
  // Nearly no statement has one of these words, and a long one is not worth taking apart to find that out.
  if (!/update|delete|truncate/i.test(sql)) return null
  for (const list of readings(sql)) {
    const found = everyRowIn(list)
    if (found) return found
  }
  return null
}

/**
 * The words that come with a password: IDENTIFIED, as in `CREATE USER`, `ALTER USER`,
 * `GRANT` before 8.0 and `CLONE INSTANCE`; PASSWORD, as in `SET PASSWORD`, `START REPLICA`,
 * `CREATE SERVER` and the old `PASSWORD()` function; and a word that ends in _PASSWORD,
 * as in `CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD`.
 */
const PASSWORD_WORD = /^(?:identified|password)$|_password$/i

/**
 * True for a statement that may carry a password, the way the MySQL client's own
 * history leaves out lines that match `*IDENTIFIED*` and `*PASSWORD*`, but only
 * where the statement itself has the word: a string or a comment that holds it does
 * not count. A name counts, in backticks or not, since `UPDATE users SET password = '...'`
 * carries one too, and so does text in double quotes, which is a name under ANSI_QUOTES.
 *
 * The statement is read every way the server may read it, and carries one if any of
 * them finds it: a quote that only one way of reading strings closes could hide the word.
 */
export function carriesPassword(sql: string): boolean {
  // Nearly no statement has either word at all, and a long one is not worth taking apart to find that out.
  if (!/identified|password/i.test(sql)) return false
  return readings(sql).some((list) =>
    list.some((token) => token.kind !== 'string' && token.kind !== 'symbol' && PASSWORD_WORD.test(token.text)),
  )
}

/**
 * The stretches of a statement that are code, as [from, to) pairs: everything
 * but strings, quoted names and comments, as a session reads them under
 * `mode`. What a `/*!` comment holds is code too, since the server runs it.
 */
function codeStretches(sql: string, mode: SqlMode): [number, number][] {
  const stretches: [number, number][] = []
  let start = 0
  let at = 0
  /** True inside a `/*!` comment, which a `*\/` ends. */
  let executable = false
  const close = (end: number, next: number) => {
    if (end > start) stretches.push([start, end])
    start = next
    at = next
  }
  while (at < sql.length) {
    const char = sql[at]
    if (char === "'" || char === '"' || char === '`') {
      let end = at + 1
      for (; end < sql.length; end++) {
        // A backslash keeps the next character from ending a string, unless the session takes it literally.
        if (sql[end] === '\\' && char !== '`' && mode.backslashEscapes) end += 1
        else if (sql[end] === char) {
          // Written twice, the quote is part of what it quotes.
          if (sql[end + 1] !== char) break
          end += 1
        }
      }
      close(at, Math.min(end + 1, sql.length))
    } else if (char === '#' || (sql.startsWith('--', at) && (at + 2 === sql.length || /\s/.test(sql[at + 2])))) {
      const end = sql.indexOf('\n', at)
      close(at, end < 0 ? sql.length : end)
    } else if (sql.startsWith('/*!', at)) {
      let end = at + 3
      while (/\d/.test(sql[end] ?? '')) end += 1
      close(at, end)
      executable = true
    } else if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2)
      close(at, end < 0 ? sql.length : end + 2)
    } else if (executable && sql.startsWith('*/', at)) {
      close(at, at + 2)
      executable = false
    } else {
      at += 1
    }
  }
  close(sql.length, sql.length)
  return stretches
}

/** A parameter written into a statement, such as `${customer}`, and where it is. */
export interface ParameterPlace {
  name: string
  from: number
  to: number
}

const PARAMETER = /\$\{([\p{L}\p{N}_]+)\}/gu

/**
 * The parameters in a statement, in order: `${` and a name of letters, digits
 * and underscores, then `}`. Outside a string, a quoted name or a comment, `${`
 * starts nothing MySQL reads, so a parameter cannot be mistaken for SQL. Inside
 * one it is text, and stays as it is.
 */
export function parameterPlaces(sql: string, mode: SqlMode): ParameterPlace[] {
  if (!sql.includes('${')) return []
  const places: ParameterPlace[] = []
  for (const [from, to] of codeStretches(sql, mode)) {
    for (const found of sql.slice(from, to).matchAll(PARAMETER)) {
      places.push({ name: found[1], from: from + found.index, to: from + found.index + found[0].length })
    }
  }
  return places
}

/** The names of the parameters in statements, each once, in the order they first appear. */
export function parameterNames(statements: string[], mode: SqlMode): string[] {
  return [...new Set(statements.flatMap((sql) => parameterPlaces(sql, mode).map(({ name }) => name)))]
}

/**
 * A value for a parameter, written the way MySQL reads it. With `sure` false,
 * the session may no longer read a backslash the way `mode` says.
 */
function parameterValue(name: string, value: ParameterValue | undefined, mode: SqlMode, sure: boolean): string {
  if (!value) throw new DriverError(`\`${name}\` has no value.`, 'NO_VALUE')
  if (value.kind === 'sql') return value.text
  // Without a backslash, text is written the same for either reading. With one, it depends on the reading.
  if (value.kind === 'text' && !sure && /[\\\0]/.test(value.text)) {
    throw new DriverError(
      `The value for \`${name}\` has a backslash, and a statement before it may change how the session reads one. Run that statement on its own first.`,
      'MODE_MAY_CHANGE',
    )
  }
  if (value.kind === 'text') return quoteString(value.text, mode)
  const text = value.text.trim()
  // Bare, so that a large integer is compared as one and not turned into a double first.
  if (NUMBER.test(text)) return text
  throw new DriverError(`“${value.text}” is not a number, and \`${name}\` is to be one.`, 'NOT_A_NUMBER')
}

/**
 * A statement with each of its parameters replaced by its value. A value is
 * not read again for parameters. With `sure` false, as for a statement after
 * one that may change `sql_mode`, text with a backslash is refused.
 */
export function fillParameters(sql: string, values: Record<string, ParameterValue>, mode: SqlMode, sure = true): string {
  let filled = ''
  let done = 0
  for (const { name, from, to } of parameterPlaces(sql, mode)) {
    filled +=
      sql.slice(done, from) + parameterValue(name, Object.hasOwn(values, name) ? values[name] : undefined, mode, sure)
    done = to
  }
  return filled + sql.slice(done)
}

/**
 * Statements run one after the other, with their parameters replaced by their
 * values. One that may change `sql_mode` may change how the session reads a
 * backslash in the statements after it, in a way that cannot be known before
 * it runs: `SET sql_mode = @saved`. Their text is only written where that does
 * not matter. A statement is read whole before it runs, so its own values are
 * written for the mode before it.
 */
export function fillBatchParameters(statements: string[], values: Record<string, ParameterValue>, mode: SqlMode): string[] {
  let sure = true
  return statements.map((sql) => {
    const filled = fillParameters(sql, values, mode, sure)
    // Wherever it is, a string to PREPARE included.
    if (/sql_mode/i.test(sql)) sure = false
    return filled
  })
}
