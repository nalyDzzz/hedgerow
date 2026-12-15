/**
 * Writing the statements for MySQL's stored programs: procedures, functions,
 * triggers and events.
 *
 * MySQL cannot change the body of a procedure, a function or a trigger in
 * place. It is dropped and made again, so the statements that change one are
 * a DROP and the CREATE that the server itself gives for it, with its name
 * written in full. Each then means the same thing in whichever database the tab
 * that runs it is on.
 */
import type { ParameterInfo, ProgramKind, ProgramRef, ProgramScript, SchemaPlan } from '@shared/driver'
import { quoteIdentifier, quoteString, type SqlMode } from './sql'

/** The word MySQL has for each kind, as it follows CREATE, DROP and SHOW CREATE. */
export const PROGRAM_WORD: Record<ProgramKind, string> = {
  procedure: 'PROCEDURE',
  function: 'FUNCTION',
  trigger: 'TRIGGER',
  event: 'EVENT',
}

export function quoteProgram(program: ProgramRef): string {
  return `${quoteIdentifier(program.database)}.${quoteIdentifier(program.name)}`
}

/** A name as MySQL writes it in SHOW CREATE: quoted with backticks, or bare when it is a plain word. */
const NAME = '(?:`(?:[^`]|``)*`|[\\w$\\u0080-\\uffff]+)'
/** A user or a host in a DEFINER clause, quoted any of the ways MySQL takes. */
const ACCOUNT_PART = "(?:`(?:[^`]|``)*`|'(?:[^'\\\\]|''|\\\\.)*'|\"(?:[^\"\\\\]|\"\"|\\\\.)*\"|[^\\s@=]+)"

/**
 * The start of a definition as SHOW CREATE gives it, up to the name of what it
 * makes: `CREATE DEFINER=`root`@`%` PROCEDURE `name``. The name may already
 * stand after its database's.
 */
const HEAD = new RegExp(
  `^(\\s*CREATE\\s+(?:DEFINER\\s*=\\s*(${ACCOUNT_PART}(?:\\s*@\\s*${ACCOUNT_PART})?)\\s+)?(?:AGGREGATE\\s+)?` +
    `(PROCEDURE|FUNCTION|TRIGGER|EVENT)\\s+)(${NAME}(?:\\s*\\.\\s*${NAME})?)`,
  'i',
)

/** A name after its database's. */
const QUALIFIED = new RegExp(`^(${NAME})\\s*\\.\\s*(${NAME})$`)

function unquote(name: string): string {
  return name.startsWith('`') ? name.slice(1, -1).replaceAll('``', '`') : name
}

/** A user or host as it stands in a DEFINER clause, without its quotes. */
function unquoteAccount(part: string): string {
  const quote = part[0]
  if (quote === '`') return part.slice(1, -1).replaceAll('``', '`')
  if (quote === "'" || quote === '"') {
    return part
      .slice(1, -1)
      .replaceAll(quote + quote, quote)
      .replace(/\\(.)/g, '$1')
  }
  return part
}

/**
 * A definition from SHOW CREATE with the name of what it makes written after
 * its database's, so that it makes it there whichever database the session is
 * on. A trigger's table is then looked for in that database too. Null when the
 * definition does not start the way the server writes one, or names something
 * else, and could only be changed on the strength of a guess.
 */
export function qualifiedDefinition(definition: string, program: ProgramRef): string | null {
  const head = HEAD.exec(definition)
  if (!head || head[3].toUpperCase() !== PROGRAM_WORD[program.kind]) return null
  const written = head[4]
  const inFull = QUALIFIED.exec(written)
  // Already in full, as long as it is the right one.
  if (inFull) return unquote(inFull[1]) === program.database && unquote(inFull[2]) === program.name ? definition : null
  if (unquote(written) !== program.name) return null
  return head[1] + quoteProgram(program) + definition.slice(head[0].length)
}

/**
 * Whom a definition from SHOW CREATE names as its definer, as `user@host`, the
 * way CURRENT_USER() gives one. Null when it names none.
 */
