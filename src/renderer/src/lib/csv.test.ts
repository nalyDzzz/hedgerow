import { describe, expect, it } from 'vitest'
import type { CellValue, ResultColumn } from '@shared/driver'
import {
  cleanName,
  columnNames,
  decode,
  guessDelimiter,
  guessEncoding,
  guessType,
  matchColumns,
  parseCsv,
  tableNameFor,
  unevenLines,
} from './csv'
import { toCsv } from './extract'

const comma = { delimiter: ',', quote: '"', nullText: '' }

describe('reading the bytes of a file', () => {
  const utf8 = new TextEncoder().encode('naïve,☕\n')

  it('goes by the byte order mark when there is one', () => {
    expect(guessEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe('utf-8')
    expect(guessEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toBe('utf-16le')
    expect(guessEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toBe('utf-16be')
  })

  it('takes bytes that read as UTF-8 for UTF-8, and anything else for Windows-1252', () => {
    expect(guessEncoding(utf8)).toBe('utf-8')
    // "naïve" as Windows-1252 writes it: ï is one byte, which UTF-8 cannot read on its own.
    expect(guessEncoding(new Uint8Array([0x6e, 0x61, 0xef, 0x76, 0x65]))).toBe('windows-1252')
  })

  it('reads the text without its byte order mark', () => {
    expect(decode(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]), 'utf-8')).toBe('naïve,☕\n')
    expect(decode(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00]), 'utf-16le')).toBe('a,')
    expect(decode(new Uint8Array([0x6e, 0x61, 0xef, 0x76, 0x65]), 'windows-1252')).toBe('naïve')
  })
})

describe('taking a file apart into rows', () => {
  it('reads rows and values, and the line each row starts on', () => {
    expect(parseCsv('id,name\r\n1,Ann\r\n2,Bo\r\n', comma)).toEqual({
      rows: [
        ['id', 'name'],
        ['1', 'Ann'],
        ['2', 'Bo'],
      ],
      lines: [1, 2, 3],
    })
  })

  it('reads a quoted value with the delimiter, doubled quotes and line breaks in it', () => {
    const { rows, lines } = parseCsv('a,b\n"Smith, ""Jo""","one\r\ntwo\nthree"\nx,y', comma)
    expect(rows).toEqual([
      ['a', 'b'],
      ['Smith, "Jo"', 'one\r\ntwo\nthree'],
      ['x', 'y'],
    ])
    // The value with line breaks spans lines 2 to 4.
    expect(lines).toEqual([1, 2, 5])
  })

  it('reads an empty value as NULL and a quoted empty value as empty text, as Hedgerow writes them', () => {
    expect(parseCsv('1,,"",x\n', comma).rows).toEqual([['1', null, '', 'x']])
  })

  it('reads another text as NULL when told to, but never a quoted one', () => {
    expect(parseCsv('NULL,"NULL",,\\N\n', { ...comma, nullText: 'NULL' }).rows).toEqual([[null, 'NULL', '', '\\N']])
    expect(parseCsv('NULL,\\N\n', { ...comma, nullText: '\\N' }).rows).toEqual([['NULL', null]])
  })

  it('passes over lines with nothing on them, and does without a line break at the end', () => {
    expect(parseCsv('a,b\n\n1,2\r\n\r\n3,4', comma)).toEqual({
      rows: [
        ['a', 'b'],
        ['1', '2'],
        ['3', '4'],
      ],
      lines: [1, 3, 5],
    })
    expect(parseCsv('', comma)).toEqual({ rows: [], lines: [] })
  })

  it('reads a line with nothing on it as an empty value in a file of one column, as Hedgerow writes a NULL there', () => {
    expect(parseCsv('value\r\n1\r\n\r\n2\r\n', comma)).toEqual({ rows: [['value'], ['1'], [null], ['2']], lines: [1, 2, 3, 4] })
    // The last row's line break ends it, and does not start another.
    expect(parseCsv('value\r\n1\r\n\r\n', comma)).toEqual({ rows: [['value'], ['1'], [null]], lines: [1, 2, 3] })
    expect(parseCsv('value\n\n\n1', comma).rows).toEqual([['value'], [null], [null], ['1']])
    // With another text for NULL, an empty line is empty text.
    expect(parseCsv('value\n\n1\n', { ...comma, nullText: '\\N' }).rows).toEqual([['value'], [''], ['1']])
  })

  it('takes other delimiters and quotes, or none', () => {
    expect(parseCsv("a;'b;c'\n", { delimiter: ';', quote: "'", nullText: '' }).rows).toEqual([['a', 'b;c']])
    expect(parseCsv('a\t"b\n', { delimiter: '\t', quote: '', nullText: '' }).rows).toEqual([['a', '"b']])
  })

  it('keeps what follows a closing quote, and says where a quote is never closed', () => {
    expect(parseCsv('"ab"cd,e\n', comma).rows).toEqual([['abcd', 'e']])
    expect(parseCsv('a,b\n1,"open\n2,3\n', comma)).toMatchObject({ unclosed: 2, rows: [['a', 'b'], ['1', 'open\n2,3\n']] })
  })

  it('says which rows have another number of values than the first', () => {
    expect(unevenLines(parseCsv('a,b\n1,2\n3\n4,5,6\n', comma))).toEqual([3, 4])
  })

  it('reads back what Export writes, value for value', () => {
    const column = (name: string): ResultColumn => ({ name, dbType: 'TEXT', kind: 'text', primaryKey: false, nullable: true })
    const values: CellValue[][] = [
      ['Zoë, "naïve"\nline ☕', null, ''],
      ['0xbeef', '{"a": [1, 2.50]}', '12345678901234567890.1234567890'],
    ]
    const written = toCsv([column('a'), column('b'), column('c')], values)
    expect(parseCsv(written, comma).rows).toEqual([['a', 'b', 'c'], ...values])
    // One column, whose NULLs Export writes as lines with nothing on them, first, between and last.
    const single: CellValue[][] = [[null], ['1'], [null], [''], [null]]
    expect(parseCsv(toCsv([column('value')], single), comma).rows).toEqual([['value'], ...single])
  })
})

