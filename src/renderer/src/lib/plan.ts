/** How a plan is laid out as rows, and how its figures are written. */
import type { PlanStep } from '@shared/driver'

/** One step as a row of the tree, where it stands and whether it has steps under it. */
export interface PlanRow {
  /** Where the step is: its place among the steps it stands with, and theirs above it, as in `0.1.0`. */
  key: string
  step: PlanStep
  depth: number
  /** The key of the step it feeds, or null for a step the statement starts from. */
  parent: string | null
}

/** The rows of a plan, depth first, leaving out the steps under one that is folded. */
export function planRows(steps: PlanStep[], folded: ReadonlySet<string> = new Set()): PlanRow[] {
  const rows: PlanRow[] = []
  const visit = (list: PlanStep[], depth: number, parent: string | null) => {
    list.forEach((step, index) => {
      const key = parent === null ? String(index) : `${parent}.${index}`
      rows.push({ key, step, depth, parent })
      if (!folded.has(key)) visit(step.inputs, depth + 1, key)
    })
  }
  visit(steps, 0, null)
  return rows
}

const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

/**
 * A row count, a cost or a time in milliseconds, as precise as it is worth
 * reading: whole numbers from 100 on, a few decimals below that, and only the
 * first figures of a very small one. Empty for none.
 */
export function formatFigure(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return ''
  if (value === 0) return '0'
  const size = Math.abs(value)
  if (size >= 100) return whole.format(value)
  if (size >= 10) return String(Number(value.toFixed(1)))
  if (size >= 1) return String(Number(value.toFixed(2)))
  if (size < 0.001) return value < 0 ? '>-0.001' : '<0.001'
  return String(Number(value.toPrecision(2)))
}

/** How long a measured step took in all: the database gives the time of one run of it, on average. */
export function totalMs(step: PlanStep): number | undefined {
  const measured = step.measured
  return measured && measured.loops > 0 ? measured.lastRowMs * measured.loops : undefined
}

/** The largest of a figure over every step of a plan, to draw the others against. Zero when none has it. */
export function largest(steps: PlanStep[], figure: (step: PlanStep) => number | undefined): number {
  let most = 0
  const visit = (list: PlanStep[]) => {
    for (const step of list) {
      most = Math.max(most, figure(step) ?? 0)
      visit(step.inputs)
    }
  }
  visit(steps)
  return most
}

/** Each kind of warning in a plan, with how many steps carry it, in the order they first come. */
export function flagCounts(steps: PlanStep[]): { label: string; count: number }[] {
  const counts = new Map<string, number>()
  const visit = (list: PlanStep[]) => {
    for (const step of list) {
      for (const flag of step.flags) counts.set(flag.label, (counts.get(flag.label) ?? 0) + 1)
      visit(step.inputs)
    }
  }
  visit(steps)
  return [...counts].map(([label, count]) => ({ label, count }))
}

/**
 * True when a measured step gave far more or far fewer rows than the database
 * expected: ten times or more, and by more than a handful. A database that
 * guesses that far off can pick a slow way to run a statement.
 */
export function misestimated(step: PlanStep): boolean {
  const measured = step.measured
  if (step.rows === undefined || !measured || measured.loops === 0) return false
  const [low, high] = [step.rows, measured.rows].sort((a, b) => a - b)
  return high - low > 10 && high >= Math.max(low, 1) * 10
}
