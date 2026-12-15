import { describe, expect, it } from 'vitest'
import { placeStatement, terminated, whenRan } from './history'

describe('ending a statement from the history', () => {
  it('adds the semicolon history leaves off', () => {
    expect(terminated('SELECT 1')).toBe('SELECT 1;')
    expect(terminated('  SELECT *\nFROM orders\n')).toBe('SELECT *\nFROM orders;')
  })

  it('leaves one that has a semicolon, and an empty one, as they are', () => {
    expect(terminated('SELECT 1;')).toBe('SELECT 1;')
    expect(terminated('   ')).toBe('')
  })

  it('puts the semicolon on a line of its own after a line comment', () => {
    expect(terminated('SELECT 1 -- the first')).toBe('SELECT 1 -- the first\n;')
    expect(terminated('SELECT 1 # the first')).toBe('SELECT 1 # the first\n;')
  })

  it('ends a stored program after its body', () => {
    const body = 'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND'
    expect(terminated(body)).toBe(`${body};`)
  })
})

describe('placing a statement in the editor', () => {
  const insertAt = (doc: string, at: number, statement: string, to = at) => {
    const place = placeStatement(doc, at, to, statement)
    const text = doc.slice(0, place.from) + place.insert + doc.slice(place.to)
    return { text, selected: text.slice(place.anchor, place.head) }
  }

  it('fills an empty editor with the statement alone', () => {
    expect(insertAt('', 0, 'SELECT 1;')).toEqual({ text: 'SELECT 1;', selected: 'SELECT 1;' })
  })

  it('sets it apart from the text before and after it by an empty line', () => {
    expect(insertAt('SELECT 1;', 9, 'SELECT 2;').text).toBe('SELECT 1;\n\nSELECT 2;')
    expect(insertAt('SELECT 1;', 0, 'SELECT 2;').text).toBe('SELECT 2;\n\nSELECT 1;')
    expect(insertAt('SELECT 1;\n', 10, 'SELECT 2;').text).toBe('SELECT 1;\n\nSELECT 2;')
    expect(insertAt('SELECT 1;\n\nSELECT 3;', 10, 'SELECT 2;')).toEqual({
      text: 'SELECT 1;\n\nSELECT 2;\n\nSELECT 3;',
      selected: 'SELECT 2;',
    })
  })

  it('takes the place of what was selected', () => {
    const doc = 'SELECT 1;\nSELECT old;\nSELECT 3;'
    expect(insertAt(doc, 10, 'SELECT 2;', 21)).toEqual({
      text: 'SELECT 1;\n\nSELECT 2;\n\nSELECT 3;',
      selected: 'SELECT 2;',
    })
  })
})

describe('saying when a statement ran', () => {
  const now = new Date(2026, 11, 15, 16, 30).getTime()
  const said = (date: Date) => whenRan(date.getTime(), now).replace(/\s/g, ' ')

  it('gives the time for today', () => {
    expect(said(new Date(2026, 11, 15, 9, 5))).toBe('9:05 AM')
  })

  it('gives the day and time for earlier this year', () => {
    expect(said(new Date(2026, 11, 14, 23, 59))).toBe('Dec 14, 11:59 PM')
    expect(said(new Date(2026, 0, 2, 8, 0))).toBe('Jan 2, 8:00 AM')
  })

  it('gives the date for an earlier year', () => {
    expect(said(new Date(2025, 11, 15, 16, 30))).toBe('Dec 15, 2025')
  })
})
