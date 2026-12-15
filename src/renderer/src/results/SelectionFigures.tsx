import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Ellipsis } from 'lucide-react'
import type { RowsResult } from '@shared/driver'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/menu'
import { aggregate, type Figures } from '@/lib/aggregate'
import type { ColumnLayout } from '@/lib/columns'
import { formatCount } from '@/lib/format'
import { blockColumns, blockSize, blockValues, type Block, type RowLayout } from '@/lib/selection'
import { cn } from '@/lib/utils'
import type { StagedChanges } from '@/store'

/**
 * Up to this many cells are added up as the selection changes. More are added
 * up once it has stayed put for a moment, so that a drag or Shift+arrow across
 * a large result stays smooth: a million cells take about a third of a second.
 */
const AT_ONCE = 50_000
const SETTLE_MS = 150

interface Cells {
  result: RowsResult
  staged: StagedChanges | undefined
  layout: RowLayout
  drawn: ColumnLayout
  block: Block
}

function figuresOf({ result, staged, layout, drawn, block }: Cells): Figures {
  const columns = blockColumns(block, drawn).map((col) => result.columns[col])
  return aggregate(columns, blockValues(block, layout, drawn, result.rows, staged))
}

interface Figure {
  /** What it is called in the bar. */
  label: string
  /** What the bar shows. */
  shown: string
  /** What a click copies: the figure alone, as a spreadsheet would take it. */
  copied: string
  /** What it is called where the bar says it was copied. */
  name: string
  title: string
}

function figureList(figures: Figures): Figure[] {
  const list: Figure[] = [
    {
      label: 'Count',
      shown: formatCount(figures.count),
      copied: String(figures.count),
      name: 'count',
      title: 'How many of the selected cells hold a value. NULL is counted apart.',
    },
  ]
  if (figures.nulls > 0) {
    list.push({
      label: 'NULL',
      shown: formatCount(figures.nulls),
      copied: String(figures.nulls),
      name: 'NULL count',
      title: 'How many of the selected cells hold NULL.',
    })
  }
  const { numbers } = figures
  if (!numbers) return list
  if (figures.notNumbers > 0) {
    list.push({
      label: 'Not numbers',
      shown: formatCount(figures.notNumbers),
      copied: String(figures.notNumbers),
      name: 'count of values that are not numbers',
      title:
        'How many of the selected cells hold a value that is not a number, such as text or a date. ' +
        'The sum, average, lowest and highest leave them out.',
    })
  }
  const places = numbers.average.split('.')[1]?.length ?? 0
  const of = numbers.count === figures.count ? '' : ` of the ${formatCount(numbers.count)} numbers`
  list.push(
    {
      label: 'Sum',
      shown: numbers.sum,
      copied: numbers.sum,
      name: 'sum',
      title: `The sum${of}, exact to the last digit.`,
    },
    {
      label: 'Avg',
      shown: numbers.exact ? numbers.average : `≈ ${numbers.average}`,
      copied: numbers.average,
      name: 'average',
      title: numbers.exact
        ? `The average${of}.`
        : `The average${of}, rounded to ${places} decimal places: four more than the values have.`,
    },
    {
      label: 'Min',
      shown: numbers.min,
      copied: numbers.min,
      name: 'lowest value',
      title: `The lowest${of || ' value'}.`,
    },
    {
      label: 'Max',
      shown: numbers.max,
      copied: numbers.max,
      name: 'highest value',
      title: `The highest${of || ' value'}.`,
    },
  )
  return list
}

interface SelectionFiguresProps {
  result: RowsResult
  staged: StagedChanges | undefined
  /** Where the rows are drawn, new rows included. */
  layout: RowLayout
  /** Where the columns are drawn: the hidden ones are not in the block. */
  drawn: ColumnLayout
  /** The selected cells. */
  block: Block
  /** How many new rows come after the rows of the result. */
  added: number
  /** Copies a figure. `name` says which, for the bar to say it was copied. */
  onCopy(name: string, text: string): void
}

/**
 * What the selected cells come to: how many hold a value and how many hold
 * NULL, and, for those that hold numbers, the sum, average, lowest and highest.
 * A click on a figure copies it. Only the rows that were loaded are counted, and
 * where the selection reaches past them the bar says so.
 */
