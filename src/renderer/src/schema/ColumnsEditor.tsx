import { useRef } from 'react'
import { ArrowDown, ArrowUp, KeyRound, Plus, Trash2, Undo2 } from 'lucide-react'
import type { DesignHints } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  inPrimaryKey,
  moveColumn,
  newColumn,
  removeColumn,
  togglePrimaryKey,
  type ColumnDraft,
  type TableDraft,
} from './drafts'
import { CellInput, HeaderCell } from './fields'

const GRID =
  'grid grid-cols-[30px_minmax(110px,1.3fr)_minmax(110px,1.1fr)_40px_minmax(80px,0.9fr)_40px_minmax(90px,1.2fr)_minmax(80px,1fr)_82px] items-center gap-x-0.5'

interface ColumnsEditorProps {
  draft: TableDraft
  hints: DesignHints
  disabled: boolean
  onChange(draft: TableDraft): void
}

/** The columns of a table, one to a row, in the order the table has them. */
export function ColumnsEditor({ draft, hints, disabled, onChange }: ColumnsEditorProps) {
  /** The column whose name should take the keyboard once it is on screen: the one just added. */
  const focusNext = useRef<number | null>(null)

  const patch = (id: number, change: Partial<ColumnDraft>) =>
    onChange({ ...draft, columns: draft.columns.map((column) => (column.id === id ? { ...column, ...change } : column)) })

  const add = () => {
    const column = newColumn(hints.columnType)
    focusNext.current = column.id
    onChange({ ...draft, columns: [...draft.columns, column] })
  }

  return (
    <div role="table" aria-label="Columns" className="min-w-[860px]">
      <div role="row" className={cn(GRID, 'sticky top-0 z-10 h-7 border-b border-border bg-popover px-2')}>
        <HeaderCell title="Part of the primary key" />
        <HeaderCell>Name</HeaderCell>
        <HeaderCell>Type</HeaderCell>
        <HeaderCell title="Whether the column takes NULL" className="text-center">
          Null
        </HeaderCell>
        <HeaderCell title="What a new row gets when it gives no value, as it would follow DEFAULT">Default</HeaderCell>
        <HeaderCell title="Numbered by the database (AUTO_INCREMENT)" className="text-center">
          Auto
        </HeaderCell>
        <HeaderCell>Comment</HeaderCell>
        <HeaderCell title="Whatever else the declaration says, in SQL: a collation, ON UPDATE, the expression of a generated column. It is written back as it stands.">
          Extra
        </HeaderCell>
        <HeaderCell />
      </div>

      {draft.columns.map((column, at) => {
        const label = column.name.trim() || `column ${at + 1}`
        const off = disabled || column.dropped
        const key = !column.dropped && inPrimaryKey(draft, column.id)
        return (
          <div
            key={column.id}
            role="row"
            data-column={column.name}
            data-new={column.was === undefined || undefined}
            data-dropped={column.dropped || undefined}
            className={cn(
              GRID,
              'h-8 border-b border-border/60 px-2',
              // Marked by shape and weight, as unsaved rows are in the results grid.
              column.was === undefined && 'shadow-[inset_3px_0_0_var(--foreground)]',
              column.dropped && 'bg-muted/50 text-faint [&_input]:text-faint [&_input]:line-through',
            )}
          >
            <button
              type="button"
              disabled={off}
              aria-pressed={key}
              aria-label={`${label} is part of the primary key`}
              title={key ? 'Part of the primary key. Click to take it out.' : 'Put this column in the primary key'}
              className={cn(
                'flex size-7 items-center justify-center rounded-sm hover:bg-muted disabled:pointer-events-none',
                key ? 'text-tint' : 'text-faint/50 hover:text-muted-foreground',
              )}
              onClick={() => onChange(togglePrimaryKey(draft, column.id))}
            >
              <KeyRound className="size-3.5" />
            </button>
            <CellInput
              ref={(element) => {
                if (element && focusNext.current === column.id) {
                  focusNext.current = null
                  element.focus()
                }
              }}
              value={column.name}
              disabled={off}
              aria-label={`Name of ${label}`}
              placeholder="name"
              className="font-medium"
              onChange={(event) => patch(column.id, { name: event.target.value })}
            />
            <CellInput
              mono
              list="column-types"
              value={column.type}
              disabled={off}
              aria-label={`Type of ${label}`}
              title={column.type || undefined}
              placeholder="type"
              onChange={(event) => patch(column.id, { type: event.target.value })}
            />
            <label className="flex h-7 items-center justify-center" title={column.nullable ? 'Takes NULL' : 'NOT NULL'}>
              <input
                type="checkbox"
                checked={column.nullable}
                disabled={off}
                aria-label={`${label} takes NULL`}
                className="size-3.5 accent-[var(--foreground)]"
                onChange={(event) => patch(column.id, { nullable: event.target.checked })}
              />
            </label>
            <CellInput
              mono
              value={column.default}
              disabled={off}
              aria-label={`Default of ${label}`}
              // Says what an empty box means, which is not the same for every column.
              placeholder={column.autoIncrement ? 'numbered' : column.nullable ? 'NULL' : 'none'}
              title="As it would follow DEFAULT: 0, 'text', CURRENT_TIMESTAMP. Text needs its quotes."
              onChange={(event) => patch(column.id, { default: event.target.value })}
            />
            <label className="flex h-7 items-center justify-center" title="Numbered by the database (AUTO_INCREMENT)">
              <input
                type="checkbox"
                checked={column.autoIncrement}
                disabled={off}
                aria-label={`${label} is numbered by the database`}
                className="size-3.5 accent-[var(--foreground)]"
                onChange={(event) => patch(column.id, { autoIncrement: event.target.checked })}
              />
            </label>
            <CellInput
              value={column.comment}
              disabled={off}
              aria-label={`Comment on ${label}`}
              onChange={(event) => patch(column.id, { comment: event.target.value })}
            />
            <CellInput
              mono
              value={column.extra}
              disabled={off}
              aria-label={`What else the declaration of ${label} says`}
              title={column.extra || undefined}
              onChange={(event) => patch(column.id, { extra: event.target.value })}
            />
            <div className="flex items-center justify-end">
              {column.dropped ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  title={`Keep ${label} after all`}
                  onClick={() => onChange(removeColumn(draft, column.id))}
                >
                  <Undo2 />
                  Keep
                </Button>
              ) : (
                <>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={disabled || at === 0}
                    title="Move up"
                    aria-label={`Move ${label} up`}
                    onClick={() => onChange(moveColumn(draft, column.id, -1))}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={disabled || at === draft.columns.length - 1}
                    title="Move down"
                    aria-label={`Move ${label} down`}
                    onClick={() => onChange(moveColumn(draft, column.id, 1))}
                  >
                    <ArrowDown />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={disabled}
                    title={column.was === undefined ? 'Remove this column' : 'Drop this column'}
                    aria-label={`${column.was === undefined ? 'Remove' : 'Drop'} ${label}`}
                    onClick={() => onChange(removeColumn(draft, column.id))}
                  >
                    <Trash2 />
                  </Button>
                </>
              )}
            </div>
          </div>
        )
      })}

      <datalist id="column-types">
        {hints.types.map((type) => (
          <option key={type} value={type} />
        ))}
      </datalist>

      <div className="px-2 py-1.5">
        <Button size="sm" variant="ghost" disabled={disabled} onClick={add}>
          <Plus />
          Add column
        </Button>
      </div>
    </div>
  )
}
