import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnKind, ResultColumn } from '@shared/driver'
import { aggregate } from './aggregate'

function column(kind: ColumnKind = 'number', dbType = 'DECIMAL'): ResultColumn {
  return { name: 'value', dbType, kind, primaryKey: false, nullable: true }
}

/** The figures for one column of values. */
function figuresOf(values: (CellValue | undefined)[], kind: ColumnKind = 'number') {
  return aggregate([column(kind)], values.map((value) => [value]))
}

describe('adding up the selected cells', () => {
  it('adds DECIMAL values exactly, with the places they are written with', () => {
    const figures = figuresOf(['12345678901234.5678', '0.0001', '1.2000'])
    expect(figures.numbers?.sum).toBe('12345678901235.7679')
    expect(figuresOf(['1.2000', '2.4000']).numbers?.sum).toBe('3.6000')
  })

  it('gets 0.1 + 0.2 right, where JavaScript numbers do not', () => {
    expect(0.1 + 0.2).not.toBe(0.3)
    expect(figuresOf([0.1, 0.2]).numbers?.sum).toBe('0.3')
    expect(figuresOf(['0.1', '0.2']).numbers?.sum).toBe('0.3')
  })

  it('keeps every digit of BIGINT values past 2^53', () => {
    expect(figuresOf(['9007199254740993', 1]).numbers?.sum).toBe('9007199254740994')
    expect(figuresOf(['18446744073709551615', '18446744073709551615']).numbers?.sum).toBe('36893488147419103230')
  })

  it('adds negative numbers and numbers written with an exponent', () => {
    expect(figuresOf(['-1.50', '0.25', -3]).numbers?.sum).toBe('-4.25')
    expect(figuresOf(['1e3', '2.5e-3']).numbers?.sum).toBe('1000.0025')
    expect(figuresOf(['-0.5', '0.5']).numbers?.sum).toBe('0.0')
  })
})

describe('the average', () => {
  it('has four places more than the values, and fewer when it comes out exact', () => {
    expect(figuresOf(['1.50', '2.50']).numbers).toMatchObject({ average: '2.00', exact: true })
    expect(figuresOf([1, 2]).numbers).toMatchObject({ average: '1.5', exact: true })
    expect(figuresOf([1, 2, 4]).numbers).toMatchObject({ average: '2.3333', exact: false })
  })

  it('rounds half away from zero', () => {
    expect(figuresOf([1, 2, 2]).numbers).toMatchObject({ average: '1.6667', exact: false })
    expect(figuresOf([-1, -2, -2]).numbers).toMatchObject({ average: '-1.6667', exact: false })
    // 0.00005 is half of the last place, and goes up.
    expect(figuresOf(['0.0001', '0']).numbers).toMatchObject({ average: '0.00005', exact: true })
    expect(figuresOf(['0.00001', '0']).numbers).toMatchObject({ average: '0.000005', exact: true })
    expect(figuresOf(['1', '0', '0', '0', '0', '0', '0', '0']).numbers).toMatchObject({ average: '0.125', exact: true })
  })

  it('is exact for large values too', () => {
    expect(figuresOf(['9007199254740993', '9007199254740995']).numbers).toMatchObject({
      average: '9007199254740994',
      exact: true,
    })
  })
})

describe('the lowest and highest', () => {
  it('compares by value and gives each as it is shown', () => {
    expect(figuresOf(['10.50', '9.9', '-2', '100']).numbers).toMatchObject({ min: '-2', max: '100' })
    expect(figuresOf(['9007199254740993', '9007199254740992']).numbers).toMatchObject({
      min: '9007199254740992',
      max: '9007199254740993',
    })
  })
})

describe('counting', () => {
  it('counts values and NULLs apart, and says how many values are not numbers', () => {
    const figures = aggregate(
      [column(), column('text', 'VARCHAR')],
      [
        ['1.5', 'a'],
        [null, '2'],
        ['x', null],
      ],
    )
    expect(figures).toMatchObject({ count: 4, nulls: 2, notNumbers: 3 })
    expect(figures.numbers).toMatchObject({ count: 1, sum: '1.5', min: '1.5', max: '1.5' })
  })

  it('counts text that looks like a number in a text column as text', () => {
    expect(figuresOf(['1', '2'], 'text')).toEqual({ count: 2, nulls: 0, notNumbers: 2 })
  })

  it('counts a binary value, and a BIT written in hex, as not a number', () => {
    expect(aggregate([column('binary', 'VARBINARY')], [[{ type: 'binary', bytes: 1, preview: '01' }]]).notNumbers).toBe(1)
    expect(aggregate([column('number', 'BIT')], [['0x0102030405060708']]).notNumbers).toBe(1)
  })

  it('leaves out a cell of a new row that has no value yet', () => {
    expect(figuresOf([undefined, '2', null])).toMatchObject({ count: 1, nulls: 1, notNumbers: 0 })
  })

  it('has no sum when no cell holds a number', () => {
    expect(figuresOf([null, null]).numbers).toBeUndefined()
    expect(figuresOf(['a'], 'text').numbers).toBeUndefined()
  })
})
