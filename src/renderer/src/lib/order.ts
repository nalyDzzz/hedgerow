/**
 * Ordering the rows of a result where they are, without asking the database.
 *
 * A value is compared as what it is, not as the text it arrived as: a BIGINT or
 * a DECIMAL has more digits than a JavaScript number keeps, so numbers are
 * compared digit by digit. Text is the one kind that cannot be ordered the way
 * the database would: that depends on the column's collation, which a result
 * does not carry. `orderIsExact` says which is which, so the screen can too.
 */
import type { CellValue, ResultColumn } from '@shared/driver'
import { cellText } from './format'

/** The column the loaded rows are ordered by, as its place in the result. */
export interface LocalOrder {
  column: number
  direction: 'asc' | 'desc'
}

/**
 * False for a column the loaded rows cannot be ordered by. Only the first
 * bytes of a binary value are loaded, and two values that start alike could
 * not be told apart.
 */
export function canOrder(column: ResultColumn): boolean {
  return column.kind !== 'binary'
}

/**
 * True when ordering the loaded rows by this column gives the order the
 * database would give them. Numbers, dates and times have one order. Text has
 * as many as there are collations, and an ENUM is ordered by its place in a
 * list that is not loaded.
 */
export function orderIsExact(column: ResultColumn): boolean {
  return column.kind === 'number' || column.kind === 'datetime'
}

/** A number as its digits either side of the point, with nothing that does not change its value. */
interface Digits {
  negative: boolean
  whole: string
  fraction: string
}

/** More than a DOUBLE can have. Past this a value is not taken apart, so a made-up exponent cannot ask for endless zeros. */
const MAX_EXPONENT = 400

/**
 * Takes a number apart without turning it into a JavaScript number, which
 * would round a long one. An exponent is worked into the digits, since a
 * DOUBLE can arrive written with one. Null for anything else.
 */
export function digitsOf(value: string | number): Digits | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim())
  if (!match || (match[2] === '' && !match[3])) return null
  let whole = match[2]
  let fraction = match[3] ?? ''
  const shift = Number(match[4] ?? 0)
  if (Math.abs(shift) > MAX_EXPONENT) return null
  if (shift > 0) {
    const moved = fraction.padEnd(shift, '0')
    whole += moved.slice(0, shift)
    fraction = moved.slice(shift)
  } else if (shift < 0) {
    const moved = whole.padStart(-shift, '0')
    fraction = moved.slice(moved.length + shift) + fraction
    whole = moved.slice(0, moved.length + shift)
  }
  whole = whole.replace(/^0+/, '')
  fraction = fraction.replace(/0+$/, '')
  // Zero has no sign: -0 and 0 are one value.
  return { negative: match[1] === '-' && (whole !== '' || fraction !== ''), whole, fraction }
}

/** Below zero when `a` is the lower number, above when it is the higher, zero when they are the same. */
export function compareDigits(a: Digits, b: Digits): number {
  if (a.negative !== b.negative) return a.negative ? -1 : 1
  let size: number
  if (a.whole.length !== b.whole.length) size = a.whole.length - b.whole.length
  // Equally long, so the digits compare the way the numbers do.
  else if (a.whole !== b.whole) size = a.whole < b.whole ? -1 : 1
  // No zeros at the end, so the one that carries on where the other stops is the larger.
  else size = a.fraction === b.fraction ? 0 : a.fraction < b.fraction ? -1 : 1
  return a.negative ? -size : size
}

/** A TIME as a count of microseconds. It runs to 838 hours either side of zero, so it does not sort as text. */
function microseconds(value: string): number | null {
  const match = /^(-?)(\d+):(\d\d):(\d\d)(?:\.(\d{1,6}))?$/.exec(value.trim())
  if (!match) return null
  const seconds = (Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4])
  const count = seconds * 1_000_000 + Number((match[5] ?? '').padEnd(6, '0'))
  return match[1] ? -count : count
}

function byCodeUnit(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}

/**
 * The order of a dictionary, with no language's own rules on top: the same on
 * every computer, whatever language it is set to.
 */
const dictionary = new Intl.Collator('und')

/** What a value is compared by. One that could not be read as its column's kind goes after those that could, as text. */
type Key = number | Digits | string | { unread: string }

function isUnread(key: Key): key is { unread: string } {
  return typeof key === 'object' && 'unread' in key
}

type Compare = (a: Key, b: Key) => number

const byNumber = ((a: number, b: number) => a - b) as Compare

/** How the values of one column are compared: what each is turned into first, and how two of those compare. */
function comparison(
  column: ResultColumn,
  values: CellValue[],
): { key(value: Exclude<CellValue, null>): Key; compare: Compare } {
  const text = (value: Exclude<CellValue, null>) => (typeof value === 'object' ? cellText(value) : String(value))

  if (column.kind === 'number') {
    // The usual case, and the quick one: every value fits a JavaScript number and arrived as one.
    if (values.every((value) => value === null || (typeof value === 'number' && Number.isFinite(value)))) {
      return { key: (value) => value as number, compare: byNumber }
    }
    return {
      key: (value) => (typeof value === 'object' ? null : digitsOf(value)) ?? { unread: text(value) },
      compare: compareDigits as Compare,
    }
  }
  if (column.kind === 'datetime' && column.dbType === 'TIME') {
    return {
      key: (value) => (typeof value === 'string' ? microseconds(value) : null) ?? { unread: text(value) },
      compare: byNumber,
    }
  }
  // A date is written year first with every part at full width, so its text sorts as the date does.
  if (column.kind === 'datetime') return { key: text, compare: byCodeUnit as Compare }
  return { key: text, compare: dictionary.compare as Compare }
}

/**
 * The rows of a result, by their number in it, in the order of one column's
 * values. NULL counts as the lowest value, so it comes first going up and last
 * going down. Rows that hold the same value keep the order they were loaded in.
 */
export function orderRows(rows: CellValue[][], column: ResultColumn, at: number, direction: 'asc' | 'desc'): number[] {
  const values = rows.map((row) => row[at] ?? null)
  const { key, compare } = comparison(column, values)
  const keys = values.map((value) => (value === null ? null : key(value)))
  const sign = direction === 'desc' ? -1 : 1

  return rows
    .map((_, index) => index)
    .sort((left, right) => {
      const a = keys[left]
      const b = keys[right]
      if (a === null || b === null) return a === b ? 0 : a === null ? -sign : sign
      if (isUnread(a) || isUnread(b)) {
        if (isUnread(a) && isUnread(b)) return byCodeUnit(a.unread, b.unread) * sign
        return isUnread(a) ? sign : -sign
      }
      return compare(a, b) * sign
    })
}
