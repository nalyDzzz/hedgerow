import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnKind, ResultColumn, RowsResult } from '@shared/driver'
import { beforeExport, exportName, fileText, partlyLoaded, type ExportSituation } from './export'

function column(name: string, kind: ColumnKind = 'text', table?: string): ResultColumn {
  return {
    name,
    dbType: kind.toUpperCase(),
    kind,
    primaryKey: false,
    nullable: true,
    ...(table ? { table, source: { database: 'shop', table, column: name } } : {}),
  }
}

function result(rows: CellValue[][], more: Partial<RowsResult> = {}): RowsResult {
  return { kind: 'rows', columns: [column('a')], rows, truncated: false, durationMs: 1, ...more }
}

const rows = (count: number): CellValue[][] => Array.from({ length: count }, (_, at) => [at])

function situation(more: Partial<ExportSituation> = {}): ExportSituation {
  return { result: result(rows(3)), format: 'csv', unsaved: 0, searched: false, ordered: false, ...more }
}

const partBinary: CellValue = { type: 'binary', bytes: 4096, preview: 'ab'.repeat(32) }
const wholeBinary: CellValue = { type: 'binary', bytes: 2, preview: 'beef' }

describe('the name a file is offered with', () => {
  it('is the table a tab shows', () => {
    expect(exportName('csv', [column('id', 'number', 'orders')], { database: 'shop', table: 'orders' })).toBe('orders.csv')
  })

  it('is the table every column is stored in, for a query', () => {
    expect(exportName('json', [column('id', 'number', 'orders'), column('total', 'number', 'orders')], null)).toBe(
      'orders.json',
    )
  })

  it('is "result" for columns of more than one table, or of none', () => {
    expect(exportName('csv', [column('id', 'number', 'orders'), column('name', 'text', 'customers')], null)).toBe(
      'result.csv',
    )
    expect(exportName('csv', [column('id', 'number', 'orders'), column('n', 'number')], null)).toBe('result.csv')
    expect(exportName('markdown', [column('count', 'number')], null)).toBe('result.md')
    expect(exportName('insert', [], null)).toBe('result.sql')
  })
})

describe('text as it goes in a file', () => {
  it('ends with a line break', () => {
    expect(fileText('[]')).toBe('[]\n')
    expect(fileText('a\r\n')).toBe('a\r\n')
    expect(fileText('')).toBe('')
  })
})

describe('binary values loaded in part', () => {
  it('are counted, with how much of each was loaded', () => {
    expect(partlyLoaded([[partBinary, wholeBinary, null, 'x'], [partBinary]])).toEqual({ count: 2, bytes: 32 })
    expect(partlyLoaded([[wholeBinary]])).toEqual({ count: 0, bytes: 0 })
  })
})

describe('what is said before exporting', () => {
  it('is nothing when the file has the whole result as it was returned', () => {
    expect(beforeExport(situation())).toEqual([])
    expect(beforeExport(situation({ result: result([[wholeBinary]]) }))).toEqual([])
  })

  it('says when the row limit cut the result short', () => {
    expect(beforeExport(situation({ result: result(rows(500), { truncated: true }) }))).toEqual([
      'The statement returns more rows than the 500 that were loaded, and only those go in the file. To export more, raise the limit and run it again.',
    ])
    expect(beforeExport(situation({ result: result(rows(500), { truncated: true }), total: 2500 }))).toEqual([
      'Only the 500 rows that were loaded go in the file, of the 2,500 the statement returns. To export more, raise the limit and run it again.',
    ])
  })

  it('says which rows a later page holds', () => {
    expect(beforeExport(situation({ result: result(rows(500), { truncated: true, offset: 1000 }) }))).toEqual([
      'These are rows 1,001 to 1,500 of the result: the page on screen. Only they go in the file.',
    ])
    expect(beforeExport(situation({ result: result(rows(20), { offset: 2480 }), total: 2500 }))).toEqual([
      'These are rows 2,481 to 2,500 of the result, which has 2,500: the page on screen. Only they go in the file.',
    ])
  })

  it('says when binary values were loaded only in part', () => {
    expect(beforeExport(situation({ result: result([[partBinary], [partBinary]]) }))).toEqual([
      '2 binary values are longer than the 32 bytes loaded of each. The file has those bytes in hex, followed by how many the whole value has.',
    ])
    expect(beforeExport(situation({ result: result([[partBinary]]) }))).toEqual([
      'A binary value is longer than the 32 bytes loaded of it. The file has those bytes in hex, followed by how many the whole value has.',
    ])
  })

  it('leaves binary values to the driver for INSERT statements, which cannot be written for one', () => {
    expect(beforeExport(situation({ result: result([[partBinary]]), format: 'insert' }))).toEqual([])
  })

  it('says that changes not saved are not in the file', () => {
    expect(beforeExport(situation({ unsaved: 1 }))).toEqual([
      'The 1 change made here and not saved is not in the file. It has the rows as the database returned them.',
    ])
    expect(beforeExport(situation({ unsaved: 3 }))[0]).toMatch(/^The 3 changes made here and not saved are not/)
  })

  it('says that a search and an order made here are not part of the file', () => {
    expect(beforeExport(situation({ searched: true }))).toEqual([
      'The search only narrows the rows shown here. The file has every row that was loaded.',
    ])
    expect(beforeExport(situation({ ordered: true }))).toEqual([
      'The order only moves the rows shown here. The file has every row that was loaded, in the order the statement returned them.',
    ])
    expect(beforeExport(situation({ searched: true, ordered: true }))).toEqual([
      'The search and the order only change the rows shown here. The file has every row that was loaded, in the order the statement returned them.',
    ])
  })

  it('says everything that applies, in order', () => {
    expect(
      beforeExport(situation({ result: result([[partBinary]], { truncated: true }), unsaved: 2, searched: true })),
    ).toHaveLength(4)
  })
})
