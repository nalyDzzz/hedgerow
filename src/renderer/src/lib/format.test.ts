import { describe, expect, it } from 'vitest'
import { compactJson, copyText, formatJson, plainNumber } from './format'

describe('comparing numbers by their digits', () => {
  it('reads the same number the same way however it was written', () => {
    for (const written of ['7', '007', '+7', '7.0', '7.', ' 7 ', 7]) expect(plainNumber(written)).toBe('7')
    expect(plainNumber('12.50')).toBe('12.5')
    expect(plainNumber('.5')).toBe('0.5')
    expect(plainNumber('-0012.340')).toBe('-12.34')
    for (const zero of ['0', '-0', '0.00', '+.0', 0]) expect(plainNumber(zero)).toBe('0')
  })

  it('keeps every digit of a number too long for a double', () => {
    // As doubles these two are the same number.
    expect(Number('9007199254740993')).toBe(Number('9007199254740992'))
    expect(plainNumber('9007199254740993')).toBe('9007199254740993')
    expect(plainNumber('9007199254740992')).toBe('9007199254740992')
    expect(plainNumber('12345678901234567890.123456789000')).toBe('12345678901234567890.123456789')
  })

  it('answers nothing for what it cannot compare digit by digit', () => {
    for (const other of ['1e3', '0x1F', '', '.', 'seven', '1,000', null]) expect(plainNumber(other)).toBeNull()
  })
})

describe('what goes to the clipboard', () => {
  it('is the value as it is shown', () => {
    expect(copyText(null)).toBe('NULL')
    expect(copyText(42)).toBe('42')
    expect(copyText('text')).toBe('text')
    expect(copyText({ type: 'binary', bytes: 4, preview: 'deadbeef' })).toBe('0xdeadbeef')
  })

  it('says so when only the start of a binary value is loaded', () => {
    const start = 'ab'.repeat(32)
    expect(copyText({ type: 'binary', bytes: 4096, preview: start })).toBe(
      `0x${start}… (the first 32 of 4,096 bytes)`,
    )
  })
})

describe('putting JSON back on one line', () => {
  // As MySQL returns a JSON column.
  const stored = [
    '{"theme": "dark", "limits": {"burst": null, "daily": 10}, "languages": ["en", "de"]}',
    '[]',
    '{"a": {}, "b": [], "c": [{}, []]}',
    '{"note": "a, b: c", "quote": "say \\"hi\\", then: {go}", "path": "C:\\\\dir\\\\"}',
    '{"big": 12345678901234567890.123456789000, "exp": 1.5e+300, "neg": -0.0}',
    '"just text"',
  ]

  it('gives back what MySQL stored once the panel has formatted it', () => {
    for (const value of stored) expect(compactJson(formatJson(value))).toBe(value)
  })

  it('writes typed JSON the way MySQL writes it', () => {
    expect(compactJson('{\n\t"a" :1 ,\r\n  "b":[ 1,2 ]  }\n')).toBe('{"a": 1, "b": [1, 2]}')
  })

  it('leaves the spaces inside strings alone', () => {
    expect(compactJson('{ "a  b" : "  c ,\\" d " }')).toBe('{"a  b": "  c ,\\" d "}')
  })
})
