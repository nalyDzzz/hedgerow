import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronRight, Copy, Info, TriangleAlert } from 'lucide-react'
import type { PlanStep, QueryPlan } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { ResizeHandle } from '@/components/ResizeHandle'
import { CodeView } from '@/editor/CodeView'
import { flagCounts, formatFigure, largest, misestimated, planRows, totalMs } from '@/lib/plan'
import { cn } from '@/lib/utils'
import { StatementButton } from './StatementButton'

/** A figure with what it counts, or nothing when there is no figure. */
function figure(value: number | undefined, unit = ''): string {
  const text = formatFigure(value)
  return text && unit ? `${text} ${unit}` : text
}

function Flag({ label, detail }: { label: string; detail?: string }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning/12 px-1 py-px text-[11px] font-medium leading-4 text-warning"
      title={detail}
    >
      <TriangleAlert className="size-3" />
      {label}
    </span>
  )
}

/** The figures a column shows, with what the header says about them. */
const COLUMNS = {
  rows: { label: 'Est. rows', title: 'The rows the database expects this step to give, each time it runs.' },
  cost: {
    label: 'Cost',
    title: 'What the database expects this step to cost, the steps under it included, in its own units. Lower is cheaper.',
  },
  actual: { label: 'Rows', title: 'The rows this step gave, on average each time it ran.' },
  loops: { label: 'Runs', title: 'How many times this step ran.' },
  time: {
    label: 'Time',
    title: 'How long this step took in all, every run and the steps under it included, until its last row.',
  },
} as const

function HeaderCell({ column, className }: { column: keyof typeof COLUMNS; className?: string }) {
  return (
    <div role="columnheader" className={cn('shrink-0 px-2 text-right', className)} title={COLUMNS[column].title}>
      {COLUMNS[column].label}
    </div>
  )
}

function NumberCell({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <div role="gridcell" className={cn('shrink-0 truncate px-2 text-right tabular-nums', className)} title={title}>
      {children}
    </div>
  )
}

/** How many characters a value of a step can have and still fit beside its label. */
const LONG = 32

/** Everything known about one step, beside the tree. */
function StepDetails({ step, measured }: { step: PlanStep; measured: boolean }) {
  const ran = step.measured
  const figures: [string, string][] = [
    ['Estimated rows, each run', figure(step.rows)],
    ['Estimated cost', figure(step.cost)],
  ]
  if (measured && ran && ran.loops > 0) {
    figures.push(
      ['Rows, on average each run', figure(ran.rows)],
      ['Runs', figure(ran.loops)],
      ['First row after', figure(ran.firstRowMs, 'ms')],
      ['Last row after', figure(ran.lastRowMs, 'ms')],
      ['Time in all', figure(totalMs(step), 'ms')],
    )
  }
  return (
    <div className="selectable h-full overflow-auto border-l border-border p-3 text-[12px]">
      {step.heading && <p className="text-[11.5px] text-faint">{step.heading}</p>}
      <p className="break-words text-[13px] font-medium">{step.operation}</p>
      {measured && ran?.loops === 0 && (
        <p className="mt-1 text-muted-foreground">This step never ran: nothing before it called for its rows.</p>
      )}
      {step.flags.map((flag, index) => (
        <div key={index} className="mt-2 rounded-md border border-warning/30 bg-warning/8 p-2">
          <p className="flex items-center gap-1 font-medium text-warning">
            <TriangleAlert className="size-3.5" />
            {flag.label}
          </p>
          <p className="mt-0.5 text-foreground">{flag.detail}</p>
        </div>
      ))}
      {measured && misestimated(step) && (
        <p className="mt-2 text-muted-foreground">
          The database expected {figure(step.rows)} {step.rows === 1 ? 'row' : 'rows'} and got {figure(ran?.rows)}. An
          estimate that far off can lead it to a slow way of running the statement. ANALYZE TABLE brings its figures up
          to date.
        </p>
      )}
      <dl className="mt-3 grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-x-3 gap-y-1">
        {[...figures, ...step.details.map((detail): [string, string] => [detail.label, detail.value])]
          .filter(([, value]) => value !== '')
          .map(([label, value], index) =>
            // A long value, such as a condition or the statement as the database rewrote it, gets the whole width.
            value.length > LONG ? (
              <div key={index} className="col-span-2 mt-1">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11.5px]">{value}</dd>
              </div>
            ) : (
              <div key={index} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ),
          )}
      </dl>
    </div>
  )
}

/**
 * A plan as a tree of steps, each with the rows and cost the database expects
 * and, when the statement was run to measure it, what really happened. Steps
 * that can make a statement slow carry a warning. The database's own answer is
 * one click away.
 */
