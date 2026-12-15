/**
 * Rows of a result written out as text: to copy a selection from the grid, and
 * to save a result to a file. Each format takes the columns and the rows to
 * write, with the values of each row in the order of the columns, and knows
 * nothing of the grid.
 *
 * Values keep every digit and are never reformatted. The start of a binary
 * value that was not loaded whole is written with a note saying so, as copying
 * one cell does, so that it cannot pass for the whole value. INSERT statements
 * and WHERE clauses are written by the driver, which knows how its database
 * quotes names and values.
 */
import type { CellValue, ResultColumn } from '@shared/driver'
import { copyText, formatJson } from './format'

/** The text formats rows can be written in. */
export type TextFormat = 'tsv' | 'csv' | 'markdown' | 'json'

/** True for a value that has to be quoted in a field of text separated by `separator`. */
function needsQuotes(text: string, separator: string): boolean {
  return text.includes(separator) || /["\r\n]/.test(text)
}

function quoted(text: string): string {
  return `"${text.replaceAll('"', '""')}"`
}

/**
 * Tab-separated values, as a spreadsheet copies them: one line per row and no
 * line of column names, so the rows paste into one in the same shape. NULL is
 * written as the grid shows it. A value that holds a tab, a line break or a
 * double quote is put in double quotes, with each quote inside doubled, which
 * is how spreadsheets read such a value back as one cell.
 */
export function toTsv(rows: CellValue[][]): string {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const text = copyText(value)
          return needsQuotes(text, '\t') ? quoted(text) : text
        })
        .join('\t'),
    )
    .join('\n')
}

/**
 * Comma-separated values as RFC 4180 describes them: a line of column names,
 * then one line per row, each ended by CR LF. A field that holds a comma, a
 * double quote or a line break is quoted. NULL is an empty field and empty
 * text is a quoted empty field, so the two can still be told apart.
 */
export function toCsv(columns: ResultColumn[], rows: CellValue[][]): string {
  const field = (value: CellValue) => {
    if (value === null) return ''
    const text = copyText(value)
    return text === '' || needsQuotes(text, ',') ? quoted(text) : text
  }
  const lines = [columns.map((column) => field(column.name)), ...rows.map((row) => row.map(field))]
  return lines.map((line) => `${line.join(',')}\r\n`).join('')
}

/** Text that a Markdown table shows as it stands, on one line of its cell. */
function markdownText(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>')
}

/** Columns are padded to line up as plain text, but a long value is not made to stretch the others this far. */
const MARKDOWN_PAD = 40

/**
 * A Markdown table with the column names as its header. Numbers are aligned to
 * the right. A pipe or a backslash in a value is escaped, and a line break
 * becomes `<br>`, so each row stays one line. NULL is written as the grid shows it.
 */
export function toMarkdown(columns: ResultColumn[], rows: CellValue[][]): string {
  const header = columns.map((column) => markdownText(column.name))
  const body = rows.map((row) => row.map((value) => markdownText(copyText(value))))
  const widths = columns.map((_, col) =>
    Math.min(MARKDOWN_PAD, Math.max(3, header[col].length, ...body.map((row) => row[col].length))),
  )
  const line = (cells: string[]) =>
    `| ${cells.map((cell, col) => (columns[col].kind === 'number' ? cell.padStart(widths[col]) : cell.padEnd(widths[col]))).join(' | ')} |`
  const rule = `| ${columns.map((column, col) => (column.kind === 'number' ? `${'-'.repeat(widths[col] - 1)}:` : '-'.repeat(widths[col]))).join(' | ')} |`
  return [line(header), rule, ...body.map(line)].join('\n')
}

/** A number as JSON writes one. A DECIMAL or a large integer that arrives as text is written with all its digits. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/** Each column's key, with a number after a name that an earlier column already took, so no value is lost. */
function jsonKeys(columns: ResultColumn[]): string[] {
  const taken = new Set<string>()
  return columns.map(({ name }) => {
    let key = name
    for (let count = 2; taken.has(key); count++) key = `${name}_${count}`
    taken.add(key)
    return key
  })
}

/** A value as JSON. `indent` is the space before the lines a JSON document is spread over. */
function jsonValue(value: CellValue, column: ResultColumn, indent: string): string {
  if (value === null) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : JSON.stringify(String(value))
  if (typeof value === 'string') {
    if (column.kind === 'number' && JSON_NUMBER.test(value)) return value
    // A JSON column's document goes in as JSON, not as text, and its numbers keep their digits.
    if (column.kind === 'json' && isJson(value)) return formatJson(value).replaceAll('\n', `\n${indent}`)
  }
  return JSON.stringify(copyText(value))
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * An array with one object per row, keyed by column name in the order of the
 * columns. Numbers are JSON numbers with every digit they have, so a DECIMAL
 * or a large integer that arrives as text is written as a number, not a
 * string; a reader that keeps numbers as doubles may round one, but the text
 * itself is exact. A JSON column's document is part of the JSON, not a string.
 * NULL is `null`. Anything else is a string, as the grid shows it.
 */
export function toJson(columns: ResultColumn[], rows: CellValue[][]): string {
  if (rows.length === 0) return '[]'
  const keys = jsonKeys(columns).map((key) => JSON.stringify(key))
  const objects = rows.map((row) => {
    const fields = columns.map((column, col) => `    ${keys[col]}: ${jsonValue(row[col], column, '    ')}`)
    return fields.length === 0 ? '  {}' : `  {\n${fields.join(',\n')}\n  }`
  })
  return `[\n${objects.join(',\n')}\n]`
}

/** Rows written in one of the text formats. */
export function rowsAsText(format: TextFormat, columns: ResultColumn[], rows: CellValue[][]): string {
  switch (format) {
    case 'tsv':
      return toTsv(rows)
    case 'csv':
      return toCsv(columns, rows)
    case 'markdown':
      return toMarkdown(columns, rows)
    case 'json':
      return toJson(columns, rows)
  }
}
