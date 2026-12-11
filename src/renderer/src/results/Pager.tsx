import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CircleAlert, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatCount } from '@/lib/format'
import { pageTargets } from '@/lib/pages'
import { cn } from '@/lib/utils'
import { COUNT_STOPPED } from '@/store'

interface PagerProps {
  /** How many rows of the result come before the first one on screen. */
  offset: number
  /** How many rows are on screen. */
  shown: number
  /** True when more rows follow them. */
  truncated: boolean
  /** The row limit, which is how many rows a page holds. */
  limit: number
  /** How many rows the statement returns in all, when that is known. */
  total?: number
  /** True while the rows are being counted. */
  counting: boolean
  /** Why the last count failed. */
  countProblem?: string
  /** True while the tab is running something, and nothing else can be asked of its session. */
  busy: boolean
  onPage(offset: number): void
  /** Counts the rows, and then goes to `then` if it is given: the last page, which needs the count. */
  onCount(then?: 'last'): void
}

/**
 * Says which rows of the result are on screen, and moves to the pages before
 * and after them. Each page runs the statement again: the editor's statement
 * is not changed, and the row limit sets how many rows a page holds.
 */
export function Pager({ offset, shown, truncated, limit, total, counting, countProblem, busy, onPage, onCount }: PagerProps) {
  const targets = pageTargets({ offset, shown, truncated, limit, total })
  const go = (target: number | null) => (target === null || busy ? undefined : () => onPage(target))
  const rows = shown > 0 ? `${formatCount(offset + 1)}–${formatCount(offset + shown)}` : `None past ${formatCount(offset)}`
  // At least this many there are, and more besides.
  const atLeast = `${formatCount(offset + shown)}+`

  return (
    <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Pages">
      <Button
        variant="ghost"
        size="icon-sm"
        title="First page"
        aria-label="First page"
        disabled={busy || targets.first === null}
        onClick={go(targets.first)}
      >
        <ChevronsLeft />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        title={`Previous ${formatCount(limit)} rows`}
        aria-label="Previous page"
        disabled={busy || targets.previous === null}
        onClick={go(targets.previous)}
      >
        <ChevronLeft />
      </Button>

      <span className="flex items-center gap-1 px-1 tabular-nums" aria-live="polite">
        <span className="font-medium">{rows}</span>
        {/* An empty page says nothing about how many rows there are, except what a count says. */}
        {(shown > 0 || total !== undefined || counting) && <span className="text-muted-foreground">of</span>}
        {shown === 0 && total === undefined && !counting ? null : counting ? (
          <span className="flex items-center gap-1 text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin" />
            counting
          </span>
        ) : (
          <button
            type="button"
            disabled={busy}
            className={cn(
              'rounded-sm px-0.5 hover:bg-muted disabled:pointer-events-none',
              total === undefined && 'text-muted-foreground underline decoration-dotted underline-offset-2',
            )}
            title={
              total === undefined
                ? 'Count every row. The database is asked how many rows the statement returns with no limit, which runs it again.'
                : 'Count again. Rows added or deleted since the last count are not in it.'
            }
            onClick={() => onCount()}
          >
            {total === undefined ? atLeast : formatCount(total)}
          </button>
        )}
        {countProblem && !counting && (
          <span title={countProblem} aria-label={countProblem} role="img">
            <CircleAlert
              className={cn('size-3.5', countProblem === COUNT_STOPPED ? 'text-faint' : 'text-destructive')}
            />
          </span>
        )}
      </span>

      <Button
        variant="ghost"
        size="icon-sm"
        title={
          `Next ${formatCount(limit)} rows. Each page runs the statement again: without an ORDER BY that gives ` +
          'every row a place of its own, a row can move from one page to another.'
        }
        aria-label="Next page"
        disabled={busy || targets.next === null}
        onClick={go(targets.next)}
      >
        <ChevronRight />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        title={targets.last === undefined ? 'Last page. The rows are counted first, to find where it starts.' : 'Last page'}
        aria-label="Last page"
        disabled={busy || targets.last === null}
        onClick={targets.last === undefined ? () => onCount('last') : go(targets.last)}
      >
        <ChevronsRight />
      </Button>
    </div>
  )
}