export function definerOf(definition: string): string | null {
  const head = HEAD.exec(definition)
  if (!head?.[2]) return null
  const at = new RegExp(`^(${ACCOUNT_PART})(?:\\s*@\\s*(${ACCOUNT_PART}))?$`).exec(head[2])
  if (!at) return null
  return at[2] === undefined ? unquoteAccount(at[1]) : `${unquoteAccount(at[1])}@${unquoteAccount(at[2])}`
}

/** What a session found out about a program and itself, to say what making it again would not keep. */
export interface SourceContext {
  /** The sql_mode the program was made with, and the one the session has. */
  sqlMode: { program: string; session: string }
  /** An event's time zone, and the session's. Absent for anything else. */
  timeZone?: { program: string; session: string }
  /** The definer, as `user@host`, when it is not the user the session signs in as and that user cannot name another. */
  foreignDefiner?: string
  /** For a trigger, when the same change to its table sets off another trigger after it: what that change is. */
  triggersAfter?: { table: string; timing: 'before' | 'after'; event: 'insert' | 'update' | 'delete' }
  mode: SqlMode
}

/**
 * True when two sql_modes would read and run a program the same way. The MySQL
 * library this driver uses asks for IGNORE_SPACE in every session it opens, so
 * a program made anywhere else lacks it, and one made from the app has it. It
 * only lets a space stand between a function's name and its bracket, so it is
 * not counted.
 */
export function sameSqlMode(a: string, b: string): boolean {
  const words = (mode: string) =>
    mode
      .toUpperCase()
      .split(',')
      .map((word) => word.trim())
      .filter((word) => word && word !== 'IGNORE_SPACE')
      .sort()
      .join(',')
  return words(a) === words(b)
}

/**
 * The statements that make a program again as it is: a DROP, then its
 * definition. `definition` is what SHOW CREATE gave for it.
 */
export function sourceScript(program: ProgramRef, definition: string, context: SourceContext): ProgramScript {
  const kind = program.kind
  const drop = `DROP ${PROGRAM_WORD[program.kind]} IF EXISTS ${quoteProgram(program)}`
  const qualified = qualifiedDefinition(definition, program)
  // A definition this cannot put the database's name into is made in the database the session is on.
  const statements = qualified ? [drop, qualified] : [`USE ${quoteIdentifier(program.database)}`, drop, definition]

  const notes = [
    program.kind === 'event'
      ? 'The event is dropped and made again, so that any part of it can be changed.'
      : `MySQL cannot change a ${kind} in place, so it is dropped and made again.`,
    `If the CREATE fails, the ${kind} is gone until it runs.`,
  ]
  if (context.foreignDefiner) {
    notes.push(
      `Its definer is ${context.foreignDefiner}. Making it again with that definer takes the SET_ANY_DEFINER ` +
        'privilege (SET_USER_ID before MySQL 8.2), which this user does not appear to have, and without it the ' +
        'CREATE fails after the DROP has run. Take DEFINER out of the CREATE to make it with this user as its definer.',
    )
  }
  // The statement to run goes on a line of its own, where it can be copied whole.
  if (!sameSqlMode(context.sqlMode.program, context.sqlMode.session)) {
    notes.push(
      "It was made under another sql_mode than this connection's. To make it again the same way, run this first:\n" +
        `SET SESSION sql_mode = ${quoteString(context.sqlMode.program, context.mode)};`,
    )
  }
  if (context.timeZone && context.timeZone.program !== context.timeZone.session) {
    notes.push(
      `Its times are in the time zone ${quoteString(context.timeZone.program, context.mode)}, not this ` +
        "connection's. To make it again with the same times, run this first:\n" +
        `SET SESSION time_zone = ${quoteString(context.timeZone.program, context.mode)};`,
    )
  }
  if (context.triggersAfter) {
    const { table, timing, event } = context.triggersAfter
    const change = event === 'insert' ? 'an insert into' : event === 'update' ? 'an update of' : 'a delete from'
    notes.push(
      `Another trigger runs ${timing} ${change} \`${table}\` after this one. Made again, this one runs last ` +
        'of them. FOLLOWS or PRECEDES in the CREATE puts it back in its place.',
    )
  }
  return { statements, notes }
}

