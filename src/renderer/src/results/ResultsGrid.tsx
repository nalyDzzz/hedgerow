import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  columnResizingFeature,
  columnSizingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
} from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowUp,
  ArrowUpRight,
  Ban,
  CircleDashed,
  ClipboardList,
  Columns3,
  Copy,
  CopyPlus,
  Eraser,
  Eye,
  EyeOff,
  Funnel,
  FunnelX,
  KeyRound,
  Link2,
  Lock,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
  Undo2,
} from 'lucide-react'
import type { CellValue, ResultColumn, RowsResult } from '@shared/driver'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/menu'
import type { ColumnChange, ColumnLayout } from '@/lib/columns'
import { toTsv, type TextFormat } from '@/lib/extract'
import { copyText, formatBytes, formatCount, isBinary } from '@/lib/format'
import { canOrder } from '@/lib/order'
import { relatedValues, type RelatedRows } from '@/lib/related'
import {
  blockColumns,
  blockSize,
  blockValues,
  rowLayout,
  selectedBlock,
  shownValue,
  type CellSelection,
} from '@/lib/selection'
import { MOD, cn, isMac, shortcut } from '@/lib/utils'
import type { CellRef, NewRow, StagedChanges } from '@/store'

type Row = CellValue[]

// TanStack Table tracks column widths and resizing; the rows are virtualized separately.
const features = tableFeatures({ columnSizingFeature, columnResizingFeature })

const ROW_HEIGHT = 28
const HEADER_HEIGHT = 44
/** The narrowest the row numbers are drawn. A page far into a result needs more room for its numbers. */
const GUTTER_WIDTH = 56
/** Advance width of one character of the grid's 12px monospace font. */
const CHAR_WIDTH = 7.25
/** Longer text is cut for display only; the inspector and copy use the full value. */
const MAX_CELL_CHARS = 300
/** A click with the key that selects a column from its header instead of ordering by it. */
const MOD_CLICK = isMac ? '⌘-click' : 'Ctrl+click'
/** How close to an edge of the columns that scroll a dragged header scrolls them. */
const SCROLL_EDGE = 28

function estimateWidth(column: ResultColumn, rows: Row[], index: number): number {
  let chars = Math.max(column.name.length + (column.primaryKey ? 3 : 1), column.dbType.length * 0.85)
  const sample = Math.min(rows.length, 80)
  for (let r = 0; r < sample; r++) {
    const value = rows[r][index]
    const length = value === null ? 4 : isBinary(value) ? 26 : String(value).length
    if (length > chars) chars = length
  }
  return Math.round(Math.min(Math.max(chars * CHAR_WIDTH + 24, 64), 360))
}

const NO_NEW_ROWS: NewRow[] = []

/**
 * What a cell of a new row says while it has not been given a value: who will
 * decide it. Null for a column that stores nothing, such as an expression.
 */
export function unsetLabels(result: RowsResult): (string | null)[] {
  const { editing } = result
  return result.columns.map((column, index) => {
    if (!editing?.adding || !column.source) return null
    if (editing.adding.auto.includes(index)) return 'auto'
    if (editing.adding.required.includes(index)) return 'required'
    // Of the columns that cannot be typed into, a binary one takes its default and the rest are computed.
    return editing.editable.includes(index) || column.kind === 'binary' ? 'default' : 'auto'
  })
}

export function renderValue(value: CellValue, column: ResultColumn): ReactNode {
  if (value === null) return <span className="cell-null">NULL</span>
  if (isBinary(value)) {
    return (
      <span className="text-muted-foreground">
        0x{value.preview}
        {value.bytes > 32 ? '…' : ''}
        <span className="ml-2 text-faint">{formatBytes(value.bytes)}</span>
      </span>
    )
  }
  if (typeof value === 'number') return value
  const text = value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value
  if (column.kind === 'json') return <span className="text-[var(--syn-type)]">{text}</span>
  return text
}

/** A value that a one-line box would damage or cannot show whole. */
export function needsRoom(value: CellValue | undefined): boolean {
  return typeof value === 'string' && (value.length > MAX_CELL_CHARS || /[\r\n]/.test(value))
}

interface GridRowProps {
  index: number
  top: number
  /** What the database holds for this row. Absent for a row that is not in it yet. */
  row: Row | undefined
  columns: ResultColumn[]
  /** The columns drawn, by their place in the result, from the left. */
  shown: number[]
  /** How many of the columns drawn, from the left, are pinned there. */
  pinned: number
  cellStyles: CSSProperties[]
  /** The column of the cell the keyboard is on, when it is in this row, or -1. */
  selectedCol: number
  /** Where the first and last columns of this row that are selected are drawn, or -1 for both when none is. */
  from: number
  to: number
  /** More than one cell is selected, in this row or others. */
  multiple: boolean
  /** Values staged for this row, by column, when it has any. For a new row, the values it was given. */
  edits: Record<number, string | null> | undefined
  /** The row is marked to be deleted. */
  deleted: boolean
  /** For a new row: what each cell says until it is given a value. */
  unset?: (string | null)[]
  /** The rows were put in another order here, so a row's number is no longer where it stands. */
  moved?: boolean
  /** How many rows of the result come before the first one loaded, on a later page. */
  first: number
}

const GridRow = memo(function GridRow({
  index,
  top,
  row,
  columns,
  shown,
  pinned,
  cellStyles,
  selectedCol,
  from,
  to,
  multiple,
  edits,
  deleted,
  unset,
  moved,
  first,
}: GridRowProps) {
  return (
    <div
      role="row"
      className="grid-row"
      data-row={index}
      // The row of a single selected cell is lit up. Many selected cells are marked one by one.
      data-selected={selectedCol >= 0 && !multiple}
      data-in-range={(multiple && from >= 0) || undefined}
      data-changed={(row !== undefined && edits !== undefined) || undefined}
      data-deleted={deleted || undefined}
      data-new={row === undefined || undefined}
      style={{ top, width: 'var(--grid-width)' }}
    >
      <div
        className="grid-gutter"
        title={
          row === undefined
            ? 'A new row, not saved yet'
            : moved
              ? `Row ${formatCount(first + index + 1)} as the statement returned it`
              : undefined
        }
      >
        {row === undefined ? '+' : first + index + 1}
      </div>
      {shown.map((col, position) => {
        const column = columns[col]
        const changed = edits !== undefined && col in edits
        const value = changed ? edits[col] : row?.[col]
        return (
          <div
            key={col}
            role="gridcell"
            aria-selected={position >= from && position <= to}
            data-col={col}
            data-selected={col === selectedCol}
            data-in-range={(multiple && position >= from && position <= to) || undefined}
            data-changed={(changed && row !== undefined) || undefined}
            data-pinned={position < pinned || undefined}
            data-pin-edge={position === pinned - 1 || undefined}
            className={cn('grid-cell', column.kind === 'number' && value != null && 'cell-number')}
            style={cellStyles[col]}
          >
            {value === undefined ? (
              unset?.[col] && (
                <span className="cell-unset" data-required={unset[col] === 'required' || undefined}>
                  {unset[col]}
                </span>
              )
            ) : (
              renderValue(value, column)
            )}
          </div>
        )
      })}
    </div>
  )
})

/** How an edit in place ended. `value` is absent when nothing was typed, which changes nothing. */
interface EditOutcome {
  value?: string | null
  /** Tab moves on to the next cell, Shift+Tab back to the one before. */
  move?: 1 | -1
  /** The edit was ended from the keyboard, so the keyboard goes back to the grid. */
  refocus?: boolean
}

