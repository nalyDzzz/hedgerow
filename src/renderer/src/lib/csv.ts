/**
 * Reading a file of comma-separated values, or values separated some other
 * way, to import it into a table: what its bytes say in an encoding, how it is
 * taken apart into rows, what its columns are called, and what type each one
 * could be in a new table. Nothing here knows about the dialog that shows it.
 */
import { looksLikeJson } from './format'

/** Encodings a file can be read in, as `TextDecoder` names them, the most common first. */
export const ENCODINGS: { id: string; label: string }[] = [
  { id: 'utf-8', label: 'UTF-8' },
  { id: 'utf-16le', label: 'UTF-16 LE' },
  { id: 'utf-16be', label: 'UTF-16 BE' },
  { id: 'windows-1252', label: 'Windows-1252 (Western European)' },
  { id: 'iso-8859-2', label: 'ISO-8859-2 (Central European)' },
  { id: 'windows-1251', label: 'Windows-1251 (Cyrillic)' },
  { id: 'iso-8859-7', label: 'ISO-8859-7 (Greek)' },
  { id: 'shift_jis', label: 'Shift JIS (Japanese)' },
  { id: 'gbk', label: 'GBK (Simplified Chinese)' },
  { id: 'big5', label: 'Big5 (Traditional Chinese)' },
  { id: 'euc-kr', label: 'EUC-KR (Korean)' },
]

/**
 * The encoding a file is most likely in: the one its byte order mark names,
 * else UTF-8 when every byte reads as UTF-8, else Windows-1252, which reads
 * any byte and is what a spreadsheet on Windows usually writes.
 */
export function guessEncoding(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return 'utf-8'
  } catch {
    return 'windows-1252'
  }
}

/** The bytes as text in an encoding, without a byte order mark. A byte that does not read in it becomes U+FFFD. */
export function decode(bytes: Uint8Array, encoding: string): string {
  return new TextDecoder(encoding).decode(bytes)
}

/** How a file's text is taken apart into rows and values. */
export interface CsvSettings {
  /** One character between values: `,`, `;`, a tab or `|`, say. */
  delimiter: string
  /** The character a value is put between when it holds the delimiter, a quote or a line break. Empty for none. */
  quote: string
  /**
   * The text that stands for NULL, in a value that is not quoted. Empty for an
   * empty value, as Hedgerow writes NULL in CSV: a quoted empty value, `""`, is then still empty text.
   */
  nullText: string
}

/** A file's text taken apart. */
export interface CsvRows {
  /** Each row's values, with NULL where the file has the text that stands for it. */
  rows: (string | null)[][]
  /** The line of the file each row starts on, counting from 1. A value with line breaks in it spans more. */
  lines: number[]
  /** The line on which a quoted value starts that the file never closes, if it has one. */
  unclosed?: number
}

/** How many lines a piece of text spans past its first: a line ends with CR LF, LF or CR. */
function lineBreaks(text: string): number {
  let count = 0
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (char === '\n' || (char === '\r' && text[at + 1] !== '\n')) count++
  }
  return count
}

/**
 * Takes text apart as RFC 4180 describes it, with any delimiter and quote: a
 * line break ends a row, except inside a quoted value, and a quote inside one
 * is written twice. A line with nothing on it is passed over, except in a
 * file of one column, where it is a row whose value is empty: that is how a
 * NULL is written there. What follows the last line break is never a row.
 * Characters after a value's closing quote are kept as part of it, as most
 * programs that read such files do.
 */
export function parseCsv(text: string, { delimiter, quote, nullText }: CsvSettings): CsvRows {
  const rows: (string | null)[][] = []
  const lines: number[] = []
  let unclosed: number | undefined
  /** Lines with nothing on them, by the place among the rows they would take. */
  const blanks: { at: number; line: number }[] = []
  let line = 1
  let at = 0
  let fields: (string | null)[] = []
  let rowLine = 1
  /** True while the row so far is a single empty value without quotes: a line with nothing on it. */
  let blank = true
  const end = text.length
  /** Where the value that starts at `from` ends: at the delimiter, a line break or the end of the text. */
  const valueEnd = (from: number) => {
    let to = from
    while (to < end) {
      const char = text[to]
      if (char === delimiter || char === '\n' || char === '\r') break
      to++
    }
    return to
  }

  for (;;) {
    let value: string
    let quoted = false
    if (quote !== '' && text[at] === quote) {
      quoted = true
      value = ''
      let from = at + 1
      for (;;) {
        const close = text.indexOf(quote, from)
        if (close === -1) {
          unclosed = rowLine
          value += text.slice(from)
          at = end
          break
        }
        value += text.slice(from, close)
        if (text[close + 1] === quote) {
          value += quote
          from = close + 2
          continue
        }
        const after = valueEnd(close + 1)
        value += text.slice(close + 1, after)
        at = after
        break
      }
      line += lineBreaks(value)
    } else {
      const to = valueEnd(at)
      value = text.slice(at, to)
      at = to
    }
    fields.push(!quoted && value === nullText ? null : value)
    if (quoted || value !== '' || fields.length > 1) blank = false

    if (at < end && text[at] === delimiter) {
      at++
      continue
    }
    // A line break or the end of the text ends the row.
    if (!blank) {
      rows.push(fields)
      lines.push(rowLine)
    } else if (at < end) {
      blanks.push({ at: rows.length, line: rowLine })
    }
    if (at >= end) break
    at += text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1
    line++
    fields = []
    blank = true
    rowLine = line
  }
  if (blanks.length > 0 && rows[0]?.length === 1) {
    // One column: each line is a row, and an empty one holds an empty value, NULL unless told otherwise.
    const empty = nullText === '' ? null : ''
    const all: (string | null)[][] = []
    const allLines: number[] = []
    let next = 0
    for (let row = 0; row <= rows.length; row++) {
      for (; next < blanks.length && blanks[next].at === row; next++) {
        all.push([empty])
        allLines.push(blanks[next].line)
      }
      if (row < rows.length) {
        all.push(rows[row])
        allLines.push(lines[row])
      }
    }
    return unclosed === undefined ? { rows: all, lines: allLines } : { rows: all, lines: allLines, unclosed }
  }
  return unclosed === undefined ? { rows, lines } : { rows, lines, unclosed }
}