export function SelectionFigures({ result, staged, layout, drawn, block, added, onCopy }: SelectionFiguresProps) {
  const { top, bottom, left, right } = block
  // A new one whenever the cells, or what they hold, change: the figures worked out later are kept with it.
  const cells = useMemo<Cells>(
    () => ({ result, staged, layout, drawn, block: { top, bottom, left, right } }),
    [result, staged, layout, drawn, top, bottom, left, right],
  )
  const atOnce = blockSize(block) <= AT_ONCE
  const quick = useMemo(() => (atOnce ? figuresOf(cells) : null), [atOnce, cells])
  const [later, setLater] = useState<{ cells: Cells; figures: Figures } | null>(null)
  useEffect(() => {
    if (atOnce) return
    const timer = setTimeout(() => setLater({ cells, figures: figuresOf(cells) }), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [atOnce, cells])
  const figures = quick ?? (later?.cells === cells ? later.figures : null)
  const list = useMemo(() => (figures ? figureList(figures) : []), [figures])

  // A figure is shown whole or not at all, and a menu at the end has every one when some do not fit.
  // Those that do not fit wrap onto a line of their own, out of sight.
  const row = useRef<HTMLDivElement>(null)
  /** How many figures fit, from the first. Null when they all do. */
  const [fits, setFits] = useState<number | null>(null)
  useLayoutEffect(() => {
    const element = row.current
    if (!element) return
    const measure = () => {
      const line = (element.firstElementChild as HTMLElement | null)?.offsetTop ?? 0
      const figures = Array.from(element.querySelectorAll<HTMLElement>(':scope > button'))
      const over = figures.findIndex((figure) => figure.offsetTop > line)
      setFits(over < 0 ? null : over)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [list])

  /**
   * What had the keyboard when the menu of every figure opened: the grid, after a
   * click, which takes it back when the menu closes, as it keeps it after a click on
   * a figure in the bar. Opened from the keyboard, it is the menu's own button.
   */
  const keyboardBefore = useRef<HTMLElement | null>(null)

  // The database holds rows before or after the loaded ones, and the selection reaches the end they would be at.
  const offset = result.offset ?? 0
  const lastLoaded = layout.count - added - 1
  const before = offset > 0 && top === 0
  const after = result.truncated && bottom >= lastLoaded
  const page = Boolean(result.pageable)
  const loaded = formatCount(result.rows.length)
  const partial =
    !before && !after
      ? null
      : page
        ? {
            label: 'This page only',
            title: `These figures are for the ${loaded} rows on this page. Rows on other pages are not counted.`,
          }
        : {
            label: 'Loaded rows only',
            title:
              `These figures are for the first ${loaded} rows, which are the ones loaded. ` +
              'The statement returns more, and they are not counted. Raise the limit and run again to count more.',
          }

  return (
    <div role="group" aria-label="Figures for the selected cells" className="flex min-w-0 items-center">
      {figures ? (
        <>
          <div ref={row} className="relative flex h-5 min-w-0 flex-wrap items-center justify-end overflow-hidden">
            {partial && (
              // First on the line, so it stays beside the figures it is about.
              <span className="mr-1 shrink-0 text-faint" title={partial.title}>
                {partial.label}
              </span>
            )}
            {list.map((figure, index) => (
              <button
                key={figure.label}
                type="button"
                title={`${figure.title} Click to copy it.`}
                // The grid keeps the keyboard, so Ctrl+C and the arrows still work on the cells after a click here.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onCopy(figure.name, figure.copied)}
                className={cn(
                  'flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 hover:bg-muted',
                  fits !== null && index >= fits && 'invisible',
                )}
              >
                <span className="text-muted-foreground">{figure.label}</span>
                <span className="max-w-48 truncate tabular-nums">{figure.shown}</span>
              </button>
            ))}
          </div>
          {fits !== null && (
            <DropdownMenu
              onOpenChange={(open) => {
                // Asked before the menu takes the keyboard, and a click on the button does not take it.
                if (open) keyboardBefore.current = document.activeElement as HTMLElement | null
              }}
            >
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  title="Every figure. Choose one to copy it."
                  aria-label="Every figure"
                  className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Ellipsis className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  const before = keyboardBefore.current
                  keyboardBefore.current = null
                  if (!before || before === document.body || !before.isConnected) return
                  event.preventDefault()
                  before.focus({ preventScroll: true })
                }}
              >
                {list.map((figure) => (
                  <DropdownMenuItem
                    key={figure.label}
                    title={`${figure.title} Choose it to copy it.`}
                    onSelect={() => onCopy(figure.name, figure.copied)}
                  >
                    <span className="text-muted-foreground">{figure.label}</span>
                    <span className="ml-auto pl-6 tabular-nums">{figure.shown}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      ) : (
        <span className="shrink-0 px-1.5 text-faint">Adding up…</span>
      )}
    </div>
  )
}