/**
 * The words MySQL reads as a value when one stands alone. A parameter can be
 * given one of them as its name, quoted, and left bare in a call it would be
 * passed as that value, where the call should fail until a value is put in.
 * Every other keyword, bare, is a name the server does not know or a mistake
 * in the statement, which fails either way.
 */
export const VALUE_WORDS: ReadonlySet<string> = new Set([
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'CURRENT_USER',
  'FALSE',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'NULL',
  'TRUE',
  'UTC_DATE',
  'UTC_TIME',
  'UTC_TIMESTAMP',
])

/** A plain word can stand bare as a name, unless MySQL reads it as a value. Anything else is quoted. */
function bare(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !VALUE_WORDS.has(name.toUpperCase())
    ? name
    : quoteIdentifier(name)
}

/** A type in a comment. A type cannot hold the end of one, but an ENUM's values can. */
function typeNote(text: string): string {
  return `/* ${text.replaceAll('*/', '* /')} */`
}

/**
 * The statements that run a procedure, or a function. Each value it takes is
 * held by the parameter's name, which the server does not know, so the
 * statement fails until a value is put in its place. A value that comes back
 * out goes into a user variable named after the parameter, and a SELECT after
 * the CALL shows it.
 */
export function callScript(program: ProgramRef, parameters: ParameterInfo[]): ProgramScript {
  const before: string[] = []
  const after: string[] = []
  const args = parameters.map((parameter) => {
    if (parameter.mode === 'in') return `${bare(parameter.name)} ${typeNote(parameter.dataType)}`
    const variable = `@${bare(parameter.name)}`
    if (parameter.mode === 'inout') before.push(`${variable} = ${bare(parameter.name)} ${typeNote(parameter.dataType)}`)
    after.push(variable)
    return `${variable} ${typeNote(`${parameter.mode.toUpperCase()} ${parameter.dataType}`)}`
  })
  const list = args.length > 1 ? `(\n  ${args.join(',\n  ')}\n)` : `(${args.join('')})`
  // A function's value is shown under its name, not under the whole call with its comments.
  const call =
    program.kind === 'function'
      ? `SELECT ${quoteProgram(program)}${list} AS ${quoteIdentifier(program.name)}`
      : `CALL ${quoteProgram(program)}${list}`

  const statements = [...(before.length > 0 ? [`SET ${before.join(', ')}`] : []), call]
  if (after.length > 0) statements.push(`SELECT ${after.join(', ')}`)

  const notes: string[] = []
  if (parameters.some((parameter) => parameter.mode !== 'out')) {
    notes.push("Put a value in place of each parameter's name, then run it.")
  }
  if (after.length > 0) {
    notes.push(`What it gives back in ${after.join(', ')} is shown by the SELECT after the CALL.`)
  }
  return { statements, notes }
}

/** When an event runs, in words: `every 1 day`, `at 2026-01-01 03:00:00`. */
export function eventSchedule(
  type: string,
  executeAt: unknown,
  intervalValue: unknown,
  intervalField: unknown,
): string {
  if (type.toUpperCase() === 'ONE TIME') return `at ${String(executeAt)}`
  return `every ${String(intervalValue)} ${String(intervalField).toLowerCase()}`
}

/** The statement that drops a program, with what that loses. */
export function dropProgramPlan(program: ProgramRef): SchemaPlan {
  const name = `\`${program.name}\``
  const lost =
    program.kind === 'trigger'
      ? 'Changes to its table no longer set it off.'
      : program.kind === 'event'
        ? 'It does not run again.'
        : 'Anything that calls it fails from then on.'
  return {
    statements: [`DROP ${PROGRAM_WORD[program.kind]} ${quoteProgram(program)}`],
    warnings: [`${name} is deleted, and that cannot be undone. ${lost}`],
  }
}
