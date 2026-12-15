import { splitStatements } from './sql'

/**
 * A statement from the history as it goes back into an editor: ended by a semicolon, so
 * that it does not run on into what follows it. History keeps statements without one.
 */
export function terminated(statement: string, backslashEscapes = true): string {
  const text = statement.trim()
  if (text === '' || text.endsWith(';')) return text
  // A semicolon after a line comment would be part of the comment, and end nothing.
  const read = splitStatements(`${text};`, backslashEscapes)
  return read.length === 1 && read[0] === text ? `${text};` : `${text}\n;`
}

/** Where a statement goes in an editor's text, what goes there, and what is selected afterwards. */
export interface Placement {
  from: number
  to: number
  insert: string
  anchor: number
  head: number
}

/**
 * Puts `statement` in place of the text from `from` to `to`, with an empty line between
 * it and any text before or after it, and selects the statement alone.
 */
export function placeStatement(doc: string, from: number, to: number, statement: string): Placement {
  const before = doc.slice(0, from)
  const after = doc.slice(to)
  const lead = before.trim() === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
  const trail = after.trim() === '' || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'
  const anchor = from + lead.length
  return { from, to, insert: lead + statement + trail, anchor, head: anchor + statement.length }
}

const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
const dayAndTime = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

/** When a statement ran, as briefly as can be told apart: the time today, the day this year, and the date before that. */
export function whenRan(ranAt: number, now: number = Date.now()): string {
  const then = new Date(ranAt)
  const today = new Date(now)
  if (then.getFullYear() !== today.getFullYear()) return day.format(then)
  if (then.getMonth() === today.getMonth() && then.getDate() === today.getDate()) return time.format(then)
  return dayAndTime.format(then)
}
