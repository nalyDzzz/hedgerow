/**
 * What happens to statements between Run and the server. Each check sees the
 * statements the check before it let through, and either hands on statements
 * to send or holds them all back, as when the person says no to a question.
 * Nothing is sent until every check has let the statements through.
 */
import { create } from 'zustand'
import type { DriverId, EveryRowChange } from '@shared/driver'

/** A statement that would change every row of a table, as the driver found it. */
export interface EveryRowStatement {
  /** Its place among the statements that were to run, from 0. */
  index: number
  sql: string
  change: EveryRowChange
}

/** A question asked before statements run. The dialog for its kind answers it. */
export type RunQuestion = {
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

/** What a check is given: the statements as the checks before it left them, and where they would run. */
export interface PendingRun {
  tabId: string
  driver: DriverId
  /** The name of the connection they would run on. */
  connection: string
  database: string | null
  statements: string[]
}

/** One check before running. Gives the statements to hand on, or null to run nothing. */
type Check = (run: PendingRun) => Promise<string[] | null>

/** Asks before statements that would change every row of a table. A batch is asked about once, for all of them. */
const askAboutEveryRow: Check = async (run) => {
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
const CHECKS: Check[] = [askAboutEveryRow]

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
      statements = next
    }
    return statements
  } finally {
    checking.delete(run.tabId)
  }
}
