import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronUp, Copy, KeyRound, Lock, PanelRight, Pencil, Undo2, X } from 'lucide-react'
import type { CellValue, RowsResult } from '@shared/driver'
import { Button } from '@/components/ui/button'
import type { ColumnLayout } from '@/lib/columns'
import { copyText, formatBytes, formatCount, isBinary, plural } from '@/lib/format'
import { shownValue, type RowLayout } from '@/lib/selection'
import { MOD, cn, shortcut } from '@/lib/utils'
import type { CellRef, StagedChanges } from '@/store'
import { needsRoom, renderValue, unsetLabels } from './ResultsGrid'

interface RecordViewProps {
  result: RowsResult
  staged: StagedChanges | undefined
  /** The cell the keyboard is on in the grid. Its row is the one shown, and its column the field that is open. */
  cell: CellRef
  /** Where the rows are drawn, so that the next row is the one below in the grid. */
  layout: RowLayout
  /** Where the columns are drawn: the fields are listed in that order, and hidden ones are left out. */
  drawn: ColumnLayout
  /** False while the result must not be changed, such as while it runs. */
  editable: boolean
  /** Counts the times the grid asked for the open field to be edited here, where there is room for it. */
  editRequest: number | null
  /** Asked after each render. True, once, when the keyboard is wanted here. */
  claimFocus(): boolean
  /** Changes when the keyboard is asked to come here while the view is open, so that it renders and asks. */
  focusRequest: number
  /** Selects a cell in the grid, which shows its row here and opens its field. */
  onSelect(cell: CellRef): void
  onStage(cell: CellRef, value: string | null): void
  onRevert(cell: CellRef): void
  /** Shows the open field in the value panel instead, where JSON is formatted. */
  onShowValue(): void
  /** Gives the keyboard back to the grid, and with `close` puts this view away. */
  onLeave(close: boolean): void
}

/** How an edit of a field ended. `value` is absent when nothing was typed, which changes nothing. */
interface FieldOutcome {
  value?: string | null
  /** Tab goes on to the next field, Shift+Tab back to the one before. */
  move?: 1 | -1
  /** The keyboard went elsewhere, such as to the grid by a click, and stays there. */
  left?: boolean
}

/**
 * One row of the result as a list of its fields: each column's name beside
 * its value, cut to one line, and the field the keyboard is on open in full.
 * It is the grid turned on its side for one row, so a wide table can be read
 * without scrolling sideways. Up and Down go to the row before and after, and
 * the grid follows. Fields are edited here as they are in the grid: staged,
 * NULL kept apart from empty text, and marked until they are saved.
 */