describe('guessing the delimiter', () => {
  it('takes the one that gives every row the same number of values', () => {
    expect(guessDelimiter('a,b,c\n1,2,3\n')).toBe(',')
    expect(guessDelimiter('a;b;c\n1;"2,5";3\n')).toBe(';')
    expect(guessDelimiter('a\tb\n1,5\t2\n')).toBe('\t')
    expect(guessDelimiter('a|b\n1|2\n')).toBe('|')
    // A comma inside quotes is not a delimiter.
    expect(guessDelimiter('name;note\nAnn;"a, b, c"\n')).toBe(';')
  })

  it('takes a comma when nothing splits the rows', () => {
    expect(guessDelimiter('one\ntwo\n')).toBe(',')
  })
})

describe('names', () => {
  it('names a new table after its file', () => {
    expect(tableNameFor('people.csv')).toBe('people')
    expect(tableNameFor('2026.orders.csv')).toBe('2026_orders')
    expect(tableNameFor('.csv')).toBe('imported')
  })

  it('leaves out what MySQL does not take in a name', () => {
    expect(cleanName(' a/b\\c ', 'x')).toBe('a_b_c')
    expect(cleanName('x'.repeat(70), 'x')).toHaveLength(64)
    expect(cleanName('   ', 'fallback')).toBe('fallback')
  })

  it('names columns from the first row, or by their place, each name once', () => {
    expect(columnNames(['id', ' Name ', null, '', 'id', 'ID'], true)).toEqual([
      'id',
      'Name',
      'column_3',
      'column_4',
      'id_2',
      'ID_3',
    ])
    expect(columnNames(['1', 'Ann'], false)).toEqual(['column_1', 'column_2'])
  })

  it("matches a file's columns to a table's by name, else by place", () => {
    expect(matchColumns(['Email', 'id', 'extra'], ['id', 'email', 'name'], true)).toEqual(['email', 'id', null])
    expect(matchColumns(['a', 'b', 'c', 'd'], ['id', 'email', 'name'], true)).toEqual(['id', 'email', 'name', null])
    expect(matchColumns(['id', 'name'], ['name', 'id'], false)).toEqual(['name', 'id'])
    // Names as the file writes them: a dot is not the underscore a new table would get in its place.
    expect(matchColumns(['order.id', 'order_id'], ['order_id', 'note'], true)).toEqual([null, 'order_id'])
  })
})