/** The delimiters a file is tried with, most common first. */
export const DELIMITERS: { char: string; label: string }[] = [
  { char: ',', label: 'Comma' },
  { char: ';', label: 'Semicolon' },
  { char: '\t', label: 'Tab' },
  { char: '|', label: 'Pipe' },
]

/**
 * The delimiter a file most likely uses: of those that split its first rows
 * into more than one value, the one that gives every row the same number of
 * values, and the most of them. A comma when none does.
 */
export function guessDelimiter(text: string, quote = '"'): string {
  // The first rows say enough, and a large file should not be read four times over for it.
  const start = text.slice(0, 64 * 1024)
  let best = { char: ',', score: 0 }
  for (const { char } of DELIMITERS) {
    const { rows } = parseCsv(start, { delimiter: char, quote, nullText: '' })
    // Where the start is cut off, so may its last row be.
    const sample = rows.slice(0, Math.min(20, text.length > start.length ? Math.max(1, rows.length - 1) : rows.length))
    const width = sample[0]?.length ?? 0
    if (width < 2) continue
    const even = sample.every((row) => row.length === width)
    const score = (even ? 1000 : 0) + width
    if (score > best.score) best = { char, score }
  }
  return best.char
}

/** Rows whose number of values differs from the first row's, as the lines they start on. */
export function unevenLines({ rows, lines }: CsvRows): number[] {
  const width = rows[0]?.length ?? 0
  return rows.flatMap((row, at) => (row.length === width ? [] : [lines[at]]))
}

/** The longest name MySQL takes for a table or a column. */
const NAME_LENGTH = 64

/** A name for a table or a column that MySQL takes: no slash, backslash or dot, no space at the end, and not too long. */
export function cleanName(name: string, fallback: string): string {
  const cleaned = name.replace(/[/\\.\u0000-\u001f]/g, '_').trim().slice(0, NAME_LENGTH).trimEnd()
  return cleaned || fallback
}

/** The name a new table is offered: the file's name without its extension. */
export function tableNameFor(fileName: string): string {
  return cleanName(fileName.replace(/\.[^.]*$/, ''), 'imported')
}

/**
 * What each of a file's columns is called: the values of its first row when
 * that row names them, else `column_1` and on. A name that is empty, or that an
 * earlier column already has in any case, gets a number after it.
 */
export function columnNames(first: (string | null)[], header: boolean): string[] {
  const taken = new Set<string>()
  return first.map((value, at) => {
    const base = header ? cleanName(value ?? '', `column_${at + 1}`) : `column_${at + 1}`
    let name = base
    for (let count = 2; taken.has(name.toLowerCase()); count++) name = `${base.slice(0, NAME_LENGTH - 4)}_${count}`
    taken.add(name.toLowerCase())
    return name
  })
}

/**
 * Which of a table's columns each of a file's columns goes into: the one of
 * the same name, in any case, when the file names its columns and any name
 * matches; else the one in the same place. Null for a file column that goes
 * nowhere. The file's names are taken as it writes them, not as `columnNames`
 * makes them fit for a new table, so that two columns it tells apart stay apart.
 */
export function matchColumns(fileColumns: string[], tableColumns: string[], byName: boolean): (string | null)[] {
  const byLowerName = new Map(tableColumns.map((name) => [name.toLowerCase(), name]))
  const named = byName ? fileColumns.map((name) => byLowerName.get(name.trim().toLowerCase()) ?? null) : []
  if (named.some((name) => name !== null)) return named
  return fileColumns.map((_, at) => tableColumns[at] ?? null)
}