export function RecordView({
  result,
  staged,
  cell,
  layout,
  drawn,
  editable,
  editRequest,
  claimFocus,
  focusRequest,
  onSelect,
  onStage,
  onRevert,
  onShowValue,
  onLeave,
}: RecordViewProps) {
  const list = useRef<HTMLDivElement>(null)
  /**
   * The field being edited, with the text it started from and whether a key
   * press already replaced it. `handed` is an edit the grid handed over, which
   * gives the keyboard back to the grid when it ends.
   */
  const [editor, setEditor] = useState<
    (CellRef & { initial: string; typed: boolean; multiline: boolean; handed: boolean }) | null
  >(null)
  const [copied, setCopied] = useState(false)

  const { rows, columns } = result
  const editing = editable ? result.editing : undefined
  const row = cell.row
  const isNew = row >= rows.length
  const deleted = !isNew && Boolean(staged?.deleted[row])
  const position = layout.positionOf(row)
  const first = result.offset ?? 0
  const unset = isNew ? unsetLabels(result) : null

  const valueOf = (col: number): CellValue | undefined => shownValue(rows, staged, row, col)
  const isChanged = (col: number) => (isNew ? valueOf(col) !== undefined : !deleted && staged?.cells[row]?.[col] !== undefined)
  /** A row can only be changed if the values that identify it are all there. A new row needs none yet. */
  const hasKey = isNew || Boolean(editing?.key.every((col) => rows[row]?.[col] !== null))
  const canChange = (col: number) => Boolean(editing?.editable.includes(col)) && hasKey && !deleted
  const acceptsNull = (col: number) => Boolean(editing?.nullable.includes(col))

  useEffect(() => {
    if (claimFocus()) list.current?.focus({ preventScroll: true })
  }, [claimFocus, focusRequest])

  // The open field stays in view as the keyboard moves through the fields.
  useLayoutEffect(() => {
    list.current?.querySelector(`[data-field="${cell.col}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [cell.col, row])

  /** Starts editing a field. `typed` is the key that started it, which replaces the old value. */
  const startEdit = (col: number, typed?: string, handed = false) => {
    if (!canChange(col)) return false
    const value = valueOf(col)
    onSelect({ row, col })
    setEditor({
      row,
      col,
      initial: typed ?? (value == null ? '' : String(value)),
      typed: typed !== undefined,
      multiline: needsRoom(value),
      handed,
    })
    return true
  }

  // The grid hands over a value it has no room to edit. A request made as the
  // view opens is answered too: starting the edit clears it, through onSelect.
  const answered = useRef<number | null>(null)
  useEffect(() => {
    if (editRequest === answered.current) return
    answered.current = editRequest
    if (editRequest !== null) startEdit(cell.col, undefined, true)
    // Only a new request starts an edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editRequest])

  /** Selects the field at a position in the list, or the nearest one there is. */
  const openField = (at: number) => {
    const col = drawn.colAt(Math.min(Math.max(at, 0), drawn.count - 1))
    if (col !== undefined) onSelect({ row, col })
  }

  /** Goes to the row drawn before or after this one, on the same field. */
  const stepRow = (by: number) => {
    const next = Math.min(Math.max(position + by, 0), layout.count - 1)
    if (next !== position) onSelect({ row: layout.rowAt(next), col: cell.col })
  }

  const finishEdit = ({ value, move, left }: FieldOutcome) => {
    if (!editor) return
    const at = { row: editor.row, col: editor.col }
    setEditor(null)
    if (value !== undefined) onStage(at, value)
    if (left) return
    if (move) openField(drawn.positionOf(at.col) + move)
    // Enter in the grid on a long value comes back to the grid, as an edit in the grid would.
    if (editor.handed && !move) onLeave(false)
    else list.current?.focus({ preventScroll: true })
  }

  /**
   * Puts in what was typed, as leaving the box does. A click on another field
   * has to do this first: changing the field before the box loses the keyboard
   * would take the box away, and what was typed in it with it.
   */
  const leaveEditor = () => {
    list.current?.querySelector<HTMLElement>('[data-editor] input, [data-editor] textarea')?.blur()
  }

  // An edit belongs to its cell. If the row or the field changes under it some other way, the edit ends.
  useEffect(() => {
    if (editor && (editor.row !== row || editor.col !== cell.col)) setEditor(null)
  }, [editor, row, cell.col])

  const copy = () => {
    const value = valueOf(cell.col)
    void navigator.clipboard.writeText(copyText(value ?? ''))
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (editor) return
    const mod = event.ctrlKey || event.metaKey
    const at = drawn.positionOf(cell.col)
    if (event.key === 'Enter' && mod && event.shiftKey) {
      event.preventDefault()
      onLeave(true)
      return
    }
    if (mod && event.key.toLowerCase() === 'c') {
      event.preventDefault()
      copy()
      return
    }
    switch (event.key) {
      case 'ArrowUp':
      case 'ArrowDown':
        if (mod || event.altKey || event.shiftKey) return
        event.preventDefault()
        stepRow(event.key === 'ArrowDown' ? 1 : -1)
        return
      case 'Tab': {
        // Past the last field, or before the first, the keyboard leaves the list as usual.
        const next = at + (event.shiftKey ? -1 : 1)
        if (next < 0 || next >= drawn.count) return
        event.preventDefault()
        openField(next)
        return
      }
      case 'Home':
      case 'End':
        event.preventDefault()
        openField(event.key === 'Home' ? 0 : drawn.count - 1)
        return
      case 'Escape':
        event.preventDefault()
        onLeave(false)
        return
      case 'Enter':
      case 'F2':
        event.preventDefault()
        startEdit(cell.col)
        return
      case 'Delete':
      case 'Backspace':
        if (mod || !editing) return
        if (isNew) {
          // Clearing a field of a new row takes its value away again, which leaves it to the table.
          if (!isChanged(cell.col)) return
          event.preventDefault()
          onRevert(cell)
          return
        }
        // Clearing a field means NULL, where the column allows it.
        if (!canChange(cell.col) || !acceptsNull(cell.col)) return
        event.preventDefault()
        onStage(cell, null)
        return
      default:
        // Typing on a field starts editing it, and replaces what it held.
        if (event.key.length === 1 && !mod && !event.altKey && startEdit(cell.col, event.key)) event.preventDefault()
    }
  }

  const hidden = columns.length - drawn.count
  const label = isNew ? 'New row' : `Row ${formatCount(first + row + 1)}`

  return (
    <aside className="flex h-full min-w-0 flex-col border-l border-border bg-background">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-card pl-3 pr-1.5">
        <span className="shrink-0 text-[12px] font-medium">{label}</span>
        <span className="truncate text-[11px] text-faint" title="Where the row stands among those in the grid">
          {formatCount(position + 1)} of {formatCount(layout.count)}
        </span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="icon-sm"
          title="The row before (↑)"
          aria-label="The row before"
          disabled={position <= 0}
          onClick={() => stepRow(-1)}
        >
          <ChevronUp />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title="The row after (↓)"
          aria-label="The row after"
          disabled={position >= layout.count - 1}
          onClick={() => stepRow(1)}
        >
          <ChevronDown />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title={`Close (${shortcut(MOD, 'Shift', 'Enter')}); Escape goes back to the grid and leaves it open`}
          aria-label="Close the record view"
          onClick={() => onLeave(true)}
        >
          <X />
        </Button>
      </header>

      {(isNew || deleted) && (
        <div className="flex h-7 shrink-0 items-center border-b border-border bg-muted px-3 text-[11.5px] font-medium">
          {isNew ? 'A new row, not saved yet' : 'This row is deleted when you save'}
        </div>
      )}

      <div
        ref={list}
        role="grid"
        aria-label={`${label}, field by field`}
        aria-readonly={!editing}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto outline-none"
        onKeyDown={handleKeyDown}
      >
        {drawn.shown.map((col) => {
          const column = columns[col]
          const value = valueOf(col)
          const open = col === cell.col
          const changed = isChanged(col)
          const fixed = editing !== undefined && !editing.editable.includes(col)
          const editingHere = editor !== null && editor.col === col && editor.row === row
          return (
            <div
              key={col}
              role="row"
              aria-selected={open}
              data-field={col}
              data-open={open || undefined}
              data-changed={(changed && !isNew) || undefined}
              data-new={isNew || undefined}
              data-deleted={deleted || undefined}
              className="record-field"
              onMouseDown={(event) => {
                if (event.button !== 0 || (event.target as HTMLElement).closest('button, input, textarea')) return
                if (editor) leaveEditor()
                if (!open) onSelect({ row, col })
              }}
              onDoubleClick={(event) => {
                if (!(event.target as HTMLElement).closest('button, input, textarea')) startEdit(col)
              }}
            >
              <div className="record-name" role="rowheader" title={`${column.name}, ${column.dbType}`}>
                {column.primaryKey && <KeyRound className="size-3 shrink-0 text-tint" aria-label="Primary key" />}
                <span className="truncate">{column.name}</span>
                {fixed && <Lock className="size-2.5 shrink-0 text-faint" aria-label="Cannot be edited" />}
              </div>
              {open ? (
                <div className="record-open" role="gridcell">
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] tracking-wide text-faint">{column.dbType}</span>
                    {canChange(col) && !editingHere && (
                      <Button variant="ghost" size="icon-sm" title="Edit (Enter)" aria-label={`Edit ${column.name}`} onClick={() => startEdit(col)}>
                        <Pencil />
                      </Button>
                    )}
                    {changed && editing && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title={isNew ? 'Take this value away again and leave it to the table' : 'Undo this change'}
                        aria-label={isNew ? 'Do not set' : 'Undo this change'}
                        onClick={() => onRevert({ row, col })}
                      >
                        <Undo2 />
                      </Button>
                    )}
                    <Button variant="ghost" size="icon-sm" title={`Copy the value (${shortcut(MOD, 'C')})`} aria-label="Copy the value" onClick={copy}>
                      {copied ? <Check /> : <Copy />}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title="Show it in the value panel, where JSON is formatted"
                      aria-label="Show it in the value panel"
                      onClick={onShowValue}
                    >
                      <PanelRight />
                    </Button>
                  </div>
                  {editingHere ? (
                    <FieldEditor
                      key={`${editor.row}:${editor.col}`}
                      initial={editor.initial}
                      typed={editor.typed}
                      multiline={editor.multiline}
                      holds={value === null ? 'NULL' : value === undefined ? (unset?.[col] ?? '') : undefined}
                      nullable={acceptsNull(col)}
                      label={column.name}
                      onDone={finishEdit}
                    />
                  ) : (
                    <FullValue value={value} unset={unset?.[col] ?? null} />
                  )}
                  {changed && !editingHere && (
                    <p className="mt-1 text-[11px] font-medium text-foreground">
                      {isNew ? 'Given here' : 'Changed'}, not saved yet
                    </p>
                  )}
                </div>
              ) : (
                <div className="record-value" role="gridcell" data-number={column.kind === 'number' || undefined}>
                  {value === undefined
                    ? unset?.[col] && <span className="cell-unset">{unset[col]}</span>
                    : renderValue(value, column)}
                </div>
              )}
            </div>
          )
        })}
        {hidden > 0 && (
          <p className="px-3 py-2 text-[11.5px] text-faint">
            {plural(hidden, 'column')} hidden in the grid {hidden === 1 ? 'is' : 'are'} not listed here.
          </p>
        )}
      </div>
    </aside>
  )
}

/** A value in full, as it is stored. */
function FullValue({ value, unset }: { value: CellValue | undefined; unset: string | null }) {
  if (value === undefined) {
    return (
      <p className="text-[12px] text-muted-foreground">
        Not set. When the row is saved, the table decides what it holds{unset ? ` (${unset})` : ''}.
      </p>
    )
  }
  if (value === null) return <p className="cell-null font-mono">NULL</p>
  if (isBinary(value)) {
    return (
      <p className="selectable break-all font-mono text-[12px]">
        {value.preview.replace(/(..)/g, '$1 ')}
        <span className="ml-1 text-faint">
          {value.bytes > 32 ? `first 32 of ${formatCount(value.bytes)} bytes (${formatBytes(value.bytes)})` : `${formatCount(value.bytes)} bytes`}
        </span>
      </p>
    )
  }
  const text = String(value)
  if (text === '') return <p className="text-[12px] text-muted-foreground">Empty text, not NULL.</p>
  return <pre className="selectable record-text">{text}</pre>
}

interface FieldEditorProps {
  initial: string
  /** The first key press already replaced the old value. */
  typed: boolean
  /** The value has line breaks or is long, so it gets a box with room for them. */
  multiline: boolean
  /** What the field holds in place of text, such as NULL. The box shows it until something is typed. */
  holds: string | undefined
  nullable: boolean
  label: string
  onDone(outcome: FieldOutcome): void
}

/**
 * A box in place of a field's value. As in the grid, an untouched box changes
 * nothing, emptying it means empty text, and NULL has its own button. Enter
 * puts the value in, or Ctrl+Enter in a box with room for line breaks.
 */
function FieldEditor({ initial, typed, multiline, holds, nullable, label, onDone }: FieldEditorProps) {
  const box = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const [text, setText] = useState(initial)
  const [touched, setTouched] = useState(typed)
  const closed = useRef(false)

  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    element.focus({ preventScroll: true })
    if (typed) element.setSelectionRange(element.value.length, element.value.length)
    else if (!multiline) element.select()
  }, [typed, multiline])

  const done = (outcome: FieldOutcome) => {
    if (closed.current) return
    closed.current = true
    onDone(outcome)
  }
  const typedValue = (): FieldOutcome => (touched ? { value: text } : {})

  const props = {
    ref: box,
    value: text,
    spellCheck: false,
    'aria-label': `New value for ${label}`,
    placeholder: holds !== undefined && !touched ? holds : 'empty text',
    className: 'selectable',
    onChange: (event: { target: { value: string } }) => {
      setText(event.target.value)
      setTouched(true)
    },
    onBlur: () => done({ ...typedValue(), left: true }),
    onKeyDown: (event: KeyboardEvent) => {
      // Keys typed here are text, not moves between fields and rows.
      event.stopPropagation()
      if (event.nativeEvent.isComposing) return
      if (event.key === 'Enter' && (!multiline || event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        done(typedValue())
      } else if (event.key === 'Escape') {
        event.preventDefault()
        done({})
      } else if (event.key === 'Tab') {
        event.preventDefault()
        done({ ...typedValue(), move: event.shiftKey ? -1 : 1 })
      }
    },
  }

  return (
    <div data-editor className={cn('record-editor', multiline && 'record-editor-tall')}>
      {multiline ? <textarea rows={6} {...props} /> : <input {...props} />}
      <div className="flex items-center gap-1">
        {multiline && <span className="text-[10.5px] text-faint">{shortcut(MOD, 'Enter')} puts it in</span>}
        <div className="flex-1" />
        {nullable && (
          <button
            type="button"
            title="Store NULL instead of text"
            // Keep the focus in the box, so the click is not first taken as leaving it.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => done({ value: null })}
          >
            NULL
          </button>
        )}
      </div>
    </div>
  )
}
