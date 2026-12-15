/**
 * What happens to statements between Run and the server. Each check sees the
 * statements the check before it let through, and either hands on statements
 * to send or holds them all back, as when the person says no to a question.
 * Nothing is sent until every check has let the statements through.
 */
import { create } from 'zustand'
import type { DriverId, EveryRowChange, ParameterValue } from '@shared/driver'

/** A statement that would change every row of a table, as the driver found it. */
export interface EveryRowStatement {
  /** Its place among the statements that were to run, from 0. */
  index: number
  sql: string
  change: EveryRowChange
}

/**
 * What statements are checked for: to run them, or to show the plan of one, as
 * Explain does without running it and Explain Analyze does by running it.
 */
export type RunPurpose = 'run' | 'explain' | 'analyze'

/** The values for the parameters of statements, as they will be written in. */
export interface ParametersQuestion {
  kind: 'parameters'
  /** What the statements are for once the values are in. */
  purpose: RunPurpose
  /** The name of the connection the statements would run on. */
  connection: string
  /** The database the tab is in. */
  database: string | null
  driver: DriverId
  /** How the session that runs them reads a backslash in a string. The values are written for it. */
  backslashEscapes: boolean
  /** The statements as they were written, with their parameters. */
  statements: string[]
  /** The names of the parameters, each once, in the order they first appear. */
  names: string[]
  /** The values the tab last ran parameters with, by name. */
  values: Record<string, ParameterValue>
}

/** A question asked before statements run. The dialog for its kind answers it. */
export type RunQuestion =
  | ParametersQuestion
  | {
      kind: 'every-row'
      /** The name of the connection the statements would run on. */
      connection: string
      /** The database the tab is in. */
      database: string | null
      /** How many statements were to run. */
      total: number
      statements: EveryRowStatement[]
    }

/** The question that is open, if one is. */
export const useRunQuestion = create<{ question: RunQuestion | null }>(() => ({ question: null }))

/** Hands the answer to whoever asked the open question. */
let pending: ((answer: unknown) => void) | null = null

/** Shows a question and waits for its answer. Null is the answer that runs nothing. */
function ask<Answer>(question: RunQuestion): Promise<Answer | null> {
  // Only one question is open at a time. One still open is answered no.
  pending?.(null)
  useRunQuestion.setState({ question })
  return new Promise((resolve) => {
    pending = (answer) => resolve(answer as Answer | null)
  })
}

function settle(answer: unknown): void {
  const resolve = pending
  pending = null
  useRunQuestion.setState({ question: null })
  resolve?.(answer)
}

/** Answers the question about statements that change every row: run them all, or none of them. */
export function answerEveryRow(run: boolean): void {
  settle(run ? true : null)
}

/** The answer to the question about parameters: the values given, and the statements they make. */
export interface FilledParameters {
  values: Record<string, ParameterValue>
  /** The statements with the values written in, as they were shown. These are the ones that run. */
  statements: string[]
}

/** Answers the question about parameters, or with null runs nothing. */
export function answerParameters(answer: FilledParameters | null): void {
  settle(answer)
}

/** The statements a question's parameters make with these values, written by the driver. Rejects when a value cannot be written. */
export function fillIn(question: ParametersQuestion, values: Record<string, ParameterValue>): Promise<string[]> {
  return window.api.drivers.fillParameters(question.driver, question.statements, values, question.backslashEscapes)
}

/** What a check is given: the statements as the checks before it left them, and where they would run. */
export interface PendingRun {
  tabId: string
  /** Left out, they are to run. */
  purpose?: RunPurpose
  driver: DriverId
  /** The name of the connection they would run on. */
  connection: string
  database: string | null
  statements: string[]
  /**
   * How the session that runs them reads a backslash in a string, as a session on the
   * connection last said. Null when none has said yet.
   */
  backslashEscapes: boolean | null
  /** Opens the session they would run on, if it is not open, and gives how it reads a backslash. */
  openSession(): Promise<boolean>
  /** The values the tab last ran parameters with, by name. */
  parameters: Record<string, ParameterValue>
  /** Keeps values given for parameters, for the tab's next run. */
  remember(values: Record<string, ParameterValue>): void
}

/**
 * One check before running. Gives the statements to hand on, or null to run
 * nothing. It hands on one statement for each it was given, in the same order,
 * so that each statement sent can be told which one was written.
 */
type Check = (run: PendingRun) => Promise<string[] | null>

/**
 * Asks for the values of the parameters the statements have, such as
 * `${customer}`, and writes them in. A batch is asked about once, and a name
 * used twice has one value. The statements in the editor keep their parameters.
 */
const fillInParameters: Check = async (run) => {
  const find = (backslashEscapes: boolean) =>
    window.api.drivers.findParameters(run.driver, run.statements, backslashEscapes)
  let backslashEscapes = run.backslashEscapes
  if (backslashEscapes === null) {
    // How a value is written depends on how the session reads a backslash, and no session has said
    // yet. Statements without a parameter either way need no session to find that out. Others wait
    // for the session to open and say, so that the values are written for it and shown as they will be sent.
    const [escaping, plain] = await Promise.all([find(true), find(false)])
    if (escaping.length === 0 && plain.length === 0) return run.statements
    backslashEscapes = await run.openSession()
  }
  const names = await find(backslashEscapes)
  if (names.length === 0) return run.statements
  const answer = await ask<FilledParameters>({
    kind: 'parameters',
    purpose: run.purpose ?? 'run',
    connection: run.connection,
    database: run.database,
    driver: run.driver,
    backslashEscapes,
    statements: run.statements,
    names,
    values: run.parameters,
  })
  if (!answer) return null
  run.remember(answer.values)
  return answer.statements
}

/**
 * Asks before statements that would change every row of a table. A batch is asked about once, for all of them.
 * Not for a plan: Explain runs nothing, and Explain Analyze asks a question of its own before it runs a
 * statement that does more than read. One question is enough.
 */
const askAboutEveryRow: Check = async (run) => {
  if ((run.purpose ?? 'run') !== 'run') return run.statements
  const checks = await window.api.drivers.checkStatements(run.driver, run.statements)
  const statements = run.statements.flatMap((sql, index): EveryRowStatement[] => {
    const change = checks[index]?.everyRow
    return change ? [{ index, sql, change }] : []
  })
  if (statements.length === 0) return run.statements
  const yes = await ask<true>({
    kind: 'every-row',
    connection: run.connection,
    database: run.database,
    total: run.statements.length,
    statements,
  })
  return yes ? run.statements : null
}

/**
 * The checks, in the order they are made. A check sees what the ones before it
 * handed on, so one that reads the statements, as the question about every row
 * does, comes after any that changes them.
 */
const CHECKS: Check[] = [fillInParameters, askAboutEveryRow]

/** Tabs whose statements are being checked. */
const checking = new Set<string>()

/**
 * Takes statements through every check before they run. Gives the statements
 * to send, or null when a check held them back, or when the tab's statements
 * are already being checked: a second Run while a question is on its way is
 * not a second run. Rejects when a check could not be made.
 */
export async function checkBeforeRunning(run: PendingRun): Promise<string[] | null> {
  if (checking.has(run.tabId)) return null
  checking.add(run.tabId)
  try {
    let statements = run.statements
    for (const check of CHECKS) {
      const next = await check({ ...run, statements })
      if (!next) return null
      if (next.length !== statements.length) throw new Error('A check gave back a different number of statements.')
      statements = next
    }
    return statements
  } finally {
    checking.delete(run.tabId)
  }
}
