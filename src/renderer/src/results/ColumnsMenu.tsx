import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Columns3, GripVertical, KeyRound, Pin, RotateCcw, Search } from 'lucide-react'
import { Popover } from 'radix-ui'
import type { ResultColumn } from '@shared/driver'
import { Button } from '@/components/ui/button'
import type { Arrangement, ColumnChange, ColumnLayout } from '@/lib/columns'
import { formatCount } from '@/lib/format'
import { MOD, cn, isMac, shortcut } from '@/lib/utils'

/** How close to the top or bottom of the list a dragged column scrolls it. */
const SCROLL_EDGE = 24

interface ColumnsMenuProps {
  columns: ResultColumn[]
  /** The columns' keys, in the order of the result. */
  keys: string[]
  /** How the columns are arranged, fitted to them. */
  arranged: Arrangement
  /** Where they are drawn in the grid. */
  drawn: ColumnLayout
  open: boolean
  onOpenChange(open: boolean): void
  onArrange(change: ColumnChange): void
  /** Goes to a column in the grid, showing it first if it is hidden. */
  onJump(col: number): void
}

/**
 * Every column of the result, in the order the grid draws them with the pinned
 * ones first. A column is hidden by clearing its box, moved by dragging it or
 * with Alt and an arrow key, and pinned with its pin. Typing finds a column by
 * name, and Enter or a double-click goes to it in the grid.
 */
