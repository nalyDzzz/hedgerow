import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnKind, ResultColumn } from '@shared/driver'
import { canOrder, compareDigits, digitsOf, orderIsExact, orderRows } from './order'

function column(kind: ColumnKind, dbType = kind.toUpperCase()): ResultColumn {
  return { name: 'value', dbType, kind, primaryKey: false, nullable: true }
}

/** The values of a one-column result in the order `orderRows` puts them. */
function ordered(values: CellValue[], kind: ColumnKind, direction: 'asc' | 'desc' = 'asc', dbType?: string): CellValue[] {
  const rows = values.map((value) => [value])
  return orderRows(rows, column(kind, dbType), 0, direction).map((row) => rows[row][0])
}

describe('taking a number apart', () => {
  it('drops what does not change the value', () => {
    expect(digitsOf('007.50')).toEqual({ negative: false, whole: '7', fraction: '5' })
    expect(digitsOf('-12')).toEqual({ negative: true, whole: '12', fraction: '' })
    expect(digitsOf('.5')).toEqual({ negative: false, whole: '', fraction: '5' })
    for (const zero of ['0', '-0', '0.00', '-0.0', 0]) {
      expect(digitsOf(zero)).toEqual({ negative: false, whole: '', fraction: '' })
    }
  })

  it('works an exponent into the digits', () => {
    expect(digitsOf('1.5e3')).toEqual({ negative: false, whole: '1500', fraction: '' })
    expect(digitsOf('1.25e1')).toEqual({ negative: false, whole: '12', fraction: '5' })
    expect(digitsOf('1e-7')).toEqual({ negative: false, whole: '', fraction: '0000001' })
    expect(digitsOf('-123.4e-2')).toEqual({ negative: true, whole: '1', fraction: '234' })
    expect(digitsOf(1e21)).toEqual({ negative: false, whole: `1${'0'.repeat(21)}`, fraction: '' })
  })

  it('reads nothing into what is not a number', () => {
    for (const text of ['', '.', 'abc', '0x1f', '1,5', '1e', '--1', 'NaN', '1e999999999']) {
      expect(digitsOf(text)).toBeNull()
    }
  })

  it('compares by value, not by the text', () => {
    const compare = (a: string, b: string) => Math.sign(compareDigits(digitsOf(a)!, digitsOf(b)!))
    expect(compare('9', '10')).toBe(-1)
    expect(compare('-9', '-10')).toBe(1)
    expect(compare('-1', '1')).toBe(-1)
    expect(compare('0.5', '0.49')).toBe(1)
    expect(compare('0.5', '0.51')).toBe(-1)
    expect(compare('-0.5', '-0.51')).toBe(1)
    expect(compare('2.50', '2.5')).toBe(0)
    expect(compare('-0', '0')).toBe(0)
  })
})

