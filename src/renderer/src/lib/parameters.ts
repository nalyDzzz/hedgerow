import type { ParameterValue } from '@shared/driver'

/**
 * A number as a person types one, with no leading zero: `0`, `0.5` and `-12` are numbers,
 * and `007` is not. A code, a postcode or a phone number keeps its leading zeros, and is text.
 */
const NUMBER = /^\s*[+-]?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i

/**
 * The kind a value is written as until one is picked for it: a number when it reads as one,
 * and text otherwise. Compared with a text column, a value written as a number matches
 * every text that reads as the same number, so `007` would find `7` and `07` too.
 */
export function kindOfTyped(text: string): Exclude<ParameterValue['kind'], 'sql'> {
  return NUMBER.test(text) ? 'number' : 'text'
}