export function ColumnsMenu({ columns, keys, arranged, drawn, open, onOpenChange, onArrange, onJump }: ColumnsMenuProps) {
  const [query, setQuery] = useState('')
  /** The column the keyboard is on, by its place in the result. */
  const [active, setActive] = useState<number | null>(null)
  /** The column being dragged, and where it would go if it were let go now. */
  const [drag, setDrag] = useState<{ col: number; beside: number; after: boolean } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  /** What had the keyboard before the list opened, which gets it back when the list closes. */
  const before = useRef<HTMLElement | null>(null)
  /** Set when the list closes by going to a column: the grid takes the keyboard then. */
  const jumped = useRef(false)

  const place = useMemo(() => new Map(keys.map((key, col) => [key, col])), [keys])
  const order = useMemo(() => arranged.order.map((key) => place.get(key)!), [arranged.order, place])
  const hidden = useMemo(() => new Set(arranged.hidden.map((key) => place.get(key)!)), [arranged.hidden, place])
  const pinned = useMemo(() => new Set(arranged.pinned.map((key) => place.get(key)!)), [arranged.pinned, place])
  // Columns from more than one table are told apart by their table.
  const joined = useMemo(() => new Set(columns.flatMap((column) => (column.table ? [column.table] : []))).size > 1, [columns])
  const nameOf = (column: ResultColumn) => (joined && column.table ? `${column.table}.${column.name}` : column.name)

  const wanted = query.trim().toLowerCase()
  const listed = useMemo(
    () => (wanted ? order.filter((col) => nameOf(columns[col]).toLowerCase().includes(wanted)) : order),
    // `nameOf` reads only `joined`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wanted, order, columns, joined],
  )
  // The keyboard is on the column it was on while that is listed, and on the first one listed otherwise.
  const current = active !== null && listed.includes(active) ? active : (listed[0] ?? null)

  useLayoutEffect(() => {
    if (!open) return
    before.current = document.activeElement as HTMLElement | null
    setQuery('')
    setActive(null)
  }, [open])

  // The column the keyboard is on stays in view as it moves, and as its column is moved.
  useLayoutEffect(() => {
    if (current === null) return
    list.current?.querySelector(`[data-column="${current}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [current, order])

  const shownCount = drawn.count
  const arrangedAtAll = arranged.hidden.length > 0 || arranged.pinned.length > 0 || order.some((col, at) => col !== at)
  const listedShown = listed.filter((col) => !hidden.has(col)).length

  const show = (cols: number[], shown: boolean) => onArrange({ kind: 'show', columns: cols, shown })
  const jump = (col: number) => {
    jumped.current = true
    onJump(col)
  }

  const handleKeys = (event: KeyboardEvent, fromList: boolean) => {
    const at = current === null ? -1 : listed.indexOf(current)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const by = event.key === 'ArrowDown' ? 1 : -1
      // With Alt the column moves instead of the keyboard. Only in the whole list, where the order is seen.
      if (event.altKey) {
        if (!wanted && current !== null) onArrange({ kind: 'step', column: current, by })
        return
      }
      const next = listed[Math.min(Math.max(at + by, 0), listed.length - 1)]
      if (next !== undefined) setActive(next)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (current !== null) jump(current)
    } else if (fromList && event.key === ' ') {
      event.preventDefault()
      if (current !== null) show([current], hidden.has(current))
    } else if (fromList && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Typing in the list goes on in the box above it.
      event.preventDefault()
      setQuery((text) => text + event.key)
      input.current?.focus()
    }
  }

  /**
   * A press on a column makes it the one the keyboard is on. Dragged, the
   * column moves before or after the one it is let go over, and is pinned when
   * that one is. Near the top or bottom of the list, the list scrolls.
   */
  const pressColumn = (event: MouseEvent, col: number) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('input, button')) return
    // The keyboard stays where it is, and no text is selected on the way.
    event.preventDefault()
    setActive(col)
    // While a search narrows the list, the order cannot be seen, so it is not changed.
    if (wanted) return
    const startY = event.clientY
    let pointerY = startY
    let dragging = false
    let target: { beside: number; after: boolean } | null = null
    const aim = () => {
      const items = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-column]') ?? [])
      const over =
        items.find((item) => pointerY < item.getBoundingClientRect().bottom) ?? items[items.length - 1]
      if (!over) return
      const box = over.getBoundingClientRect()
      const beside = Number(over.dataset.column)
      const after = pointerY > box.top + box.height / 2
      target = beside === col ? null : { beside, after }
      setDrag({ col, beside: target?.beside ?? col, after })
    }
    let frame = requestAnimationFrame(function scroll() {
      const element = list.current
      if (element && dragging) {
        const box = element.getBoundingClientRect()
        const past =
          pointerY < box.top + SCROLL_EDGE
            ? pointerY - box.top - SCROLL_EDGE
            : pointerY > box.bottom - SCROLL_EDGE
              ? pointerY - box.bottom + SCROLL_EDGE
              : 0
        const top = element.scrollTop
        if (past !== 0) element.scrollTop += Math.sign(past) * Math.min(Math.abs(past) / 2 + 1, 16)
        if (element.scrollTop !== top) aim()
      }
      frame = requestAnimationFrame(scroll)
    })
    const move = (moved: globalThis.MouseEvent) => {
      if (moved.buttons === 0) return stop(false)
      pointerY = moved.clientY
      if (!dragging && Math.abs(pointerY - startY) < 4) return
      dragging = true
      aim()
    }
    const stop = (drop: boolean) => {
      cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', letGo)
      setDrag(null)
      if (drop && dragging && target) onArrange({ kind: 'move', column: col, ...target })
    }
    const letGo = () => stop(true)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', letGo)
  }

  const lastPinned = wanted ? -1 : order.findLastIndex((col) => pinned.has(col))
  const alt = isMac ? '⌥' : 'Alt+'

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn('shrink-0', open && 'bg-muted text-foreground')}
          aria-label="Columns"
          title={`Hide, move and pin columns, or find one (${shortcut(MOD, 'F12')})`}
        >
          <Columns3 />
          <span className="@max-2xl:hidden">Columns</span>
          {shownCount < columns.length && (
            // As in DataGrip, the button says when some columns are out of sight.
            <span className="font-normal text-faint">{formatCount(columns.length - shownCount)} hidden</span>
          )}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          aria-label="Columns"
          className="no-drag z-50 flex max-h-[min(520px,var(--radix-popover-content-available-height,520px))] w-[360px] flex-col rounded-md border border-border bg-popover text-popover-foreground shadow-popover outline-none"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            input.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (jumped.current) {
              jumped.current = false
              return
            }
            const element = before.current
            before.current = null
            if (element && element !== document.body && element.isConnected) element.focus({ preventScroll: true })
          }}
          onEscapeKeyDown={(event) => {
            // The first Escape clears what was typed, the next closes the list.
            if (!query) return
            event.preventDefault()
            setQuery('')
          }}
        >
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2.5">
            <Search className="size-3.5 shrink-0 text-faint" />
            <input
              ref={input}
              value={query}
              spellCheck={false}
              placeholder="Find a column"
              aria-label="Find a column"
              aria-controls="columns-list"
              aria-activedescendant={current !== null ? `column-${current}` : undefined}
              className="selectable h-full min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-faint"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => handleKeys(event, false)}
            />
            {wanted && <span className="shrink-0 text-[11px] text-faint">{formatCount(listed.length)} found</span>}
          </div>

          <label className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2.5 text-[12px] text-muted-foreground">
            <input
              type="checkbox"
              className="accent-[var(--foreground)]"
              ref={(element) => {
                if (element) element.indeterminate = listedShown > 0 && listedShown < listed.length
              }}
              checked={listed.length > 0 && listedShown === listed.length}
              disabled={listed.length === 0}
              onChange={() => show(listed, listedShown < listed.length)}
            />
            <span className="flex-1">{wanted ? 'Every column found' : 'Every column'}</span>
            <span className="text-faint">
              {formatCount(shownCount)} of {formatCount(columns.length)} shown
            </span>
          </label>

          <div
            ref={list}
            id="columns-list"
            role="listbox"
            aria-label="Columns, in the order they are drawn"
            tabIndex={0}
            className="min-h-0 flex-1 overflow-y-auto p-1 outline-none"
            onKeyDown={(event) => handleKeys(event, true)}
          >
            {listed.length === 0 && <p className="px-2 py-3 text-[12px] text-faint">No column is named like that.</p>}
            {listed.map((col) => {
              const column = columns[col]
              const isPinned = pinned.has(col)
              const isShown = !hidden.has(col)
              const dropping = drag !== null && drag.beside === col && drag.col !== col
              return (
                <div key={col}>
                  <div
                    id={`column-${col}`}
                    role="option"
                    aria-selected={col === current}
                    data-column={col}
                    title={`${nameOf(column)}, ${column.dbType}\nDouble-click or Enter to go to it in the grid.`}
                    className={cn(
                      'group flex h-7 cursor-default select-none items-center gap-1.5 rounded-sm pl-1 pr-1 text-[12.5px]',
                      col === current && 'bg-muted',
                      drag?.col === col && 'opacity-50',
                      dropping && (drag.after ? 'shadow-[inset_0_-2px_0_var(--tint)]' : 'shadow-[inset_0_2px_0_var(--tint)]'),
                    )}
                    onMouseDown={(event) => pressColumn(event, col)}
                    onDoubleClick={(event) => {
                      if (!(event.target as HTMLElement).closest('input, button')) jump(col)
                    }}
                  >
                    <GripVertical className={cn('size-3.5 shrink-0 text-faint', wanted && 'invisible')} />
                    <input
                      type="checkbox"
                      className="accent-[var(--foreground)]"
                      tabIndex={-1}
                      checked={isShown}
                      // The last column on show stays.
                      disabled={isShown && shownCount === 1}
                      aria-label={`Show ${nameOf(column)}`}
                      onChange={() => show([col], !isShown)}
                    />
                    {column.primaryKey && <KeyRound className="size-3 shrink-0 text-tint" aria-label="Primary key" />}
                    <span className={cn('min-w-0 flex-1 truncate', !isShown && 'text-muted-foreground')}>
                      {joined && column.table && <span className="text-faint">{column.table}.</span>}
                      {column.name}
                    </span>
                    <span className="max-w-[90px] shrink-0 truncate font-mono text-[10px] tracking-wide text-faint">
                      {column.dbType}
                    </span>
                    <button
                      type="button"
                      tabIndex={-1}
                      title={isPinned ? 'Unpin it' : 'Pin it at the left, where it stays as the rest scroll'}
                      aria-label={isPinned ? `Unpin ${nameOf(column)}` : `Pin ${nameOf(column)}`}
                      aria-pressed={isPinned}
                      className={cn(
                        'flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-border-strong/60',
                        isPinned ? 'text-foreground' : 'text-faint invisible group-hover:visible',
                        col === current && 'visible',
                      )}
                      onClick={() => onArrange({ kind: 'pin', columns: [col], pinned: !isPinned })}
                    >
                      <Pin className={cn('size-3', isPinned && 'fill-current')} />
                    </button>
                  </div>
                  {order.indexOf(col) === lastPinned && lastPinned < order.length - 1 && (
                    // The pinned columns stay at the left of the grid. The rest scroll.
                    <div role="separator" className="mx-1 my-1 h-px bg-border-strong" />
                  )}
                </div>
              )
            })}
          </div>

          <div className="flex h-9 shrink-0 items-center gap-2 border-t border-border pl-2.5 pr-1.5 text-[11px] text-faint">
            <span className="min-w-0 flex-1 truncate">
              {wanted ? 'Enter goes to it in the grid.' : `Drag or ${alt}↑↓ to move. Enter goes to it.`}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={!arrangedAtAll}
              title="Every column shown, none pinned, in the order of the result"
              onClick={() => onArrange({ kind: 'reset' })}
            >
              <RotateCcw />
              Reset
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