interface CellEditorProps {
  style: CSSProperties
  initial: string
  /** The first key press already replaced the old value. */
  typed: boolean
  /** What the cell holds in place of text, such as NULL. The box shows it until something is typed. */
  holds: string | undefined
  nullable: boolean
  alignRight: boolean
  onDone(outcome: EditOutcome): void
}

/**
 * A text box in place of one cell. An untouched box changes nothing, so opening
 * a NULL cell and leaving it does not turn the NULL into an empty string, and a
 * cell of a new row that was only looked at stays not set.
 * Emptying the box means an empty string; NULL has its own button.
 */
function CellEditor({ style, initial, typed, holds, nullable, alignRight, onDone }: CellEditorProps) {
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(initial)
  const [touched, setTouched] = useState(typed)
  const closed = useRef(false)

  useLayoutEffect(() => {
    const element = input.current
    if (!element) return
    element.focus({ preventScroll: true })
    if (typed) element.setSelectionRange(element.value.length, element.value.length)
    else element.select()
  }, [typed])

  const done = (outcome: EditOutcome) => {
    if (closed.current) return
    closed.current = true
    onDone(outcome)
  }
  const typedValue = (): EditOutcome => (touched ? { value: text } : {})

  return (
    <div data-editor className="cell-editor" style={style}>
      <input
        ref={input}
        value={text}
        spellCheck={false}
        aria-label="New value"
        // Shown while the box is empty: what an empty box will store.
        placeholder={holds !== undefined && !touched ? holds : 'empty text'}
        className={cn('selectable', alignRight && 'text-right')}
        onChange={(event) => {
          setText(event.target.value)
          setTouched(true)
        }}
        onBlur={() => done(typedValue())}
        onKeyDown={(event) => {
          // Keys typed here are text, not grid navigation.
          event.stopPropagation()
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            done({ ...typedValue(), refocus: true })
          } else if (event.key === 'Escape') {
            event.preventDefault()
            done({ refocus: true })
          } else if (event.key === 'Tab') {
            event.preventDefault()
            done({ ...typedValue(), move: event.shiftKey ? -1 : 1, refocus: true })
          }
        }}
      />
      {nullable && (
        <button
          type="button"
          tabIndex={-1}
          title="Store NULL instead of text"
          // Keep the focus in the box, so the click is not first taken as leaving it.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => done({ value: null, refocus: true })}
        >
          NULL
        </button>
      )}
    </div>
  )
}

function Shortcut({ children }: { children: string }) {
  return <span className="ml-auto pl-6 text-[11px] text-faint">{children}</span>
}

interface HeaderMenuProps {
  /** The columns it acts on, by their place in the result. */
  columns: number[]
  /** How many columns the result has. */
  everyColumn: number
  drawn: ColumnLayout
  onArrange(change: ColumnChange): void
  onManageColumns?(): void
  onCloseAutoFocus(event: Event): void
}

/** What a right-click on a column's header offers: hiding it, pinning it, and the list of every column. */
function HeaderMenu({ columns, everyColumn, drawn, onArrange, onManageColumns, onCloseAutoFocus }: HeaderMenuProps) {
  const pinned = columns.every((col) => {
    const at = drawn.positionOf(col)
    return at >= 0 && at < drawn.pinned
  })
  const noun = columns.length > 1 ? `${columns.length} columns` : 'column'
  const every = Array.from({ length: everyColumn }, (_, col) => col)
  return (
    <ContextMenuContent onCloseAutoFocus={onCloseAutoFocus}>
      <ContextMenuItem
        // The last column on show stays.
        disabled={columns.length >= drawn.count}
        onSelect={() => onArrange({ kind: 'show', columns, shown: false })}
      >
        <EyeOff />
        Hide {noun}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onArrange({ kind: 'pin', columns, pinned: !pinned })}>
        {pinned ? <PinOff /> : <Pin />}
        {pinned ? 'Unpin' : 'Pin'} {noun}
      </ContextMenuItem>
      {(drawn.count < everyColumn || drawn.pinned > 0 || onManageColumns) && <ContextMenuSeparator />}
      {drawn.count < everyColumn && (
        <ContextMenuItem onSelect={() => onArrange({ kind: 'show', columns: every, shown: true })}>
          <Eye />
          Show every column
        </ContextMenuItem>
      )}
      {drawn.pinned > 0 && (
        <ContextMenuItem onSelect={() => onArrange({ kind: 'pin', columns: every, pinned: false })}>
          <PinOff />
          Unpin every column
        </ContextMenuItem>
      )}
      {onManageColumns && (
        <ContextMenuItem onSelect={onManageColumns}>
          <Columns3 />
          Columns…
          <Shortcut>{shortcut(MOD, 'F12')}</Shortcut>
        </ContextMenuItem>
      )}
    </ContextMenuContent>
  )
}

/** The ways a selection can be copied besides plain text: the text formats, and SQL the driver writes. */
export type CopyFormat = TextFormat | 'insert' | 'where'

/** What Copy as offers, in the order of its menu. `noun` says what was copied, after "as". */
export const COPY_FORMATS: { format: CopyFormat; label: string; noun: string }[] = [
  { format: 'csv', label: 'CSV', noun: 'CSV' },
  { format: 'tsv', label: 'TSV', noun: 'TSV' },
  { format: 'markdown', label: 'Markdown table', noun: 'a Markdown table' },
  { format: 'json', label: 'JSON', noun: 'JSON' },
  { format: 'insert', label: 'INSERT statements', noun: 'INSERT statements' },
  { format: 'where', label: 'WHERE clause', noun: 'a WHERE clause' },
]

/** The selected cells, as a block: its columns, and the values of each of its rows in the order they are drawn. */
export interface CopiedCells {
  columns: ResultColumn[]
  rows: CellValue[][]
  /**
   * True when a cell of a new row has not been given a value yet. The table
   * decides what it will hold, so its text is empty and it cannot be written as SQL.
   */
  unset: boolean
}

