/**
 * The count, sum, average, lowest and highest of selected cells.
 *
 * A DECIMAL or a large integer arrives as text so that every digit is kept,
 * and a JavaScript number would lose some: 0.1 + 0.2 is not 0.3 in one, and a
 * BIGINT past 2^53 is rounded. So the numbers are added up as whole numbers of
 * their smallest unit, in BigInt, and the answers are written out digit by digit.
 */
import type { CellValue, ResultColumn } from '@shared/driver'
import { compareDigits, digitsOf } from './order'

/** What the selected cells come to. */
export interface Figures {
  /** Cells that hold a value, which leaves out NULL. */
  count: number
  /** Cells that hold NULL. */
  nulls: number
  /** Cells that hold a value that is not a number, such as text, or a number of another column kind. */
  notNumbers: number
  /** Present when at least one cell holds a number. */
  numbers?: {
    count: number
    /** The sum, exact, with as many places after the point as the value that has the most. */
    sum: string
    /**
     * The average, with four places more than the sum, as MySQL's AVG gives it.
     * Rounded half away from zero when it does not come out in that many, which `exact` says.
     */
    average: string
    exact: boolean
    /** The lowest and highest values, as they are shown. */
    min: string
    max: string
  }
}

/** How many more places an average has than the values it is worked out from, as in MySQL. */
const AVERAGE_PLACES = 4

/** A number as it was written, after the point, when it was written without an exponent. */
function placesWritten(text: string): number {
  return /^[^e]*\.(\d+)$/i.exec(text)?.[1].length ?? 0
}

/** Writes a count of units of 10^-places as a decimal number. */
function written(units: bigint, places: number): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString().padStart(places + 1, '0')
  const whole = digits.slice(0, digits.length - places)
  const fraction = places > 0 ? `.${digits.slice(digits.length - places)}` : ''
  return `${negative ? '-' : ''}${whole}${fraction}`
}

/** Leaves out zeros at the end of a decimal, but keeps at least `places` after the point. */
function trimmed(text: string, places: number): string {
  const point = text.indexOf('.')
  if (point < 0) return text
  let end = text.length
  while (end > point + 1 + places && text[end - 1] === '0') end -= 1
  return text.slice(0, end === point + 1 ? point : end)
}

/**
 * The figures for a block of cells: `rows` hold the values of `columns`, in that
 * order. A value counts as a number when its column holds numbers and it is
 * written as one, so text that looks like a number does not. An undefined
 * value is a cell of a new row that has not been given one, and is not counted.
 */
export function aggregate(columns: ResultColumn[], rows: (CellValue | undefined)[][]): Figures {
  const figures: Figures = { count: 0, nulls: 0, notNumbers: 0 }
  const numbers: { digits: NonNullable<ReturnType<typeof digitsOf>>; text: string }[] = []
  let places = 0

  for (const row of rows) {
    row.forEach((value, at) => {
      if (value === undefined) return
      if (value === null) {
        figures.nulls += 1
        return
      }
      figures.count += 1
      const digits = columns[at]?.kind === 'number' && typeof value !== 'object' ? digitsOf(value) : null
      if (!digits) {
        figures.notNumbers += 1
        return
      }
      const text = String(value).trim()
      numbers.push({ digits, text })
      places = Math.max(places, digits.fraction.length, placesWritten(text))
    })
  }
  if (numbers.length === 0) return figures

  let sum = 0n
  let [min, max] = [numbers[0], numbers[0]]
  for (const number of numbers) {
    const { negative, whole, fraction } = number.digits
    const units = BigInt(`${whole || '0'}${fraction.padEnd(places, '0')}`)
    sum += negative ? -units : units
    if (compareDigits(number.digits, min.digits) < 0) min = number
    if (compareDigits(number.digits, max.digits) > 0) max = number
  }

  // The sum in units four places smaller, divided, and rounded half away from zero.
  const count = BigInt(numbers.length)
  const scaled = sum * 10n ** BigInt(AVERAGE_PLACES)
  let quotient = scaled / count
  const remainder = scaled % count
  const half = (remainder < 0n ? -remainder : remainder) * 2n >= count
  if (half) quotient += scaled < 0n ? -1n : 1n

  const average = written(quotient, places + AVERAGE_PLACES)
  figures.numbers = {
    count: numbers.length,
    sum: written(sum, places),
    // Worked out exactly, it needs no more places than the values have, and the zeros after them say nothing.
    average: remainder === 0n ? trimmed(average, places) : average,
    exact: remainder === 0n,
    min: min.text,
    max: max.text,
  }
  return figures
}
