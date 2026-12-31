import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react'
import { formatCount, plural } from '@/lib/format'
import { cn } from '@/lib/utils'

/** The column the loaded rows are ordered by, as the bar says it. */
export interface ShownOrder {
  /** The column's name. */
  name: string
  direction: 'asc' | 'desc'
  /** False when the database could put the same rows in another order, as it can for text. */
  exact: boolean
}

interface FindBarProps {
  /** The text being looked for. Empty when nothing is. */
  find: string
  /** How many of the loaded rows contain it. */
  matches: number
  /** How many rows are loaded. */
  loaded: number
  /** More rows exist in the database than were loaded. */
  truncated: boolean
  /** How many rows of the result come before the loaded ones, on a later page. */
  offset?: number
  onFind(text: string): void
  /** Set while a click on a column header has the loaded rows in another order. */
  order?: ShownOrder | null
  /** Puts the rows back in the order they were loaded in. */
  onClearOrder?(): void
  children?: ReactNode
}

/**
 * What a search or an order made here covers, and what it does not. Said for
 * as long as either is on, because both look like something the database did.
 */
function scopeOf(searched: boolean, order: ShownOrder | null, loaded: number, truncated: boolean, offset: number): string {
  const done = searched && order ? 'searched and ordered' : searched ? 'searched' : 'ordered'
  const text = order && !order.exact ? ' Text is put in dictionary order, which may not be the order its collation gives.' : ''
  if (offset > 0) {
    return order
      ? `Only the rows on this page are ${done}. The database holds more, and they may belong among these.${text}`
      : 'Rows on other pages are in the database and are not searched.'
  }
  if (truncated) {
    // The first thing to know: the lowest value on screen may not be the lowest there is.
    return order
      ? `Only the first ${formatCount(loaded)} rows are ${done}. The database holds more, and they may belong among these.${text}`
      : `Rows beyond the first ${formatCount(loaded)} are in the database and are not searched.`
  }
  // What is least expected goes first, since the end of the line is the first thing a narrow window cuts off.
  return `${done[0].toUpperCase()}${done.slice(1)} here, in the rows that were loaded.${text} The database is not asked again.`
}

/**
 * Looks through the rows that are already loaded, and says what order a click
 * on a column header has put them in. Neither is a query: nothing is sent to
 * the database, and a row beyond the row limit is neither found nor ordered
 * here. The bar says so for as long as a search or an order is on.
 */
export function FindBar({
  find,
  matches,
  loaded,
  truncated,
  offset = 0,
  onFind,
  order = null,
  onClearOrder,
  children,
}: FindBarProps) {
  const active = Boolean(find) || order !== null
  // Kept short enough to be read whole beside the box, and said in full on hover in case it is not.
  const scope = active ? scopeOf(Boolean(find), order, loaded, truncated, offset) : ''
  const Arrow = order?.direction === 'desc' ? ArrowDown : ArrowUp
  return (
    <div className="flex h-8 shrink-0 items-center gap-2.5 border-b border-border bg-card pl-2 pr-1.5 text-[12px]">
      <Search className={cn('size-3.5 shrink-0', find ? 'text-foreground' : 'text-faint')} />
      <div
        className={cn(
          'flex h-6 w-[240px] min-w-[120px] items-center rounded-sm border bg-background focus-within:border-ring',
          find ? 'border-border-strong' : 'border-border',
        )}
      >
        <input
          value={find}
          spellCheck={false}
          aria-label="Find in the rows that are loaded"
          placeholder={`Find in the ${plural(loaded, 'row')} loaded`}
          className="selectable h-full min-w-0 flex-1 bg-transparent px-1.5 text-[12px] text-foreground outline-none placeholder:text-faint"
          onChange={(event) => onFind(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && find) {
              event.preventDefault()
              onFind('')
            }
          }}
        />
        {find && (
          <button
            type="button"
            title="Show every loaded row again"
            aria-label="Show every loaded row again"
            className="mr-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onFind('')}
          >
            <X className="size-3" />
          </button>
        )}
      </div>
      {active ? (
        <span className="flex min-w-0 items-center gap-2" role="status">
          {find && (
            <span className="shrink-0 font-medium">
              {formatCount(matches)} of {plural(loaded, 'loaded row')}
            </span>
          )}
          {order && (
            <span
              className="flex h-6 min-w-0 shrink-0 items-center gap-1 rounded-sm border border-border-strong bg-background pl-1.5 pr-0.5 font-medium"
              title={
                `The loaded rows are ordered by ${order.name}, ` +
                `${order.direction === 'asc' ? 'from the lowest up' : 'from the highest down'}. ` +
                `NULL counts as the lowest value, so it comes ${order.direction === 'asc' ? 'first' : 'last'}.`
              }
            >
              <Arrow className="size-3 shrink-0" strokeWidth={2.5} aria-hidden="true" />
              <span className="sr-only">Ordered by</span>
              <span className="max-w-[180px] truncate">{order.name}</span>
              <span className="sr-only">{order.direction === 'asc' ? ', lowest first' : ', highest first'}</span>
              <button
                type="button"
                title="Put the rows back in the order they were loaded in"
                aria-label="Put the rows back in the order they were loaded in"
                className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onClearOrder}
              >
                <X className="size-3" />
              </button>
            </span>
          )}
          <span
            className={cn('truncate', truncated ? 'font-medium text-foreground' : 'text-muted-foreground')}
            title={scope}
          >
            {scope}
          </span>
        </span>
      ) : (
        <span className="truncate text-faint">
          {offset > 0
            ? 'Looks through the rows on this page, not the ones on other pages.'
            : truncated
              ? 'Looks through the rows loaded here, not the ones beyond the limit.'
              : 'Looks through the rows loaded here.'}
        </span>
      )}
      <div className="flex-1" />
      {children}
    </div>
  )
}