interface ResultsGridProps {
  result: RowsResult
  /** The selected cells. Their row and column are the cell the keyboard is on. */
  selected: CellSelection | null
  /** Unsaved changes to show in place of the stored values. */
  staged: StagedChanges | undefined
  /** False while the result must not be changed, such as during a save. */
  editable: boolean
  /**
   * Asked after the selection moved. True, once, when something outside the grid
   * moved it and wants the keyboard to follow, as the Add row button does.
   */
  claimFocus(): boolean
  onSelect(selection: CellSelection): void
  /** Asks to show the selected value in full. */
  onOpen(): void
  /** Asks to edit a value in the value panel, where there is room for it. */
  onEditInPanel(cell: CellRef): void
  onStage(cell: CellRef, value: string | null): void
  onRevert(cell: CellRef): void
  onDeleteRow(row: number, deleted: boolean): void
  onAddRow(): void
  onDuplicateRow(row: number): void
  /**
   * The rows of the result to show, by their number in it and in the order to
   * draw them, when a search has narrowed them or an order has moved them. Rows
   * keep their numbers, so what is staged for one stays with it. New rows are
   * always shown, after the others.
   */
  visible?: number[]
  /** Said in place of the rows when there are none to show. */
  emptyNote?: string
  /**
   * Changes when a filter, an order or a search has put other rows in the grid,
   * which then starts from the top. Rows read back after a save keep their place.
   */
  startOver?: string
  /** The column the rows are ordered by, when a click on a header ordered them. */
  sort?: { column: number; direction: 'asc' | 'desc' } | null
  /** Present when a click on a header can order the rows by that column. */
  onSort?(column: number): void
  /**
   * True when that click orders the rows that are loaded, where they are. False
   * when it asks the database for them again, which only a stored column can be named for.
   */
  sortsLoaded?: boolean
  /** Present when the rows can be narrowed to those that hold a value in a column, or to those that do not. */
  onFilter?(column: number, value: CellValue, exclude: boolean): void
  /** Asks to copy the selected cells in another format than the plain text Ctrl+C gives. */
  onCopyAs(format: CopyFormat, cells: CopiedCells): void
  /** The ways from the result's rows to rows of other tables along the foreign keys, with what the menu calls each. */
  related?: { way: RelatedRows; label: string }[]
  /** Asks to open the rows one way leads to from a row, which hold these values in the way's target columns. */
  onRelated?(way: RelatedRows, values: CellValue[]): void
  /**
   * Where the columns are drawn: which are shown, in what order, and how many
   * are pinned at the left. Selecting, moving with the keys and copying go by it.
   */
  columnLayout: ColumnLayout
  /** Asks to hide, pin or move columns, from a header. */
  onArrange?(change: ColumnChange): void
  /** Asks to open the list of columns, where one is found, hidden, moved or pinned. */
  onManageColumns?(): void
  /**
   * Changes when something outside the grid asks it to bring the selected cell
   * into view. It takes the keyboard only when `claimFocus` says so.
   */
  revealRequest?: number
  /** Asks to show the selected row as a list of fields, and to give that list the keyboard. */
  onRecordView?(): void
}

