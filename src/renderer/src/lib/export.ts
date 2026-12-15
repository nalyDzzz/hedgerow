/**
 * Saving the rows of a result to a file: the formats offered, the name the file
 * is given to start with, and what to say first about anything the file will
 * leave out. The text itself is written by `extract.ts`, or as SQL by the
 * driver, exactly as Copy as writes it, so a copy and a file of the same rows agree.
 */
import type { FileKind } from '@shared/api'
import type { CellValue, ResultColumn, RowsResult, TableRef } from '@shared/driver'
import { formatCount, isBinary, plural } from './format'

/** The formats rows can be exported in. */
export type ExportFormat = 'csv' | 'json' | 'markdown' | 'insert'

/** What Export offers, in the order of its menu. `noun` says what was written, after "as". */
export const EXPORT_FORMATS: { format: ExportFormat; label: string; noun: string; kind: FileKind }[] = [
  { format: 'csv', label: 'CSV', noun: 'CSV', kind: { name: 'CSV', extensions: ['csv'] } },
  { format: 'json', label: 'JSON', noun: 'JSON', kind: { name: 'JSON', extensions: ['json'] } },
  {
    format: 'markdown',
    label: 'Markdown table',
    noun: 'a Markdown table',
    kind: { name: 'Markdown', extensions: ['md'] },
  },
  { format: 'insert', label: 'INSERT statements', noun: 'INSERT statements', kind: { name: 'SQL', extensions: ['sql'] } },
]

export function exportFormat(format: ExportFormat): (typeof EXPORT_FORMATS)[number] {
  return EXPORT_FORMATS.find((each) => each.format === format)!
}

/**
 * The name the file is offered with: the table the tab shows, or the one every
 * column is stored in, or `result` when the rows come from more than one table
 * or from none.
 */
export function exportName(format: ExportFormat, columns: ResultColumn[], table: TableRef | null): string {
  const stored = new Set(columns.map(({ source }) => (source ? JSON.stringify([source.database, source.table]) : '')))
  const only = stored.size === 1 ? columns[0]?.source?.table : undefined
  return `${table?.table ?? only ?? 'result'}.${exportFormat(format).kind.extensions[0]}`
}

/** Text as it goes in a file, which ends with a line break as a text file does. */
export function fileText(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

/** The binary values of which only the start was loaded, and how many bytes of each that is. */
export function partlyLoaded(rows: CellValue[][]): { count: number; bytes: number } {
  let count = 0
  let bytes = 0
  for (const row of rows) {
    for (const value of row) {
      if (!isBinary(value) || value.preview.length === value.bytes * 2) continue
      count += 1
      bytes = Math.max(bytes, value.preview.length / 2)
    }
  }
  return { count, bytes }
}

/** What there is to know about the rows on screen before they are exported. */
export interface ExportSituation {
  result: RowsResult
  format: ExportFormat
  /** How many rows the statement returns in all, once that is known. */
  total?: number
  /** How many changes made in the grid are not saved. */
  unsaved: number
  /** True while a search narrows the rows shown. */
  searched: boolean
  /** True while a click on a header has ordered the rows where they are. */
  ordered: boolean
}

/**
 * What to say before the rows are written, about what the file will not have
 * or will have differently from the grid, in sentences fit to show a person
 * as-is. Empty when the file holds the whole result as it was returned.
 */
export function beforeExport({ result, format, total, unsaved, searched, ordered }: ExportSituation): string[] {
  const notes: string[] = []
  const loaded = result.rows.length
  const offset = result.offset ?? 0

  if (offset > 0) {
    notes.push(
      `These are rows ${formatCount(offset + 1)} to ${formatCount(offset + loaded)} of the result` +
        `${total !== undefined ? `, which has ${formatCount(total)}` : ''}: the page on screen. Only they go in the file.`,
    )
  } else if (result.truncated) {
    notes.push(
      total !== undefined
        ? `Only the ${plural(loaded, 'row')} that ${loaded === 1 ? 'was' : 'were'} loaded go in the file, of the ` +
            `${formatCount(total)} the statement returns. To export more, raise the limit and run it again.`
        : `The statement returns more rows than the ${formatCount(loaded)} that were loaded, and only those go in ` +
            'the file. To export more, raise the limit and run it again.',
    )
  }

  // SQL cannot be written for such a value at all, and the driver says so instead.
  const partly = format === 'insert' ? { count: 0, bytes: 0 } : partlyLoaded(result.rows)
  if (partly.count > 0) {
    notes.push(
      `${partly.count === 1 ? 'A binary value is' : `${formatCount(partly.count)} binary values are`} longer than ` +
        `the ${plural(partly.bytes, 'byte')} loaded of ${partly.count === 1 ? 'it' : 'each'}. The file has those ` +
        `bytes in hex, followed by how many the whole value has.`,
    )
  }

  if (unsaved > 0) {
    notes.push(
      `The ${plural(unsaved, 'change')} made here and not saved ${unsaved === 1 ? 'is' : 'are'} not in the file. ` +
        'It has the rows as the database returned them.',
    )
  }

  if (searched || ordered) {
    notes.push(
      `${searched && ordered ? 'The search and the order only change' : searched ? 'The search only narrows' : 'The order only moves'} ` +
        `the rows shown here. The file has every row that was loaded${ordered ? ', in the order the statement returned them' : ''}.`,
    )
  }
  return notes
}