export function PlanView({ plan, sql }: { plan: QueryPlan; sql: string }) {
  const [raw, setRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedKey, setSelectedKey] = useState('0')
  const [detailsWidth, setDetailsWidth] = useState(320)
  const idPrefix = useId()

  const rows = useMemo(() => planRows(plan.steps, folded), [plan, folded])
  const flags = useMemo(() => flagCounts(plan.steps), [plan])
  const mostTime = useMemo(() => largest(plan.steps, totalMs), [plan])
  const mostCost = useMemo(() => largest(plan.steps, (step) => step.cost), [plan])
  const selectedIndex = rows.findIndex((row) => row.key === selectedKey)
  const selected = rows[selectedIndex] ?? rows[0]
  const rowId = (key: string) => `${idPrefix}-step-${key}`

  useEffect(() => {
    if (selected) document.getElementById(rowId(selected.key))?.scrollIntoView({ block: 'nearest' })
    // The id is the same for the life of the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.key])

  const fold = (key: string, shut: boolean) =>
    setFolded((now) => {
      const next = new Set(now)
      if (shut) next.add(key)
      else next.delete(key)
      return next
    })

  const onKeyDown = (event: KeyboardEvent) => {
    if (!selected) return
    const move = (index: number) => {
      const target = rows[Math.min(Math.max(index, 0), rows.length - 1)]
      if (target) setSelectedKey(target.key)
    }
    const index = Math.max(selectedIndex, 0)
    const open = selected.step.inputs.length > 0 && !folded.has(selected.key)
    switch (event.key) {
      case 'ArrowDown':
        move(index + 1)
        break
      case 'ArrowUp':
        move(index - 1)
        break
      case 'Home':
        move(0)
        break
      case 'End':
        move(rows.length - 1)
        break
      case 'ArrowRight':
        if (selected.step.inputs.length === 0) return
        if (open) move(index + 1)
        else fold(selected.key, false)
        break
      case 'ArrowLeft':
        if (open) fold(selected.key, true)
        else if (selected.parent !== null) setSelectedKey(selected.parent)
        else return
        break
      default:
        return
    }
    event.preventDefault()
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2 text-[12px]">
        <div className="flex shrink-0 items-center rounded-md border border-border p-px" role="group" aria-label="Show the plan as">
          {[
            { label: 'Tree', on: !raw },
            { label: plan.rawFormat === 'json' ? 'Raw JSON' : 'Raw text', on: raw },
          ].map(({ label, on }) => (
            <button
              key={label}
              aria-pressed={on}
              onClick={() => setRaw(label !== 'Tree')}
              className={cn(
                'h-5 rounded-sm px-2 text-[11.5px]',
                on ? 'bg-tint-soft font-medium text-foreground' : 'text-muted-foreground hover:bg-muted',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <span
          className="shrink-0 text-muted-foreground"
          title={
            plan.measured
              ? 'The statement was run, and each step shows what really happened beside what the database expected.'
              : 'Nothing was run. These are the database’s estimates.'
          }
        >
          {plan.measured ? 'Measured by running it' : 'Estimates only'}
        </span>
        {flags.length > 0 && (
          <span className="flex min-w-0 items-center gap-1 overflow-hidden" aria-label="Warnings in this plan">
            {flags.map(({ label, count }) => (
              <Flag key={label} label={count > 1 ? `${label} ×${count}` : label} />
            ))}
          </span>
        )}
        <div className="flex-1" />
        {raw && (
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0"
            onClick={() => {
              void navigator.clipboard.writeText(plan.raw)
              setCopied(true)
              setTimeout(() => setCopied(false), 1200)
            }}
          >
            {copied ? <Check /> : <Copy />}
            {plan.rawFormat === 'json' ? 'Copy JSON' : 'Copy text'}
          </Button>
        )}
        <StatementButton sql={sql} about="this plan is for" />
      </div>

      {plan.notes.map((note) => (
        <p
          key={note}
          className="flex shrink-0 items-start gap-1.5 border-b border-border px-3 py-1.5 text-[12px] text-muted-foreground"
        >
          <Info className="mt-px size-3.5 shrink-0" />
          {note}
        </p>
      ))}

      {raw ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <CodeView language={plan.rawFormat} value={plan.raw} />
        </div>
      ) : rows.length === 0 ? (
        <p className="p-4 text-[12.5px] text-muted-foreground">The database gave no steps for this statement.</p>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div
            role="treegrid"
            aria-label="Plan steps"
            aria-activedescendant={selected ? rowId(selected.key) : undefined}
            tabIndex={0}
            onKeyDown={onKeyDown}
            className="min-w-0 flex-1 overflow-auto text-[12px] outline-none"
          >
            <div
              role="row"
              className="sticky top-0 z-10 flex h-6 min-w-[560px] items-center border-b border-border bg-card text-[11.5px] text-muted-foreground"
            >
              <div role="columnheader" className="min-w-0 flex-1 px-2">
                Step
              </div>
              <HeaderCell column="rows" className="w-20" />
              <HeaderCell column="cost" className="w-24" />
              {plan.measured && (
                <>
                  <HeaderCell column="actual" className="w-20" />
                  <HeaderCell column="loops" className="w-16" />
                  <HeaderCell column="time" className="w-28" />
                </>
              )}
            </div>
            {rows.map(({ key, step, depth }) => {
              const parent = step.inputs.length > 0
              const open = parent && !folded.has(key)
              const ran = step.measured
              const neverRan = plan.measured && ran?.loops === 0
              const total = totalMs(step)
              const off = plan.measured && misestimated(step)
              const isSelected = key === selected?.key
              return (
                <div
                  key={key}
                  id={rowId(key)}
                  role="row"
                  aria-level={depth + 1}
                  aria-expanded={parent ? open : undefined}
                  aria-selected={isSelected}
                  onMouseDown={() => setSelectedKey(key)}
                  onDoubleClick={() => parent && fold(key, open)}
                  className={cn(
                    'flex h-6 min-w-[560px] cursor-default items-center border-b border-grid-line',
                    isSelected ? 'bg-tint-soft' : 'hover:bg-muted/60',
                    neverRan && 'text-faint',
                  )}
                >
                  <div role="gridcell" className="flex min-w-0 flex-1 items-center gap-1 pr-2" style={{ paddingLeft: 4 + depth * 16 }}>
                    {parent ? (
                      <button
                        tabIndex={-1}
                        aria-label={open ? 'Fold' : 'Unfold'}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={() => fold(key, open)}
                        className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted"
                      >
                        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
                      </button>
                    ) : (
                      <span className="size-4 shrink-0" />
                    )}
                    {step.heading && (
                      <span className="max-w-[45%] shrink-0 truncate text-faint" title={step.heading}>
                        {step.heading}
                      </span>
                    )}
                    <span className="min-w-0 truncate" title={step.operation}>
                      {step.operation}
                    </span>
                    {step.flags.map((flag, index) => (
                      <Flag key={index} label={flag.label} detail={flag.detail} />
                    ))}
                  </div>
                  <NumberCell className="w-20 text-muted-foreground">{formatFigure(step.rows)}</NumberCell>
                  <NumberCell className="relative w-24 text-muted-foreground">
                    {!plan.measured && step.cost !== undefined && mostCost > 0 && (
                      <span
                        className="absolute inset-y-1 right-0 rounded-l-sm bg-tint-soft"
                        style={{ width: `${(step.cost / mostCost) * 100}%` }}
                      />
                    )}
                    <span className="relative">{formatFigure(step.cost)}</span>
                  </NumberCell>
                  {plan.measured &&
                    (neverRan ? (
                      <div role="gridcell" className="w-[16rem] shrink-0 px-2 text-right italic" title="Nothing before this step called for its rows.">
                        never ran
                      </div>
                    ) : (
                      <>
                        <NumberCell
                          className={cn('w-20', off && 'font-medium text-warning')}
                          title={
                            off
                              ? `The database expected ${formatFigure(step.rows)} and got ${formatFigure(ran?.rows)}.`
                              : undefined
                          }
                        >
                          {formatFigure(ran?.rows)}
                        </NumberCell>
                        <NumberCell className="w-16 text-muted-foreground">{formatFigure(ran?.loops)}</NumberCell>
                        <NumberCell className="relative w-28">
                          {total !== undefined && mostTime > 0 && (
                            <span
                              className="absolute inset-y-1 right-0 rounded-l-sm bg-tint-soft"
                              style={{ width: `${(total / mostTime) * 100}%` }}
                            />
                          )}
                          <span className="relative">{figure(total, 'ms')}</span>
                        </NumberCell>
                      </>
                    ))}
                </div>
              )
            })}
          </div>
          {selected && (
            <>
              <ResizeHandle axis="x" reverse min={220} max={700} onChange={setDetailsWidth} />
              <div className="shrink-0" style={{ width: `min(${detailsWidth}px, max(70%, 100% - 240px))` }}>
                <StepDetails step={selected.step} measured={plan.measured} />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