export function ResultsGrid({
  result,
  selected,
  staged,
  editable,
  claimFocus,
  onSelect,
  onOpen,
  onEditInPanel,
  onStage,
  onRevert,
  onDeleteRow,
  onAddRow,
  onDuplicateRow,
  visible,
  emptyNote,
  startOver,
  sort,
  onSort,
  sortsLoaded = false,
  onFilter,
  onCopyAs,
  related = [],
  onRelated,
  columnLayout: drawn,
  onArrange,
  onManageColumns,
  revealRequest,
  onRecordView,
}: ResultsGridProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const [editor, setEditor] = useState<(CellRef & { initial: string; typed: boolean }) | null>(null)
  /** The cell that Edit in the menu was chosen for, until the menu has closed. */
  const editAfterMenu = useRef<CellRef | null>(null)
  /** Set when the grid itself is about to move the selection somewhere that may be out of view. */
  const revealNext = useRef(false)
  /** True from the press that starts dragging a column's edge until the next press on a header. */
  const draggedEdge = useRef(false)
  /** True from letting go of a header that was dragged to move its column until the next press on a header. */
  const movedHeader = useRef(false)
  /** The column a header was dragged to, before or after, while one is dragged. */
  const [headerDrag, setHeaderDrag] = useState<{ col: number; beside: number; after: boolean } | null>(null)
  /** The column whose header was right-clicked, for the menu that opened on it. */
  const [headerMenu, setHeaderMenu] = useState<number | null>(null)
  /** Set when Columns… in a header's menu was chosen, so that the list keeps the keyboard. */
  const managingColumns = useRef(false)
  /** Ends the drag that is selecting cells, while one is. */
  const endDrag = useRef<(() => void) | null>(null)
  const { rows } = result
  const editing = editable ? result.editing : undefined
  // New rows come after the rows of the result, and are numbered on from them.
  const added = staged?.added ?? NO_NEW_ROWS
  /**
   * A row is known by its number in the result, which is what selection and
   * staged changes use. Its position is where it is drawn, counted from the
   * top. The two only differ while a search hides some rows or an order has moved them.
   */
  const layout = useMemo(() => rowLayout(rows.length, added.length, visible), [rows.length, added.length, visible])
  const { rowAt, positionOf } = layout
  const total = layout.count
  const block = selectedBlock(selected, layout, drawn)
  const multiple = block !== null && blockSize(block) > 1
  /** The rows stand in an order made here, so a row's number no longer says where it is. */
  const moved = sortsLoaded && Boolean(sort)
  const unset = useMemo(() => unsetLabels(result), [result])

  const columns = useMemo<ColumnDef<typeof features, Row>[]>(
    () =>
      result.columns.map((column, index) => ({
        id: String(index),
        accessorFn: (row: Row) => row[index],
        size: estimateWidth(column, result.rows, index),
        minSize: 44,
        maxSize: 2400,
      })),
    [result],
  )

  const table = useTable({ features, columns, data: rows, columnResizeMode: 'onChange' })
  // In the order of the result. The columns are drawn in the order `drawn` gives.
  const headers = table.getHeaderGroups()[0]?.headers ?? []
  const widths = headers.map((header) => header.getSize())
  // Rows on a later page go on from the number the page starts at.
  const first = result.offset ?? 0
  const gutter = Math.max(GUTTER_WIDTH, Math.ceil(20 + String(first + rows.length).length * CHAR_WIDTH))
  /** Where each column drawn starts, by position, counted from the end of the row numbers. */
  const starts: number[] = []
  let drawnWidth = 0
  for (const col of drawn.shown) {
    starts.push(drawnWidth)
    drawnWidth += widths[col]
  }
  /** How much of the width the pinned columns take, which the rest scroll under. */
  const pinnedWidth = drawn.pinned > 0 ? starts[drawn.pinned - 1] + widths[drawn.shown[drawn.pinned - 1]] : 0
  const gridWidth = gutter + drawnWidth

  const virtualizer = useVirtualizer({
    count: total,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    paddingStart: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
  })

  // Widths live in CSS variables so resizing a column re-renders no rows.
  const sizeVars: Record<string, string> = { '--grid-width': `${gridWidth}px`, '--gutter-width': `${gutter}px` }
  widths.forEach((width, index) => {
    sizeVars[`--w-${index}`] = `${width}px`
  })
  const cellStyles = useMemo<CSSProperties[]>(() => {
    const styles: CSSProperties[] = result.columns.map((_, index) => ({ width: `var(--w-${index})` }))
    // A pinned column stays where it is drawn while the rest scroll under it. Its place is
    // worked out from the widths in CSS, so that resizing a column still re-renders no rows.
    let left = 'var(--gutter-width)'
    drawn.shown.slice(0, drawn.pinned).forEach((col) => {
      styles[col] = { ...styles[col], left: `calc(${left})` }
      left = `${left} + var(--w-${col})`
    })
    return styles
  }, [result.columns, drawn])

  const isNew = (row: number) => row >= rows.length
  /**
   * The value a cell shows: the staged one if it has one, otherwise what is stored.
   * Undefined for a cell of a new row that has not been given a value.
   */
  const shown = (cell: CellRef): CellValue | undefined => shownValue(rows, staged, cell.row, cell.col)
  /** The cell holds a value that is not saved. In a new row that is any value at all. */
  const isChanged = (cell: CellRef) =>
    isNew(cell.row) ? shown(cell) !== undefined : staged?.cells[cell.row]?.[cell.col] !== undefined
  const isDeleted = (row: number) => Boolean(staged?.deleted[row])
  /** A row can only be changed if the values that identify it are all there. A new row needs none yet. */
  const hasKey = (row: number) => isNew(row) || Boolean(editing?.key.every((col) => rows[row][col] !== null))
  const canChange = (cell: CellRef) =>
    Boolean(editing?.editable.includes(cell.col)) && hasKey(cell.row) && !isDeleted(cell.row)
  const acceptsNull = (col: number) => Boolean(editing?.nullable.includes(col))

  const reveal = (cell: CellRef) => {
    const position = positionOf(cell.row)
    if (position >= 0) virtualizer.scrollToIndex(position, { align: 'auto' })
    const element = scroller.current
    const at = drawn.positionOf(cell.col)
    // A pinned column is always in view, and a hidden one never is.
    if (!element || at < drawn.pinned) return
    const left = starts[at]
    const right = left + widths[cell.col]
    const visible = element.clientWidth - gutter
    if (left < element.scrollLeft + pinnedWidth) element.scrollLeft = left - pinnedWidth
    else if (right > element.scrollLeft + visible) element.scrollLeft = right - visible
  }

  /** Where the last column is drawn. Columns are counted where they are drawn, so hidden ones are skipped. */
  const lastColumn = drawn.count - 1
  const clampPosition = (position: number) => Math.min(Math.max(position, 0), total - 1)
  const clampColumn = (position: number) => Math.min(Math.max(position, 0), lastColumn)
  /** The column the keyboard is on, where it is drawn, or the first one when it is hidden. */
  const focusColumn = (selection: CellSelection) => Math.max(drawn.positionOf(selection.col), 0)

  /** Selects the cell at a position in the grid, or the nearest one there is. */
  const selectAt = (position: number, colPosition: number) => {
    const next = { row: rowAt(clampPosition(position)), col: drawn.colAt(clampColumn(colPosition)) }
    onSelect(next)
    reveal(next)
  }

  /** Where a selection was started from: its other corner, or the cell the keyboard is on when that is hidden. */
  const anchorOf = (selection: CellSelection): CellRef =>
    selection.anchor && positionOf(selection.anchor.row) >= 0 && drawn.positionOf(selection.anchor.col) >= 0
      ? selection.anchor
      : { row: selection.row, col: selection.col }

  /**
   * Moves the cell the keyboard is on to a position in the grid, or the nearest
   * one there is, and stretches the selection to it from where it was started.
   * Whole rows or columns stay whole.
   */
  const extendTo = (position: number, colPosition: number) => {
    if (!selected) return
    const next: CellSelection = {
      row: rowAt(clampPosition(position)),
      col: drawn.colAt(clampColumn(colPosition)),
      anchor: anchorOf(selected),
      whole: selected.whole,
    }
    onSelect(next)
    reveal(next)
  }

  /** True when a cell, or with `wholeRow` its row, is in the selection. */
  const inSelection = (cell: CellRef, wholeRow: boolean) => {
    const position = positionOf(cell.row)
    const at = drawn.positionOf(cell.col)
    return (
      block !== null &&
      position >= block.top &&
      position <= block.bottom &&
      (wholeRow ? block.left === 0 && block.right === lastColumn : at >= block.left && at <= block.right)
    )
  }

  /** The selected cells, with the values they show, row by row as they are drawn. */
  const copiedCells = (): CopiedCells => {
    if (!block) return { columns: [], rows: [], unset: false }
    let unset = false
    // What is copied is what the block shows: the columns on show, in the order they are drawn.
    const values = blockValues(block, layout, drawn, rows, staged).map((row) =>
      row.map((value) => {
        if (value !== undefined) return value
        unset = true
        return ''
      }),
    )
    return { columns: blockColumns(block, drawn).map((col) => result.columns[col]), rows: values, unset }
  }

  /**
   * Copies the selection as plain text. One cell goes as it is. More go as
   * tab-separated values, which paste into a spreadsheet in the same shape.
   */
  const copy = () => {
    if (!selected) return
    const text = multiple ? toTsv(copiedCells().rows) : copyText(shown(selected) ?? '')
    void navigator.clipboard.writeText(text)
  }

  /**
   * Where the column under the pointer is drawn, or the nearest one. Over the
   * pinned columns while the rest are scrolled sideways, it is the first of the
   * rest in view unless `intoPinned`, so that a drag that started among them
   * scrolls them back before it reaches the pinned ones.
   */
  const columnAtX = (clientX: number, intoPinned: boolean): number => {
    const element = scroller.current
    if (!element || drawn.count === 0) return 0
    const onScreen = Math.max(clientX - element.getBoundingClientRect().left, gutter) - gutter
    const x =
      onScreen < pinnedWidth && (intoPinned || element.scrollLeft === 0)
        ? onScreen
        : Math.max(onScreen, pinnedWidth) + element.scrollLeft
    let position = 0
    while (position < lastColumn && x >= starts[position] + widths[drawn.colAt(position)]) position += 1
    return position
  }

  /**
   * The cell under the pointer: its row by where it is drawn, and its column.
   * Past an edge of the rows, or over the header or the row numbers that cover
   * some of them, it is the nearest one in view.
   */
  const pointAt = (clientX: number, clientY: number, intoPinned: boolean): { position: number; col: number } | null => {
    const element = scroller.current
    if (!element || total === 0) return null
    const box = element.getBoundingClientRect()
    const y = Math.max(clientY - box.top, HEADER_HEIGHT) - HEADER_HEIGHT + element.scrollTop
    return { position: clampPosition(Math.floor(y / ROW_HEIGHT)), col: drawn.colAt(columnAtX(clientX, intoPinned)) }
  }

  /**
   * Follows the pointer while the button stays down, stretching the selection
   * from `anchor` to the cell under it. Selecting whole rows, only the row
   * follows; whole columns, only the column. Near an edge the grid scrolls, so
   * the selection can reach what is out of view.
   */
  const startDrag = (anchor: CellRef, whole: CellSelection['whole'], from: CellRef, pointer: { x: number; y: number }) => {
    endDrag.current?.()
    let reached = `${from.row}:${from.col}`
    // Started on a pinned column, the drag reaches the other pinned ones where they are. Started on
    // one of the rest, it scrolls them back first, past the columns that are under the pinned ones.
    const intoPinned = drawn.positionOf(anchor.col) < drawn.pinned
    const follow = () => {
      const point = pointAt(pointer.x, pointer.y, intoPinned)
      if (!point) return
      const row = whole === 'columns' ? from.row : rowAt(point.position)
      const col = whole === 'rows' ? from.col : point.col
      if (`${row}:${col}` === reached) return
      reached = `${row}:${col}`
      onSelect({ row, col, anchor, whole })
    }
    /** How far to scroll this frame: further the further the pointer is past the edge. */
    const speed = (past: number) => (past === 0 ? 0 : Math.sign(past) * Math.min(Math.abs(past) / 2 + 2, 40))
    let frame = requestAnimationFrame(function scroll() {
      const element = scroller.current
      if (!element) return
      const box = element.getBoundingClientRect()
      const beyond = (at: number, low: number, high: number) => (at < low ? at - low : at > high ? at - high : 0)
      const down = whole === 'columns' ? 0 : beyond(pointer.y, box.top + HEADER_HEIGHT, box.bottom)
      const across =
        whole === 'rows' ? 0 : beyond(pointer.x, box.left + gutter + (intoPinned ? 0 : pinnedWidth), box.right)
      if (down !== 0 || across !== 0) {
        element.scrollTop += speed(down)
        element.scrollLeft += speed(across)
        follow()
      }
      frame = requestAnimationFrame(scroll)
    })
    const move = (event: globalThis.MouseEvent) => {
      // Let go outside the window, the button is up without a word.
      if (event.buttons === 0) return stop()
      pointer = { x: event.clientX, y: event.clientY }
      follow()
    }
    const stop = () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', stop)
      endDrag.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', stop)
    endDrag.current = stop
  }

  // A drag outlives nothing: the grid may be replaced while the button is still down.
  useEffect(() => () => endDrag.current?.(), [])

  /**
   * Follows a press on a header. Dragged sideways, its column moves: it goes
   * before or after the column it is let go over, whichever half of it the
   * pointer is on, and is pinned when that column is pinned. Near either edge
   * of the columns that scroll, they scroll. Let go where it started, the press
   * is a click.
   */
  const startHeaderDrag = (col: number, startX: number) => {
    if (!onArrange) return
    endDrag.current?.()
    let pointerX = startX
    let dragging = false
    let target: { beside: number; after: boolean } | null = null
    const aim = () => {
      const element = scroller.current
      if (!element) return
      const position = columnAtX(pointerX, true)
      const beside = drawn.colAt(position)
      const scrolled = position < drawn.pinned ? 0 : element.scrollLeft
      const left = element.getBoundingClientRect().left + gutter + starts[position] - scrolled
      const after = pointerX > left + widths[beside] / 2
      target = beside === col ? null : { beside, after }
      setHeaderDrag({ col, beside: target?.beside ?? col, after })
    }
    let frame = requestAnimationFrame(function scroll() {
      const element = scroller.current
      if (!element) return
      if (dragging) {
        const box = element.getBoundingClientRect()
        const low = box.left + gutter + pinnedWidth + SCROLL_EDGE
        const high = box.right - SCROLL_EDGE
        const past = pointerX < low ? pointerX - low : pointerX > high ? pointerX - high : 0
        const before = element.scrollLeft
        if (past !== 0) element.scrollLeft += Math.sign(past) * Math.min(Math.abs(past) / 2 + 2, 30)
        if (element.scrollLeft !== before) aim()
      }
      frame = requestAnimationFrame(scroll)
    })
    const move = (event: globalThis.MouseEvent) => {
      if (event.buttons === 0) return stop(false)
      pointerX = event.clientX
      if (!dragging && Math.abs(pointerX - startX) < 5) return
      dragging = true
      aim()
    }
    const stop = (drop: boolean) => {
      cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', letGo)
      endDrag.current = null
      if (!dragging) return
      setHeaderDrag(null)
      movedHeader.current = true
      if (drop && target) onArrange({ kind: 'move', column: col, ...target })
    }
    const letGo = () => stop(true)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', letGo)
    endDrag.current = () => stop(false)
  }

  /** Selects whole columns from a header: the one pressed, or with `extend` from where the selection started to it. */
  const selectColumns = (col: number, extend: boolean, pointer: { x: number; y: number }) => {
    if (total === 0) return
    // The keyboard stays in its row, or goes to the first one.
    const row = selected && positionOf(selected.row) >= 0 ? selected.row : rowAt(0)
    const anchor = extend && selected ? anchorOf(selected) : { row, col }
    onSelect({ row, col, anchor, whole: 'columns' })
    startDrag(anchor, 'columns', { row, col }, pointer)
  }

  /** Selects every cell. The keyboard stays where it is. */
  const selectAll = () => {
    if (total === 0) return
    const position = selected ? positionOf(selected.row) : -1
    const focus =
      selected && position >= 0 && drawn.positionOf(selected.col) >= 0
        ? { row: selected.row, col: selected.col }
        : { row: rowAt(0), col: drawn.colAt(0) }
    onSelect({ ...focus, whole: 'all' })
  }

  /**
   * Starts editing a cell. `typed` is the key that started it, which replaces
   * the old value. A value with line breaks, or too long to see whole, is
   * edited in the value panel instead: a one-line box would flatten it. So is
   * a JSON column's, which the panel lays out and colors as it shows it.
   */
  const startEdit = (cell: CellRef, typed?: string) => {
    if (!canChange(cell)) return false
    const value = shown(cell)
    if (typed === undefined && (needsRoom(value) || result.columns[cell.col].kind === 'json')) {
      onEditInPanel(cell)
      return true
    }
    reveal(cell)
    setEditor({ ...cell, initial: typed ?? (value == null ? '' : String(value)), typed: typed !== undefined })
    return true
  }

  /** The last request to bring the selected cell into view that was answered. */
  const revealed = useRef(revealRequest)
  // A new row is added below the last one, which is usually out of view.
  useEffect(() => {
    if (!selected) return
    const asked = revealRequest !== revealed.current
    revealed.current = revealRequest
    const wanted = claimFocus()
    if (!wanted && !revealNext.current && !asked) return
    revealNext.current = false
    reveal(selected)
    if (wanted) scroller.current?.focus({ preventScroll: true })
    // Runs when the selection moves, a row is added or the cell is asked for, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.row, selected?.col, total, revealRequest])

  const finishEdit = ({ value, move, refocus }: EditOutcome) => {
    if (!editor) return
    const cell = { row: editor.row, col: editor.col }
    setEditor(null)
    if (value !== undefined) onStage(cell, value)
    if (move) selectAt(positionOf(cell.row), drawn.positionOf(cell.col) + move)
    // Not after a click elsewhere: the focus belongs to whatever was clicked.
    if (refocus) scroller.current?.focus({ preventScroll: true })
  }

  const cellAt = (target: EventTarget): CellRef | null => {
    const element = target as HTMLElement
    const cell = element.closest<HTMLElement>('[data-col]')
    const row = element.closest<HTMLElement>('[data-row]')
    return cell && row ? { row: Number(row.dataset.row), col: Number(cell.dataset.col) } : null
  }

  /** The ways out of the rows along a key that a column is part of. */
  const keysOf = (col: number) => (onRelated ? related.filter((each) => each.way.direction === 'out' && each.way.columns.includes(col)) : [])
  /** The way a Ctrl+click on a value of the column follows: the first key it is part of. */
  const keyAt = (col: number) => keysOf(col)[0]
  /** The values a row shows for a way, or null when it leads nowhere from that row. */
  const relatedValuesAt = (way: RelatedRows, row: number) => relatedValues(way, (col) => shown({ row, col }))

  /**
   * A press on a cell selects it, and dragging from there selects the block up
   * to where the button is let go. A press on a row number does the same for
   * whole rows. With Shift, the selection stretches from where it started.
   */
  const handleMouseDown = (event: MouseEvent) => {
    if (event.button !== 0 && event.button !== 2) return
    const target = event.target as HTMLElement
    const line = target.closest<HTMLElement>('[data-row]')
    const cellElement = target.closest<HTMLElement>('[data-col]')
    const onNumber = !cellElement && target.closest('.grid-gutter') !== null
    if (!line || (!cellElement && !onNumber)) return
    // A row number keeps the keyboard in the column it was in.
    const col = cellElement
      ? Number(cellElement.dataset.col)
      : selected && drawn.positionOf(selected.col) >= 0
        ? selected.col
        : drawn.colAt(0)
    const cell = { row: Number(line.dataset.row), col }
    const whole = onNumber ? ('rows' as const) : undefined

    // With Ctrl (Cmd on a Mac), a value of a foreign key opens the row it points at.
    if (event.button === 0 && (event.ctrlKey || event.metaKey) && !event.shiftKey && !onNumber) {
      const way = keyAt(cell.col)?.way
      const values = way && relatedValuesAt(way, cell.row)
      if (way && values) {
        event.preventDefault()
        onSelect(cell)
        onRelated?.(way, values)
        return
      }
    }

    if (event.button === 2) {
      // A right-click inside the selection keeps it, for the menu to act on.
      if (multiple && inSelection(cell, onNumber)) return
      onSelect(whole ? { ...cell, anchor: cell, whole } : cell)
      return
    }
    const anchor = event.shiftKey && selected ? anchorOf(selected) : cell
    onSelect(whole || anchor !== cell ? { ...cell, anchor, whole } : cell)
    startDrag(anchor, whole, cell, { x: event.clientX, y: event.clientY })
  }

  const handleDoubleClick = (event: MouseEvent) => {
    const cell = cellAt(event.target)
    if (cell && !startEdit(cell)) onOpen()
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    const mod = event.ctrlKey || event.metaKey
    // Ctrl+F12, as in DataGrip, opens the list of columns.
    if (event.key === 'F12' && mod && !event.altKey && !event.shiftKey && onManageColumns) {
      event.preventDefault()
      onManageColumns()
      return
    }
    // Ctrl+Shift+Enter, as in DataGrip, shows the row as a list of fields. There it closes the list again.
    if (event.key === 'Enter' && mod && event.shiftKey && !event.altKey && onRecordView) {
      event.preventDefault()
      onRecordView()
      return
    }
    if (!selected || total === 0) return
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 0) / ROW_HEIGHT) - 2)
    // The keys move through the rows and columns that are on show, in the order they are drawn.
    let row = Math.max(positionOf(selected.row), 0)
    let col = focusColumn(selected)

    if (mod && event.key.toLowerCase() === 'c') {
      event.preventDefault()
      copy()
      return
    }
    if (mod && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      selectAll()
      return
    }
    // Shift+Space selects the rows of the selection whole, Ctrl+Space its columns, and both together everything.
    if (event.key === ' ' && (event.shiftKey || event.ctrlKey) && !event.altKey && !event.metaKey) {
      event.preventDefault()
      const whole = event.shiftKey && event.ctrlKey ? 'all' : event.shiftKey ? 'rows' : 'columns'
      onSelect({ row: selected.row, col: selected.col, anchor: anchorOf(selected), whole })
      return
    }
    if (event.key === 'Escape' && multiple) {
      event.preventDefault()
      onSelect({ row: selected.row, col: selected.col })
      return
    }

    switch (event.key) {
      case 'ArrowDown':
        row += 1
        break
      case 'ArrowUp':
        row -= 1
        break
      case 'ArrowRight':
        col += 1
        break
      case 'ArrowLeft':
        col -= 1
        break
      case 'PageDown':
        row += page
        break
      case 'PageUp':
        row -= page
        break
      case 'Home':
        col = 0
        if (mod) row = 0
        break
      case 'End':
        col = lastColumn
        if (mod) row = total - 1
        break
      case 'Enter':
      case 'F2':
        event.preventDefault()
        if (!startEdit(selected) && event.key === 'Enter') onOpen()
        return
      case 'Delete':
      case 'Backspace':
        if (mod) {
          // With Ctrl or Cmd it is the row that goes, or comes back. Only one at a time.
          if (!editing || !hasKey(selected.row) || (block && block.top !== block.bottom)) return
          event.preventDefault()
          onDeleteRow(selected.row, !isDeleted(selected.row))
          return
        }
        // Clearing acts on one cell. With more selected, it would be unclear which.
        if (!editing || multiple) return
        if (isNew(selected.row)) {
          // Clearing a cell of a new row takes its value away again, which leaves it to the table.
          if (!isChanged(selected)) return
          event.preventDefault()
          onRevert(selected)
          return
        }
        // Clearing a cell means NULL, where the column allows it.
        if (!canChange(selected) || !acceptsNull(selected.col)) return
        event.preventDefault()
        onStage(selected, null)
        return
      default:
        // Typing on a cell starts editing it, and replaces what it held.
        if (event.key.length === 1 && !mod && !event.altKey && startEdit(selected, event.key)) {
          event.preventDefault()
        }
        return
    }

    event.preventDefault()
    // With Shift the selection stretches to where the keyboard goes.
    if (event.shiftKey) extendTo(row, col)
    else selectAt(row, col)
  }

  /**
   * Where the box that edits a cell goes. The box for a pinned column is drawn
   * in a layer that stays at the left as the rest scroll, so its place is
   * counted from below the header and from the left edge of the grid.
   */
  const editorStyle = (cell: CellRef, pinned: boolean): CSSProperties => ({
    top: (pinned ? 0 : HEADER_HEIGHT) + positionOf(cell.row) * ROW_HEIGHT,
    left: gutter + (starts[drawn.positionOf(cell.col)] ?? 0),
    width: widths[cell.col],
    height: ROW_HEIGHT,
  })

  const menuCell =
    selected &&
    selected.row < rows.length + added.length &&
    positionOf(selected.row) >= 0 &&
    drawn.positionOf(selected.col) >= 0
      ? { row: selected.row, col: selected.col }
      : null
  const menuNew = menuCell !== null && isNew(menuCell.row)

  /**
   * The columns a header's menu acts on: the one it was opened on, or every
   * column of the selection when whole columns are selected and it is one of them.
   */
  const headerColumns = (col: number): number[] => {
    const at = drawn.positionOf(col)
    const wholeColumns = block !== null && multiple && block.top === 0 && block.bottom === total - 1
    return wholeColumns && at >= block.left && at <= block.right ? blockColumns(block, drawn) : [col]
  }
  const menuValue = menuCell ? shown(menuCell) : undefined
  // A value has to fit a one-line condition, and a binary one is only known by its first bytes.
  const canFilter = menuValue !== undefined && !isBinary(menuValue) && !needsRoom(menuValue)

  // Other rows start from the top. The columns stay where they were scrolled to.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0
  }, [startOver])
  const menuColumn = menuCell ? result.columns[menuCell.col] : undefined
  /** The keys the cell the menu is for is part of, and the keys that point at its row. */
  const menuWays = menuCell ? keysOf(menuCell.col) : []
  // A new row is not in the table yet, so nothing points at it.
  const menuBack = onRelated && !menuNew ? related.filter((each) => each.way.direction === 'in') : []

  return (
    <div
      ref={scroller}
      role="grid"
      tabIndex={0}
      aria-rowcount={total}
      aria-colcount={drawn.count}
      aria-readonly={!editing}
      className="h-full overflow-auto bg-background outline-none"
      style={sizeVars as CSSProperties}
      onKeyDown={handleKeyDown}
    >
      <ContextMenu>
        <ContextMenuTrigger
          asChild
          // The menu is about cells, so it has nothing to offer on the header or past the last row.
          onContextMenu={(event) => {
            const target = event.target as HTMLElement
            if (!cellAt(target) && !target.closest('[data-row] .grid-gutter')) event.preventDefault()
          }}
        >
          <div
            className="relative"
            style={{ height: virtualizer.getTotalSize(), width: 'var(--grid-width)', minWidth: '100%' }}
            onMouseDown={handleMouseDown}
            onDoubleClick={handleDoubleClick}
          >
            <ContextMenu>
              <ContextMenuTrigger
                asChild
                disabled={!onArrange}
                // The menu is about the column whose header was right-clicked.
                onContextMenu={(event) => {
                  const header = (event.target as HTMLElement).closest<HTMLElement>('[data-header]')
                  if (!header) return event.preventDefault()
                  setHeaderMenu(Number(header.dataset.header))
                }}
              >
                <div
                  role="row"
                  className="sticky top-0 z-20 flex border-b border-border bg-card"
                  style={{ height: HEADER_HEIGHT, width: 'var(--grid-width)', minWidth: '100%' }}
                >
                  <div
                    className="sticky left-0 z-10 shrink-0 border-r border-border bg-card hover:bg-muted"
                    style={{ width: gutter }}
                    title={`Select every cell (${shortcut(MOD, 'A')})`}
                    onMouseDown={(event) => event.button === 0 && selectAll()}
                  />
                  {drawn.shown.map((index, position) => {
                    const header = headers[index]
                    const column = result.columns[index]
                    const fixed = editing !== undefined && !editing.editable.includes(index)
                    const name = column.table ? `${column.table}.${column.name}` : column.name
                    // Only a column the table stores can be put after ORDER BY by its name. The rows that
                    // are loaded can be ordered by any column whose values are loaded whole.
                    const sortable = onSort !== undefined && (sortsLoaded ? canOrder(column) : column.source !== undefined)
                    const sorted = sort?.column === index ? sort.direction : undefined
                    const Arrow = sorted === 'desc' ? ArrowDown : ArrowUp
                    const pinned = position < drawn.pinned
                    const dropping = headerDrag !== null && headerDrag.beside === index && headerDrag.col !== index
                    return (
                      <div
                        key={header.id}
                        role="columnheader"
                        aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                        data-header={index}
                        data-in-range={(multiple && block && position >= block.left && position <= block.right) || undefined}
                        data-pinned={pinned || undefined}
                        data-pin-edge={position === drawn.pinned - 1 || undefined}
                        className={cn(
                          'relative flex shrink-0 flex-col justify-center border-r border-border px-2.5',
                          sortable && 'hover:bg-muted',
                          pinned && 'sticky z-[5] bg-card',
                          headerDrag?.col === index && 'opacity-50',
                        )}
                        style={cellStyles[index]}
                        title={
                          (fixed ? `${name}. This column cannot be edited here.` : name) +
                          (sortable
                            ? sorted === 'asc'
                              ? '\nClick to order from the highest down.'
                              : sorted === 'desc'
                                ? sortsLoaded
                                  ? '\nClick to put the rows back in the order they were loaded in.'
                                  : '\nClick to take the order away.'
                                : sortsLoaded
                                  ? '\nClick to order the loaded rows by it. The database is not asked again.'
                                  : '\nClick to order the rows by it.'
                            : onSort !== undefined && sortsLoaded
                              ? '\nOnly the start of a binary value is loaded, so the rows cannot be ordered by it here.'
                              : '') +
                          `\n${MOD_CLICK} to select the column, Shift+click to select the columns up to it.` +
                          (onArrange ? '\nDrag to move the column. Right-click to hide or pin it.' : '')
                        }
                        onMouseDown={(event) => {
                          draggedEdge.current = false
                          movedHeader.current = false
                          if (event.button !== 0) return
                          // With a key held, a header selects its column instead of ordering by it.
                          if (event.ctrlKey || event.metaKey || event.shiftKey) {
                            selectColumns(index, event.shiftKey, { x: event.clientX, y: event.clientY })
                          } else {
                            startHeaderDrag(index, event.clientX)
                          }
                        }}
                        // Letting go of a column's edge over its header is the end of a drag, not a click on it,
                        // and so is letting go of a header that was dragged to move its column.
                        onClick={
                          sortable
                            ? (event) =>
                                !draggedEdge.current &&
                                !movedHeader.current &&
                                !(event.ctrlKey || event.metaKey || event.shiftKey) &&
                                onSort(index)
                            : undefined
                        }
                      >
                        <div className="flex items-center gap-1 text-[12px] font-medium leading-tight">
                          {column.primaryKey && <KeyRound className="size-3 shrink-0 text-tint" aria-label="Primary key" />}
                          <span className="truncate">{column.name}</span>
                          {keyAt(index) && (
                            <span
                              className="shrink-0 text-faint"
                              title={`Points at ${keysOf(index).map(({ way }) => way.target.table).join(' and ')}. ${MOD_CLICK} a value to open its row.`}
                            >
                              <Link2 className="size-3" aria-label="Foreign key" />
                            </span>
                          )}
                          {fixed && <Lock className="size-2.5 shrink-0 text-faint" aria-label="Cannot be edited" />}
                          {sorted && (
                            <Arrow
                              className="size-3 shrink-0 text-foreground"
                              strokeWidth={2.5}
                              aria-label={sorted === 'asc' ? 'Ordered from the lowest up' : 'Ordered from the highest down'}
                            />
                          )}
                        </div>
                        <div className="truncate font-mono text-[10px] leading-tight tracking-wide text-faint">
                          {column.dbType}
                        </div>
                        {dropping && (
                          // Where the column being dragged goes when it is let go.
                          <div
                            className={cn(
                              'pointer-events-none absolute top-0 z-20 h-full w-[3px] bg-tint',
                              headerDrag.after ? '-right-[2px]' : '-left-[1px]',
                            )}
                          />
                        )}
                        <div
                          className={cn(
                            'absolute -right-[3px] top-0 z-10 h-full w-[6px] cursor-col-resize hover:bg-tint/50',
                            header.column.getIsResizing() && 'bg-tint',
                          )}
                          onMouseDown={(event) => {
                            event.stopPropagation()
                            draggedEdge.current = true
                            header.getResizeHandler()(event)
                          }}
                          onTouchStart={header.getResizeHandler()}
                          // Letting go of the handle is not a click on the header.
                          onClick={(event) => event.stopPropagation()}
                          onDoubleClick={(event) => {
                            event.stopPropagation()
                            header.column.resetSize()
                          }}
                        />
                      </div>
                    )
                  })}
                </div>
              </ContextMenuTrigger>
              {headerMenu !== null && result.columns[headerMenu] && onArrange && (
                <HeaderMenu
                  columns={headerColumns(headerMenu)}
                  everyColumn={result.columns.length}
                  drawn={drawn}
                  onArrange={onArrange}
                  onManageColumns={
                    onManageColumns &&
                    (() => {
                      managingColumns.current = true
                      onManageColumns()
                    })
                  }
                  onCloseAutoFocus={(event) => {
                    event.preventDefault()
                    // The list of columns takes the keyboard when it opens. Otherwise it goes back to the grid.
                    if (managingColumns.current) managingColumns.current = false
                    else scroller.current?.focus({ preventScroll: true })
                  }}
                />
              )}
            </ContextMenu>

            {virtualizer.getVirtualItems().map((item) => {
              const index = rowAt(item.index)
              // The columns of this row that are selected.
              const from = block && item.index >= block.top && item.index <= block.bottom ? block.left : -1
              const to = from >= 0 ? block!.right : -1
              if (isNew(index)) {
                const row = added[index - rows.length]
                // The count can run a render ahead of the rows when one was just removed.
                if (!row) return null
                return (
                  <GridRow
                    key={`new:${row.id}`}
                    index={index}
                    top={item.start}
                    row={undefined}
                    columns={result.columns}
                    shown={drawn.shown}
                    pinned={drawn.pinned}
                    cellStyles={cellStyles}
                    selectedCol={selected?.row === index ? selected.col : -1}
                    from={from}
                    to={to}
                    multiple={multiple}
                    edits={row.cells}
                    deleted={false}
                    unset={unset}
                    first={first}
                  />
                )
              }
              // Likewise when a search has just narrowed the rows.
              if (index === undefined || index >= rows.length) return null
              const deleted = isDeleted(index)
              return (
                <GridRow
                  key={index}
                  index={index}
                  top={item.start}
                  row={rows[index]}
                  columns={result.columns}
                  shown={drawn.shown}
                  pinned={drawn.pinned}
                  cellStyles={cellStyles}
                  selectedCol={selected?.row === index ? selected.col : -1}
                  from={from}
                  to={to}
                  multiple={multiple}
                  // A row that will be deleted shows what is stored, struck through.
                  edits={deleted ? undefined : staged?.cells[index]}
                  deleted={deleted}
                  moved={moved}
                  first={first}
                />
              )
            })}

            {editor &&
              (() => {
                const pinned = drawn.positionOf(editor.col) < drawn.pinned
                const box = (
                  <CellEditor
                    key={`${editor.row}:${editor.col}`}
                    style={editorStyle(editor, pinned)}
                    initial={editor.initial}
                    typed={editor.typed}
                    holds={
                      shown(editor) === null ? 'NULL' : shown(editor) === undefined ? (unset[editor.col] ?? '') : undefined
                    }
                    nullable={acceptsNull(editor.col)}
                    alignRight={result.columns[editor.col].kind === 'number'}
                    onDone={finishEdit}
                  />
                )
                // Below the header, and at the left edge of the grid however far the rest are scrolled.
                return pinned ? <div className="sticky left-0 z-[6] h-0 w-0">{box}</div> : box
              })()}
          </div>
        </ContextMenuTrigger>

        {menuCell && menuColumn && (
          <ContextMenuContent
            // The menu holds the focus while it is open, so an edit can only start once it has
            // closed. Otherwise the keyboard goes back to the grid.
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const cell = editAfterMenu.current
              editAfterMenu.current = null
              if (!cell || !startEdit(cell)) scroller.current?.focus({ preventScroll: true })
            }}
          >
            {/* What acts on one cell is offered when one is selected. Copying works on any selection. */}
            {editing && !multiple && (
              <>
                <ContextMenuItem disabled={!canChange(menuCell)} onSelect={() => (editAfterMenu.current = menuCell)}>
                  <Pencil />
                  Edit
                  <Shortcut>Enter</Shortcut>
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={!canChange(menuCell) || !acceptsNull(menuCell.col) || shown(menuCell) === null}
                  onSelect={() => onStage(menuCell, null)}
                >
                  <Ban />
                  Set to NULL
                  {!menuNew && <Shortcut>Del</Shortcut>}
                </ContextMenuItem>
                {menuColumn.kind === 'text' && (
                  <ContextMenuItem
                    disabled={!canChange(menuCell) || shown(menuCell) === ''}
                    onSelect={() => onStage(menuCell, '')}
                  >
                    <Eraser />
                    Set to empty text
                  </ContextMenuItem>
                )}
                <ContextMenuItem
                  disabled={!isChanged(menuCell) || isDeleted(menuCell.row)}
                  onSelect={() => onRevert(menuCell)}
                >
                  <Undo2 />
                  {menuNew ? 'Do not set' : 'Undo this change'}
                  {menuNew && <Shortcut>Del</Shortcut>}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem
                  disabled={!editing.adding}
                  onSelect={() => {
                    revealNext.current = true
                    onAddRow()
                  }}
                >
                  <Plus />
                  Add row
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={!editing.adding}
                  onSelect={() => {
                    revealNext.current = true
                    onDuplicateRow(menuCell.row)
                  }}
                >
                  <CopyPlus />
                  Duplicate row
                </ContextMenuItem>
                {isDeleted(menuCell.row) ? (
                  <ContextMenuItem onSelect={() => onDeleteRow(menuCell.row, false)}>
                    <Undo2 />
                    Keep row
                    <Shortcut>{shortcut(MOD, 'Del')}</Shortcut>
                  </ContextMenuItem>
                ) : (
                  <ContextMenuItem
                    destructive
                    disabled={!hasKey(menuCell.row)}
                    onSelect={() => onDeleteRow(menuCell.row, true)}
                  >
                    <Trash2 />
                    {menuNew ? 'Remove new row' : 'Delete row'}
                    <Shortcut>{shortcut(MOD, 'Del')}</Shortcut>
                  </ContextMenuItem>
                )}
                <ContextMenuSeparator />
              </>
            )}
            {onRelated && !multiple && menuWays.length + menuBack.length > 0 && (
              <>
                {menuWays.map(({ way, label }) => (
                  <ContextMenuItem
                    key={`${way.key.table.database}.${way.key.table.table}.${way.key.name}`}
                    disabled={!relatedValuesAt(way, menuCell.row)}
                    onSelect={() => {
                      const values = relatedValuesAt(way, menuCell.row)
                      if (values) onRelated(way, values)
                    }}
                  >
                    <ArrowUpRight />
                    {label}
                    {way === keyAt(menuCell.col)?.way && <Shortcut>{MOD_CLICK}</Shortcut>}
                  </ContextMenuItem>
                ))}
                {menuBack.length > 0 && (
                  <ContextMenuSub>
                    <ContextMenuSubTrigger>
                      <ArrowDownLeft />
                      Rows that point here
                    </ContextMenuSubTrigger>
                    <ContextMenuSubContent>
                      {menuBack.map(({ way, label }) => (
                        <ContextMenuItem
                          key={`${way.key.table.database}.${way.key.table.table}.${way.key.name}`}
                          disabled={!relatedValuesAt(way, menuCell.row)}
                          onSelect={() => {
                            const values = relatedValuesAt(way, menuCell.row)
                            if (values) onRelated(way, values)
                          }}
                        >
                          {label}
                        </ContextMenuItem>
                      ))}
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                )}
                <ContextMenuSeparator />
              </>
            )}
            {onFilter && menuColumn.source && !multiple && (
              <>
                <ContextMenuItem
                  disabled={!canFilter}
                  onSelect={() => menuValue !== undefined && onFilter(menuCell.col, menuValue, false)}
                >
                  <Funnel />
                  Filter by this value
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={!canFilter}
                  onSelect={() => menuValue !== undefined && onFilter(menuCell.col, menuValue, true)}
                >
                  <FunnelX />
                  Exclude this value
                </ContextMenuItem>
                {menuValue !== null && menuColumn.nullable && (
                  <ContextMenuItem onSelect={() => onFilter(menuCell.col, null, false)}>
                    <CircleDashed />
                    Only rows with NULL here
                  </ContextMenuItem>
                )}
                <ContextMenuSeparator />
              </>
            )}
            <ContextMenuItem onSelect={copy}>
              <Copy />
              Copy
              <Shortcut>{shortcut(MOD, 'C')}</Shortcut>
            </ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <ClipboardList />
                Copy as
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {COPY_FORMATS.map(({ format, label }) => (
                  <Fragment key={format}>
                    {/* The driver writes SQL, so it comes after what is written here. */}
                    {format === 'insert' && <ContextMenuSeparator />}
                    <ContextMenuItem onSelect={() => onCopyAs(format, copiedCells())}>{label}</ContextMenuItem>
                  </Fragment>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
            {!multiple && (
              <ContextMenuItem onSelect={onOpen}>
                <PanelRight />
                Show in value panel
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>
      {total === 0 && emptyNote && (
        <p className="sticky left-0 max-w-[60ch] p-4 text-[12.5px] text-muted-foreground" role="status">
          {emptyNote}
        </p>
      )}
    </div>
  )
}