describe('guessing a type', () => {
  it('fits whole numbers in the smallest type that holds them all', () => {
    expect(guessType(['1', '-20', null, ' 30 '])).toBe('int')
    expect(guessType(['1', '2147483648'])).toBe('bigint')
    expect(guessType(['18446744073709551615'])).toBe('decimal(20,0)')
  })

  it('makes a DECIMAL as wide as the widest number, so every digit is kept', () => {
    expect(guessType(['1.5', '12345678901234567890.1234567890', '-3'])).toBe('decimal(30,10)')
    expect(guessType(['.25', '0.5'])).toBe('decimal(2,2)')
    expect(guessType(['1e3', '2.5'])).toBe('double')
  })

  it('takes numbers wider than a DECIMAL holds for text, so that no digit is rounded away', () => {
    expect(guessType(['0.1234567890123456789012345678901'])).toBe('varchar(255)')
    expect(guessType([`${'9'.repeat(60)}.${'1'.repeat(6)}`, '1.5'])).toBe('varchar(255)')
    expect(guessType(['9'.repeat(66)])).toBe('varchar(255)')
    expect(guessType(['9'.repeat(300)])).toBe('text')
  })

  it('keeps every digit when one row in a column uses an exponent', () => {
    expect(guessType(['1e3', '9007199254740993'])).toBe('varchar(255)')
    expect(guessType(['0.12345678901234567890', '2e5'])).toBe('varchar(255)')
    expect(guessType(['9.007199254740993e15'])).toBe('varchar(255)')
    expect(guessType(['1e-400'])).toBe('varchar(255)')
    expect(guessType(['1e400'])).toBe('varchar(255)')
    expect(guessType(['-2.5e-3', '0', '0.125'])).toBe('double')
  })

  it('takes numbers with a zero in front for text, so a postcode keeps it', () => {
    expect(guessType(['01234', '98765'])).toBe('varchar(255)')
  })

  it('knows dates, times and JSON', () => {
    expect(guessType(['2026-01-02', null])).toBe('date')
    expect(guessType(['2026-01-02', '2026-01-02 03:04:05'])).toBe('datetime')
    expect(guessType(['2026-01-02T03:04:05.123', '2026-01-02 03:04:05.5'])).toBe('datetime(3)')
    expect(guessType(['12:30:00', '-838:59:59'])).toBe('time')
    expect(guessType(['{"a": 1}', '[1, 2]'])).toBe('json')
  })

  it('takes hex for bytes, as Hedgerow exports a binary value', () => {
    expect(guessType(['0xbeef', '0x00'])).toBe('varbinary(2)')
    expect(guessType(['0xbeef', 'beef'])).toBe('varchar(255)')
  })

  it('makes anything else text, long enough for the longest value', () => {
    expect(guessType(['Ann', '42'])).toBe('varchar(255)')
    expect(guessType(['x'.repeat(300)])).toBe('text')
    expect(guessType(['x'.repeat(20_000)])).toBe('mediumtext')
    expect(guessType([null, null])).toBe('varchar(255)')
  })

  it('reads a column of hundreds of thousands of values', () => {
    const many = (value: (n: number) => string) => Array.from({ length: 300_000 }, (_, n) => value(n))
    expect(guessType(many((n) => `${n}.5`))).toBe('decimal(7,1)')
    expect(guessType(many((n) => `row ${n}`))).toBe('varchar(255)')
    expect(guessType(many((n) => `2026-01-02 03:04:05.${n % 10}`))).toBe('datetime(1)')
    expect(guessType(many(() => '0xbeef'))).toBe('varbinary(2)')
  })
})
