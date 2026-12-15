import { describe, expect, it } from 'vitest'
import type { PlanStep } from '@shared/driver'
import { flagCounts, formatFigure, largest, misestimated, planRows, totalMs } from './plan'

function step(operation: string, inputs: PlanStep[] = [], extra: Partial<PlanStep> = {}): PlanStep {
  return { operation, flags: [], details: [], inputs, ...extra }
}

const plan = [
  step('Nested loop inner join', [step('Table scan on a'), step('Index lookup on b', [step('Materialize', [step('Scan')])])]),
  step('Select #2'),
]

describe('planRows', () => {
  it('lays the steps out depth first, each under the one it feeds', () => {
    expect(planRows(plan).map((row) => [row.key, row.depth, row.parent, row.step.operation])).toEqual([
      ['0', 0, null, 'Nested loop inner join'],
      ['0.0', 1, '0', 'Table scan on a'],
      ['0.1', 1, '0', 'Index lookup on b'],
      ['0.1.0', 2, '0.1', 'Materialize'],
      ['0.1.0.0', 3, '0.1.0', 'Scan'],
      ['1', 0, null, 'Select #2'],
    ])
  })

  it('leaves out what is under a folded step, and keeps the step', () => {
    expect(planRows(plan, new Set(['0.1'])).map((row) => row.key)).toEqual(['0', '0.0', '0.1', '1'])
    expect(planRows(plan, new Set(['0'])).map((row) => row.key)).toEqual(['0', '1'])
  })
})

describe('formatFigure', () => {
  it('writes each figure as precisely as it is worth reading', () => {
    expect(formatFigure(16045.8564453125)).toBe('16,046')
    expect(formatFigure(252)).toBe('252')
    expect(formatFigure(41.5)).toBe('41.5')
    expect(formatFigure(14.04)).toBe('14')
    expect(formatFigure(7.142857074737549)).toBe('7.14')
    expect(formatFigure(1)).toBe('1')
    expect(formatFigure(0.01989111363887787)).toBe('0.02')
    expect(formatFigure(0.0054805)).toBe('0.0055')
    expect(formatFigure(0.000254)).toBe('<0.001')
    expect(formatFigure(0)).toBe('0')
    expect(formatFigure(undefined)).toBe('')
    expect(formatFigure(Number.NaN)).toBe('')
  })
})

describe('totalMs and largest', () => {
  const measured = (lastRowMs: number, loops: number) =>
    step('x', [], { measured: { loops, rows: 1, firstRowMs: 0, lastRowMs } })

  it('counts every run of a step', () => {
    expect(totalMs(measured(0.0055, 400))).toBeCloseTo(2.2, 5)
    expect(totalMs(measured(2, 0))).toBeUndefined()
    expect(totalMs(step('x'))).toBeUndefined()
  })

  it('finds the largest figure anywhere in the plan', () => {
    const tree = [step('root', [measured(1, 1), step('deep', [measured(0.01, 500)])])]
    expect(largest(tree, totalMs)).toBe(5)
    expect(largest([step('none')], totalMs)).toBe(0)
  })
})

describe('flagCounts', () => {
  const flag = (label: string) => ({ kind: 'full-scan' as const, label, detail: '' })

  it('counts each warning across the plan, in the order they first come', () => {
    const tree = [
      step('Hash join', [step('Scan a', [], { flags: [flag('Full table scan')] }), step('Scan b', [], { flags: [flag('Full table scan')] })], {
        flags: [flag('Join without an index')],
      }),
    ]
    expect(flagCounts(tree)).toEqual([
      { label: 'Join without an index', count: 1 },
      { label: 'Full table scan', count: 2 },
    ])
    expect(flagCounts([step('Index lookup')])).toEqual([])
  })
})

describe('misestimated', () => {
  const ran = (rows: number, actual: number, loops = 1) =>
    step('x', [], { rows, measured: { loops, rows: actual, firstRowMs: 0, lastRowMs: 1 } })

  it('notices an estimate ten times off or more', () => {
    expect(misestimated(ran(10, 2500))).toBe(true)
    expect(misestimated(ran(2450, 12))).toBe(true)
    expect(misestimated(ran(0, 400))).toBe(true)
  })

  it('lets small or near misses pass', () => {
    expect(misestimated(ran(7.14, 6.16))).toBe(false)
    expect(misestimated(ran(1, 9))).toBe(false)
    expect(misestimated(ran(0, 0))).toBe(false)
    expect(misestimated(ran(10, 5000, 0))).toBe(false)
    expect(misestimated(step('x', [], { rows: 10 }))).toBe(false)
  })
})