describe('ordering the rows that are loaded', () => {
  it('orders numbers as numbers', () => {
    expect(ordered([10, 9, -3, 100, 0], 'number')).toEqual([-3, 0, 9, 10, 100])
    expect(ordered([10, 9, -3, 100, 0], 'number', 'desc')).toEqual([100, 10, 9, 0, -3])
  })

  it('tells apart numbers too long for a double', () => {
    // As doubles the first two are the same number, and so are the last two.
    expect(Number('9007199254740993')).toBe(Number('9007199254740992'))
    const values = ['9007199254740993', 5, '9007199254740992', '-9007199254740993', '-9007199254740992']
    expect(ordered(values, 'number')).toEqual([
      '-9007199254740993',
      '-9007199254740992',
      5,
      '9007199254740992',
      '9007199254740993',
    ])
  })

  it('orders decimals by value and keeps their text', () => {
    const values = ['10.50', '9.75', '-0.001', '10.5', '1234567890123456789.01', '1234567890123456789.001']
    expect(ordered(values, 'number')).toEqual([
      '-0.001',
      '9.75',
      '10.50',
      '10.5',
      '1234567890123456789.001',
      '1234567890123456789.01',
    ])
  })

  it('counts NULL as the lowest value', () => {
    expect(ordered([2, null, 1, null], 'number')).toEqual([null, null, 1, 2])
    expect(ordered([2, null, 1, null], 'number', 'desc')).toEqual([2, 1, null, null])
    expect(ordered(['b', null, 'a'], 'text')).toEqual([null, 'a', 'b'])
    expect(ordered(['2026-01-02', null], 'datetime', 'desc', 'DATE')).toEqual(['2026-01-02', null])
  })

  it('keeps rows with the same value in the order they were loaded', () => {
    const rows: CellValue[][] = [
      [1, 'first'],
      [0, 'second'],
      [1, 'third'],
      [0, 'fourth'],
      [1, 'fifth'],
    ]
    const names = (direction: 'asc' | 'desc') =>
      orderRows(rows, column('number'), 0, direction).map((row) => rows[row][1])
    expect(names('asc')).toEqual(['second', 'fourth', 'first', 'third', 'fifth'])
    expect(names('desc')).toEqual(['first', 'third', 'fifth', 'second', 'fourth'])
  })

  it('gives back row numbers and leaves the rows alone', () => {
    const rows: CellValue[][] = [[3], [1], [2]]
    expect(orderRows(rows, column('number'), 0, 'asc')).toEqual([1, 2, 0])
    expect(rows).toEqual([[3], [1], [2]])
  })

  it('orders dates and date-times as written', () => {
    const values = ['2026-11-30 09:00:00', '2025-01-01 00:00:00.500000', '2025-01-01 00:00:00', '0000-00-00 00:00:00']
    expect(ordered(values, 'datetime', 'asc', 'DATETIME')).toEqual([
      '0000-00-00 00:00:00',
      '2025-01-01 00:00:00',
      '2025-01-01 00:00:00.500000',
      '2026-11-30 09:00:00',
    ])
  })

  it('orders times by how long they are, below zero and past a day included', () => {
    const values = ['100:00:00', '09:30:00', '-00:00:01', '23:59:59.5', '-838:59:59', '23:59:59']
    expect(ordered(values, 'datetime', 'asc', 'TIME')).toEqual([
      '-838:59:59',
      '-00:00:01',
      '09:30:00',
      '23:59:59',
      '23:59:59.5',
      '100:00:00',
    ])
  })

  it('orders text as a dictionary does', () => {
    expect(ordered(['banana', 'Apple', 'apple', 'Banana', 'cherry'], 'text')).toEqual([
      'apple',
      'Apple',
      'banana',
      'Banana',
      'cherry',
    ])
    expect(ordered(['zebra', 'Émile', 'eagle', 'Zoë'], 'text')).toEqual(['eagle', 'Émile', 'zebra', 'Zoë'])
    // Text that holds numbers is still text.
    expect(ordered(['10', '9', '100'], 'text')).toEqual(['10', '100', '9'])
  })

  it('puts a value it cannot read as a number after those it can', () => {
    // A BIT column wider than six bytes arrives as hex.
    const values = ['0x0000000000000002', 7, '0x0000000000000001', '3.5']
    expect(ordered(values, 'number', 'asc', 'BIT')).toEqual(['3.5', 7, '0x0000000000000001', '0x0000000000000002'])
    expect(ordered(values, 'number', 'desc', 'BIT')).toEqual(['0x0000000000000002', '0x0000000000000001', 7, '3.5'])
  })

  it('orders a DOUBLE that is written with an exponent', () => {
    expect(ordered([1e21, 5, 1e-7, -1e21, '3'], 'number', 'asc', 'DOUBLE')).toEqual([-1e21, 1e-7, '3', 5, 1e21])
  })

  it('orders a hundred thousand rows without trouble', () => {
    const rows: CellValue[][] = Array.from({ length: 100_000 }, (_, index) => [String((index * 7919) % 100_003)])
    const order = orderRows(rows, column('number', 'DECIMAL'), 0, 'asc')
    expect(order).toHaveLength(100_000)
    for (let at = 1; at < order.length; at++) {
      expect(Number(rows[order[at - 1]][0])).toBeLessThanOrEqual(Number(rows[order[at]][0]))
    }
  })
})

describe('what a local order can be trusted for', () => {
  it('does not order by a value that is only loaded in part', () => {
    expect(canOrder(column('binary', 'BLOB'))).toBe(false)
    for (const kind of ['number', 'text', 'json', 'datetime', 'other'] as const) expect(canOrder(column(kind))).toBe(true)
  })

  it('claims the order of the database only where there is just one', () => {
    expect(orderIsExact(column('number', 'BIGINT'))).toBe(true)
    expect(orderIsExact(column('datetime', 'TIME'))).toBe(true)
    // Text follows a collation, and an ENUM its list. Neither is loaded.
    expect(orderIsExact(column('text', 'VARCHAR'))).toBe(false)
    expect(orderIsExact(column('text', 'ENUM'))).toBe(false)
    expect(orderIsExact(column('json', 'JSON'))).toBe(false)
  })
})