const INTEGER = /^[+-]?\d+$/
const DECIMAL = /^[+-]?(?:\d+\.\d*|\.\d+)$/
const FLOAT = /^[+-]?(?:\d+\.?\d*|\.\d+)e[+-]?\d+$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?$/
const TIME = /^-?\d{1,3}:\d{2}:\d{2}(?:\.(\d{1,6}))?$/
const HEX = /^0x((?:[0-9a-f]{2})*)$/i

/** True for digits that start with a zero that matters to whoever wrote them, as in a postcode such as 01234. */
function leadingZero(number: string): boolean {
  return /^[+-]?0\d/.test(number)
}

/** The digits of a number before its point and after it. */
function digits(number: string): { whole: number; fraction: number } {
  const [whole, fraction = ''] = number.replace(/^[+-]/, '').split('.')
  // A zero alone before the point takes no room: DECIMAL(2,2) holds 0.25.
  return { whole: whole.replace(/^0+/, '').length, fraction: fraction.length }
}

/**
 * The largest of some numbers, or `floor` when there are none. A column can
 * hold more values than `Math.max` takes as arguments, so they are not spread into it.
 */
function largest(values: (string | null)[], measure: (value: string) => number, floor = -Infinity): number {
  let most = floor
  for (const value of values) {
    if (value === null) continue
    const size = measure(value)
    if (size > most) most = size
  }
  return most
}

const INT_RANGE = [-(2n ** 31n), 2n ** 31n - 1n]
const BIGINT_RANGE = [-(2n ** 63n), 2n ** 63n - 1n]

/**
 * A MySQL type that holds every value of a column read from a file, for a new
 * table: a whole number type, a DECIMAL as wide as the widest number, a date,
 * a time, JSON, bytes written in hex, or text. Numbers with a zero in front
 * are taken for text, so that a postcode keeps its zero, and so are numbers
 * wider than a DECIMAL holds, so that every digit is kept. NULLs say nothing
 * about the type, and a column of nothing else is text.
 */
export function guessType(values: (string | null)[]): string {
  const present = values.filter((value): value is string => value !== null)
  if (present.length === 0) return 'varchar(255)'
  const every = (test: (value: string) => boolean) => present.every(test)
  const numbers = present.map((value) => value.trim())

  if (numbers.every((value) => INTEGER.test(value) && !leadingZero(value))) {
    const values = numbers.map(BigInt)
    const within = ([low, high]: bigint[]) => values.every((value) => value >= low && value <= high)
    if (within(INT_RANGE)) return 'int'
    if (within(BIGINT_RANGE)) return 'bigint'
    const width = largest(numbers, (value) => digits(value).whole)
    return width <= 65 ? `decimal(${width},0)` : textType(present)
  }
  if (numbers.every((value) => (INTEGER.test(value) || DECIMAL.test(value)) && !leadingZero(value))) {
    const scale = largest(numbers, (value) => digits(value).fraction)
    const precision = largest(numbers, (value) => digits(value).whole) + scale
    // A DOUBLE would round the digits a DECIMAL cannot hold, and the server would not say so.
    return precision <= 65 && scale <= 30 ? `decimal(${Math.max(precision, 1)},${scale})` : textType(present)
  }
  if (numbers.every((value) => (INTEGER.test(value) || DECIMAL.test(value) || FLOAT.test(value)) && !leadingZero(value))) {
    // A single exponent puts the whole column here, including plain integers and decimals.
    // DOUBLE reliably keeps 15 significant digits. Keep the text if it could round a value or lose it to underflow.
    const fits = numbers.every((value) => {
      const significant = value.split(/[eE]/, 1)[0].replace(/[+.-]/g, '').replace(/^0+/, '')
      if (significant === '') return true
      const magnitude = Math.abs(Number(value))
      return significant.length <= 15 && Number.isFinite(magnitude) && magnitude >= 2.2250738585072014e-308
    })
    return fits ? 'double' : textType(present)
  }

  const fraction = (pattern: RegExp) => largest(present, (value) => pattern.exec(value)?.[1]?.length ?? 0, 0)
  const precise = (type: string, places: number) => (places > 0 ? `${type}(${places})` : type)
  if (every((value) => DATE.test(value))) return 'date'
  if (every((value) => DATE.test(value) || DATETIME.test(value))) return precise('datetime', fraction(DATETIME))
  if (every((value) => TIME.test(value))) return precise('time', fraction(TIME))
  if (every(looksLikeJson)) return 'json'
  if (every((value) => HEX.test(value))) {
    const bytes = largest(present, (value) => (value.length - 2) / 2)
    return bytes <= 8000 ? `varbinary(${Math.max(bytes, 1)})` : 'longblob'
  }
  return textType(present)
}

/** A text type long enough for the longest value. */
function textType(present: string[]): string {
  // A character can take four bytes, and TEXT holds 65,535 of them.
  const longest = largest(present, (value) => [...value].length)
  if (longest <= 255) return 'varchar(255)'
  if (longest <= 16_383) return 'text'
  if (longest <= 4_194_303) return 'mediumtext'
  return 'longtext'
}
