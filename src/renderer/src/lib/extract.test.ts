import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnKind, ResultColumn } from '@shared/driver'
import { rowsAsText, toCsv, toJson, toMarkdown, toTsv } from './extract'

function column(name: string, kind: ColumnKind = 'text', dbType = kind.toUpperCase()): ResultColumn {
  return { name, dbType, kind, primaryKey: false, nullable: true }
}

const partBinary: CellValue = { type: 'binary', bytes: 4096, preview: 'ab'.repeat(32) }
const partNote = `0x${'ab'.repeat(32)}… (the first 32 of 4,096 bytes)`

describe('tab-separated values', () => {
  it('writes one line per row and a tab between values, with no line of names', () => {
    expect(
      toTsv([
        [1, 'one', '1.50'],
        [2, 'two', '2.00'],
      ]),
    ).toBe('1\tone\t1.50\n2\ttwo\t2.00')
  })

  it('writes NULL as the grid shows it, and empty text as nothing', () => {
    expect(toTsv([[null, '', 'x']])).toBe('NULL\t\tx')
  })

  it('quotes a value that holds a tab, a line break or a quote, so a spreadsheet keeps it in one cell', () => {
    expect(toTsv([['a\tb', 'line 1\nline 2', 'say "hi"', 'crlf\r\n', 'plain']])).toBe(
      '"a\tb"\t"line 1\nline 2"\t"say ""hi"""\t"crlf\r\n"\tplain',
    )
  })

  it('says when only the start of a binary value is loaded', () => {
    expect(toTsv([[{ type: 'binary', bytes: 2, preview: 'beef' }, partBinary]])).toBe(`0xbeef\t${partNote}`)
  })

  it('keeps every digit', () => {
    expect(toTsv([['9007199254740993', '12345678901234567.8901']])).toBe('9007199254740993\t12345678901234567.8901')
  })
})

describe('comma-separated values', () => {
  const columns = [column('id', 'number'), column('name'), column('note')]

  it('starts with a line of column names and ends each line with CR LF', () => {
    expect(toCsv(columns, [[1, 'Ann', 'ok']])).toBe('id,name,note\r\n1,Ann,ok\r\n')
  })

  it('quotes a field with a comma, a quote or a line break, and doubles the quotes in it', () => {
    expect(toCsv(columns, [[2, 'Smith, Jo', 'said "no"\nthen left']])).toBe(
      'id,name,note\r\n2,"Smith, Jo","said ""no""\nthen left"\r\n',
    )
  })

  it('writes NULL as an empty field and empty text as a quoted one', () => {
    expect(toCsv(columns, [[3, null, '']])).toBe('id,name,note\r\n3,,""\r\n')
  })

  it('quotes column names that need it', () => {
    expect(toCsv([column('a,b'), column('c"d')], [])).toBe('"a,b","c""d"\r\n')
  })

  it('writes binary values as hex, and says when one was cut short', () => {
    expect(toCsv([column('raw', 'binary')], [[{ type: 'binary', bytes: 1, preview: '0f' }], [partBinary]])).toBe(
      // The note has a comma in it, so it is quoted.
      `raw\r\n0x0f\r\n"${partNote}"\r\n`,
    )
  })
})

describe('a Markdown table', () => {
  it('has the column names as its header and numbers aligned to the right', () => {
    expect(
      toMarkdown(
        [column('id', 'number'), column('name')],
        [
          [1, 'Ann'],
          [20, 'Bo'],
        ],
      ),
    ).toBe(['|  id | name |', '| --: | ---- |', '|   1 | Ann  |', '|  20 | Bo   |'].join('\n'))
  })

  it('escapes pipes and backslashes, and keeps each row on one line', () => {
    expect(toMarkdown([column('v')], [['a|b'], ['C:\\temp'], ['one\ntwo\r\nthree'], [null]])).toBe(
      [
        '| v                   |',
        '| ------------------- |',
        '| a\\|b                |',
        '| C:\\\\temp            |',
        '| one<br>two<br>three |',
        '| NULL                |',
      ].join('\n'),
    )
  })

  it('does not stretch every row to the length of one long value', () => {
    const long = 'x'.repeat(100)
    const lines = toMarkdown([column('v')], [[long], ['short']]).split('\n')
    expect(lines[3]).toBe(`| short${' '.repeat(35)} |`)
    expect(lines[2]).toBe(`| ${long} |`)
  })
})

