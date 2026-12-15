import { describe, expect, it } from 'vitest'
import { kindOfTyped } from './parameters'

describe('the kind a typed value is written as', () => {
  it('is a number for what reads as one', () => {
    for (const text of ['0', '7', '-12', '+3', '0.5', '.5', '-0.25', '10.', '1e3', '2.5E-4', ' 42 ', '9007199254740993']) {
      expect(kindOfTyped(text), text).toBe('number')
    }
  })

  it('is text for a value with a leading zero, which a code, a postcode or a phone number has', () => {
    for (const text of ['007', '00', '01234', '-07', '+012', '00.5', '0123e2']) {
      expect(kindOfTyped(text), text).toBe('text')
    }
  })

  it('is text for anything else', () => {
    for (const text of ['', ' ', 'abc', '1,000', '1 000', '0x1F', '12abc', 'NOW()', '1e', '.']) {
      expect(kindOfTyped(text), JSON.stringify(text)).toBe('text')
    }
  })
})