describe('JSON', () => {
  it('writes an array of objects keyed by column name, in the order of the columns', () => {
    expect(toJson([column('id', 'number'), column('name')], [[1, 'Ann'], [2, null]])).toBe(
      [
        '[',
        '  {',
        '    "id": 1,',
        '    "name": "Ann"',
        '  },',
        '  {',
        '    "id": 2,',
        '    "name": null',
        '  }',
        ']',
      ].join('\n'),
    )
  })

  it('writes numbers that arrive as text as numbers, with every digit', () => {
    const text = toJson([column('big', 'number', 'BIGINT'), column('price', 'number', 'DECIMAL')], [['9007199254740993', '0.10']])
    expect(text).toContain('"big": 9007199254740993')
    expect(text).toContain('"price": 0.10')
  })

  it('writes a number column value that is not a JSON number as a string', () => {
    expect(toJson([column('flag', 'number', 'BIT')], [['0x0102030405060708']])).toContain('"flag": "0x0102030405060708"')
  })

  it('puts a JSON column in as JSON, keeping its numbers as they were written', () => {
    expect(toJson([column('doc', 'json')], [['{"a": 1.50, "b": [12345678901234567890]}']])).toBe(
      ['[', '  {', '    "doc": {', '      "a": 1.50,', '      "b": [', '        12345678901234567890', '      ]', '    }', '  }', ']'].join(
        '\n',
      ),
    )
    expect(toJson([column('doc', 'json')], [['"text"'], ['3']])).toBe(
      ['[', '  {', '    "doc": "text"', '  },', '  {', '    "doc": 3', '  }', ']'].join('\n'),
    )
  })

  it('writes text that looks like JSON in a text column as a string', () => {
    expect(toJson([column('note')], [['{"a":1}']])).toContain('"note": "{\\"a\\":1}"')
  })

  it('escapes what a JSON string has to, and says when a binary value was cut short', () => {
    const text = toJson([column('note'), column('raw', 'binary')], [['tab\there "quoted"\n', partBinary]])
    expect(text).toContain('"note": "tab\\there \\"quoted\\"\\n"')
    expect(text).toContain(`"raw": ${JSON.stringify(partNote)}`)
  })

  it('gives a repeated column name a number, so no value is lost', () => {
    const parsed = JSON.parse(toJson([column('id', 'number'), column('id', 'number'), column('id_2')], [[1, 2, 'x']]))
    expect(parsed).toEqual([{ id: 1, id_2: 2, id_2_2: 'x' }])
    expect(Object.keys(parsed[0])).toEqual(['id', 'id_2', 'id_2_2'])
  })

  it('is valid JSON for every kind of value', () => {
    const columns = [column('n', 'number'), column('t'), column('j', 'json'), column('d', 'datetime'), column('b', 'binary')]
    const rows: CellValue[][] = [
      [1.5, 'a', '{"x": [1, 2]}', '2026-01-02 03:04:05', { type: 'binary', bytes: 1, preview: '00' }],
      [null, null, null, null, null],
    ]
    expect(JSON.parse(toJson(columns, rows))).toEqual([
      { n: 1.5, t: 'a', j: { x: [1, 2] }, d: '2026-01-02 03:04:05', b: '0x00' },
      { n: null, t: null, j: null, d: null, b: null },
    ])
  })

  it('is an empty array for no rows', () => {
    expect(toJson([column('a')], [])).toBe('[]')
  })
})

describe('a result with every kind of value', () => {
  const columns = [
    column('id', 'number', 'INT'),
    column('note'),
    column('doc', 'json'),
    column('raw', 'binary', 'VARBINARY'),
    column('price', 'number', 'DECIMAL'),
    column('at', 'datetime'),
  ]
  const rows: CellValue[][] = [
    [1, 'Smith, "Jo"\nsecond line', '{"a": [1, 2.50], "b": "x,y"}', { type: 'binary', bytes: 2, preview: 'beef' }, '12345678901234567890.50', '2026-01-02 03:04:05'],
    [2, null, null, null, null, null],
    [3, '', '[]', { type: 'binary', bytes: 0, preview: '' }, '0.00', '0000-00-00 00:00:00'],
  ]

  it('is written as CSV, one line per row however many lines a value has', () => {
    expect(toCsv(columns, rows)).toBe(
      'id,note,doc,raw,price,at\r\n' +
        '1,"Smith, ""Jo""\nsecond line","{""a"": [1, 2.50], ""b"": ""x,y""}",0xbeef,12345678901234567890.50,2026-01-02 03:04:05\r\n' +
        '2,,,,,\r\n' +
        '3,"",[],0x,0.00,0000-00-00 00:00:00\r\n',
    )
  })

  it('is written as JSON that reads back as the same values', () => {
    const text = toJson(columns, rows)
    expect(text).toContain('"price": 12345678901234567890.50')
    expect(JSON.parse(text)).toEqual([
      {
        id: 1,
        note: 'Smith, "Jo"\nsecond line',
        doc: { a: [1, 2.5], b: 'x,y' },
        raw: '0xbeef',
        price: 12345678901234567890.5,
        at: '2026-01-02 03:04:05',
      },
      { id: 2, note: null, doc: null, raw: null, price: null, at: null },
      { id: 3, note: '', doc: [], raw: '0x', price: 0, at: '0000-00-00 00:00:00' },
    ])
  })
})

describe('choosing a format', () => {
  it('writes the rows in the format asked for', () => {
    const columns = [column('a')]
    const rows = [['x']]
    expect(rowsAsText('tsv', columns, rows)).toBe(toTsv(rows))
    expect(rowsAsText('csv', columns, rows)).toBe(toCsv(columns, rows))
    expect(rowsAsText('markdown', columns, rows)).toBe(toMarkdown(columns, rows))
    expect(rowsAsText('json', columns, rows)).toBe(toJson(columns, rows))
  })
})
