import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, LoaderCircle, Lock, PanelRight, Pencil, Plus, TableProperties, Undo2, X } from 'lucide-react'
import type { SavedFile } from '@shared/api'
import type { CellValue, ErrorResult, OkResult, RowsResult } from '@shared/driver'
import { Button } from '@/components/ui/button'
import { ResizeHandle } from '@/components/ResizeHandle'
import { arrangementKey, useArrangements } from '@/column-arrangements'
import { arrangedLayout, columnKeys, fitArrangement, rearrange, type ColumnChange } from '@/lib/columns'
import { rowsAsText } from '@/lib/extract'
import { cellText, formatCount, formatDuration, plural } from '@/lib/format'
import { orderIsExact, orderRows } from '@/lib/order'
import { isPaged, lastPage } from '@/lib/pages'
import { relatedLabels, relatedRows, sourceDatabases, targetColumn, type RelatedRows } from '@/lib/related'
import { blockSize, rowLayout, selectedBlock } from '@/lib/selection'
import { MOD, cn, modalOpen, shortcut } from '@/lib/utils'
import {
  CONNECTION_LOST,
  READ_ONLY_NOTE,
  ROW_LIMITS,
  countChanges,
  useReadOnly,
  useStore,
  type ResultEntry,
  type StagedChanges,
  type Tab,
} from '@/store'
import { ColumnsMenu } from './ColumnsMenu'
import { FindBar } from './FindBar'
import { Pager } from './Pager'
import { PlanView } from './PlanView'
import { RecordView } from './RecordView'
import { COPY_FORMATS, ResultsGrid, type CopiedCells, type CopyFormat } from './ResultsGrid'
import { ExportButton } from './ExportButton'
import { SaveChangesDialog, type SavePlan } from './SaveChangesDialog'
import { SelectionFigures } from './SelectionFigures'
import { StatementButton } from './StatementButton'
import { TableViewBar } from './TableViewBar'
import { ValueInspector } from './ValueInspector'

function Statement({ sql }: { sql: string }) {
  return (
    <pre className="selectable mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-card p-3 font-mono text-[12px] leading-relaxed text-muted-foreground">
      {sql}
    </pre>
  )
}

function ErrorView({ sql, result }: { sql: string; result: ErrorResult }) {
  const stopped = result.code === 'ER_QUERY_INTERRUPTED'
  // The connection failed, not the statement. What matters then is what was lost and how to carry on.
  const lost = Boolean(result.connectionLost) && !stopped
  return (
    <div className="h-full overflow-auto p-4">
      <div className={cn('flex items-start gap-2', stopped ? 'text-muted-foreground' : 'text-destructive')}>
        <CircleAlert className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0">
          <p className="selectable text-[13px] font-medium">
            {stopped ? 'Stopped before it finished.' : lost ? CONNECTION_LOST : result.message}
          </p>
          {lost && (
            <p className="mt-1 max-w-[70ch] text-[12.5px] text-foreground">
              {result.code === 'CLOSED'
                ? 'The statement was not run. Run it again to reconnect.'
                : 'Run the statement again to reconnect. Whether it ran before the connection failed is not known.'}
            </p>
          )}
          {lost && <p className="selectable mt-1 text-[12px] opacity-80">{result.message}</p>}
          {result.code && !stopped && (
            <p className="selectable mt-0.5 font-mono text-[11px] opacity-80">{result.code}</p>
          )}
        </div>
      </div>
      <Statement sql={sql} />
    </div>
  )
}

function OkView({ sql, result }: { sql: string; result: OkResult }) {
  return (
    <div className="h-full overflow-auto p-4">
      <div className="flex items-start gap-2">
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-tint" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium">
            {plural(result.affectedRows, 'row')} affected
            <span className="ml-2 font-normal text-muted-foreground">{formatDuration(result.durationMs)}</span>
          </p>
          {result.info && <p className="selectable mt-0.5 text-[12px] text-muted-foreground">{result.info}</p>}
          {result.insertId && (
            <p className="selectable mt-0.5 text-[12px] text-muted-foreground">New row id: {result.insertId}</p>
          )}
        </div>
      </div>
      <Statement sql={sql} />
    </div>
  )
}

function summary(entry: ResultEntry): string {
  const { result } = entry
  if (result.kind === 'error') return result.code === 'ER_QUERY_INTERRUPTED' ? 'Stopped' : 'Failed'
  if (result.kind === 'ok') return `${plural(result.affectedRows, 'row')} affected`
  if (result.kind === 'plan') return result.plan.measured ? 'Measured plan' : 'Plan'
  const count = plural(result.rows.length, 'row')
  return result.truncated ? `First ${count}` : count
}

/** Says whether the rows on screen can be changed, and if not, why. */
function EditingNote({
  result,
  saved,
  outside,
  uncommitted,
  rolledBack,
  readOnly,
}: {
  result: RowsResult
  saved?: number
  outside?: number
  /** True when the save went into the tab's open transaction, which is not committed yet. */
  uncommitted?: boolean
  /** True when a save shown here went into a transaction that was then rolled back. */
  rolledBack?: boolean
  /** True when the connection is read-only, which goes for every result on it. */
  readOnly?: boolean
}) {
  if (rolledBack) {
    return (
      <span
        className="flex min-w-0 items-center gap-1 text-muted-foreground"
        role="status"
        title={
          'What was saved here went into a transaction that ended without being committed, so the database ' +
          'no longer holds it. The rows still show it until the statement runs again.'
        }
      >
        <Undo2 className="size-3.5 shrink-0" />
        <span className="truncate">Rolled back. Run again to see the rows as they are</span>
      </span>
    )
  }
  if (saved) {
    return (
      <span className="flex min-w-0 items-center gap-1 text-muted-foreground" role="status">
        <CircleCheck className="size-3.5 shrink-0 text-tint" />
        <span
          className="shrink-0"
          title={
            uncommitted
              ? 'The changes went into the transaction this tab has open. Commit keeps them and Rollback takes them back.'
              : undefined
          }
        >
          Saved {plural(saved, 'change')}
          {uncommitted ? ', not committed' : ''}
          {outside ? '.' : ''}
        </span>
        {outside ? (
          // The grid shows what the statement returns, and a row it does not return would otherwise just vanish.
          <span
            className="truncate font-medium text-foreground"
            title={
              `${outside === 1 ? 'The new row was stored, but it is' : 'These new rows were stored, but they are'} ` +
              'not among the rows this statement returns: its conditions, its order or the row limit leave ' +
              `${outside === 1 ? 'it' : 'them'} out.`
            }
          >
            {plural(outside, 'new row')} {outside === 1 ? 'is' : 'are'} not shown here
          </span>
        ) : null}
      </span>
    )
  }
  if (result.editing && !readOnly) {
    const { database, table } = result.editing.table
    return (
      <span
        className="flex shrink-0 items-center gap-1 text-muted-foreground"
        title={`These are rows of ${database}.${table}. Double-click a cell to change it, or right-click for more. Nothing reaches the database until you save.`}
      >
        <Pencil className="size-3" />
        Editable
      </span>
    )
  }
  return (
    <span className="flex shrink-0 items-center gap-1 text-faint" title={readOnly ? READ_ONLY_NOTE : result.readOnly}>
      <Lock className="size-3" />
      Read-only
    </span>
  )
}

export function ResultsPanel({ tab }: { tab: Tab }) {
  const inspectorOpen = useStore((state) => state.inspectorOpen)
  const readOnly = useReadOnly(tab.connectionId)
  const connectionName = useStore(
    (state) => state.connections.find((connection) => connection.id === tab.connectionId)?.name ?? 'this connection',
  )
  const {
    selectCell,
    setActiveResult,
    setInspectorOpen,
    setRowLimit,
    stageCell,
    revertCell,
    setRowDeleted,
    addRow,
    duplicateRow,
    discardChanges,
    planSave,
    save,
    cancel,
    changeView,
    setFind,
    setOrder,
    turnPage,
    countRows,
    rowsAsSql,
    loadSchema,
    openRelated,
  } = useStore.getState()
  const [inspectorWidth, setInspectorWidth] = useState(380)
  /** The cell the grid asked the value panel to edit, as "row:column", and which request that was. */
  const [panelEdit, setPanelEdit] = useState<{ cell: string; request: number } | null>(null)
  /** The statements under review, with the result and the staged changes they were planned for. */
  const [plan, setPlan] = useState<(SavePlan & { tabId: string; entryId: number; staged: StagedChanges }) | null>(null)
  /** Set by a button out here that moves the selection in the grid, for the grid to pick up. */
  const gridWanted = useRef(false)
  /** The panel beside the grid shows the selected row as a list of fields, instead of one value. */
  const [recordView, setRecordView] = useState(false)
  /** Set when the record view was asked for, for it to take the keyboard. */
  const recordWanted = useRef(false)
  /** Counts the times the record view was asked for, so that one already open takes the keyboard too. */
  const [recordRequest, setRecordRequest] = useState(0)
  /**
   * What the last Copy as or Export did, in the result it was done in: what it copied, or why it could not.
   * An export names the file it wrote after the text.
   */
  const [copied, setCopied] = useState<{
    tabId: string
    entryId: number
    text: string
    failed: boolean
    file?: SavedFile
  } | null>(null)
  /** The list of columns is open. */
  const [columnsOpen, setColumnsOpen] = useState(false)
  /** Counts the times something out here asked the grid to bring the selected cell into view. */
  const [revealRequest, setRevealRequest] = useState(0)

  const entry = tab.results[tab.activeResult] as ResultEntry | undefined
  const rowsResult = entry?.result.kind === 'rows' ? entry.result : null
  const staged = entry?.staged
  // New rows are shown after the rows of the result.
  const added = staged?.added ?? []
  const stored = rowsResult?.rows.length ?? 0
  const offset = rowsResult?.offset ?? 0
  // The columns the grid shows, in what order, and which are pinned. A table keeps how its columns were
  // arranged; a query keeps it in its tab for as long as it returns the same columns.
  const resultColumns = rowsResult?.columns
  const keys = useMemo(() => columnKeys(resultColumns ?? []), [resultColumns])
  const arrangeKey = rowsResult && entry ? arrangementKey(tab, entry.id, keys) : null
  const arrangement = useArrangements((state) => (arrangeKey ? state.byKey[arrangeKey] : undefined))
  const arranged = useMemo(() => fitArrangement(keys, arrangement), [keys, arrangement])
  const drawn = useMemo(() => arrangedLayout(keys, arrangement), [keys, arrangement])
  // One page of several. The pager says which, and moves between them.
  const paged = rowsResult !== null && Boolean(rowsResult.pageable) && isPaged({ offset, truncated: rowsResult.truncated })

  // A tab that shows one table is filtered and ordered by the database. Any other result can only be
  // searched and ordered where it is, in the rows that were loaded. The two are kept apart so neither
  // is taken for the other.
  const table = tab.table
  const find = table ? '' : (entry?.find ?? '')
  // Typing stays quick on a large result: the rows catch up a moment later.
  const lookedFor = useDeferredValue(find).trim().toLowerCase()
  const order = table || !rowsResult?.columns[entry?.order?.column ?? -1] ? null : (entry?.order ?? null)
  const orderColumn = order?.column
  const orderDirection = order?.direction
  /** The loaded rows by number, in the order a click on a header put them in. */
  const ordered = useMemo(
    () =>
      rowsResult && orderColumn !== undefined && orderDirection !== undefined
        ? orderRows(rowsResult.rows, rowsResult.columns[orderColumn], orderColumn, orderDirection)
        : undefined,
    [rowsResult, orderColumn, orderDirection],
  )
  const visible = useMemo(() => {
    if (!rowsResult || !lookedFor) return ordered
    // Only the columns on show are searched, so that a row is not found for a value no one can see.
    const contains = (row: CellValue[]) =>
      drawn.shown.some((col) => cellText(row[col]).toLowerCase().includes(lookedFor))
    const { rows } = rowsResult
    // Searched in the order they stand in, so what is found stays in that order.
    return (ordered ?? rows.map((_, index) => index)).filter((index) => contains(rows[index]))
  }, [rowsResult, lookedFor, ordered, drawn])

  // An order moves rows and hides none.
  const inView = (row: number) => row >= stored || !lookedFor || !visible || visible.includes(row)
  const selected =
    rowsResult &&
    tab.selected &&
    tab.selected.row < stored + added.length &&
    inView(tab.selected.row) &&
    drawn.positionOf(tab.selected.col) >= 0
      ? tab.selected
      : null
  const selectedNew = selected && selected.row >= stored ? added[selected.row - stored] : undefined
  // The grid draws the rows the same way, from the same search and order.
  const layout = useMemo(() => rowLayout(stored, added.length, visible), [stored, added.length, visible])
  const block = rowsResult ? selectedBlock(selected, layout, drawn) : null
  /** More than one cell is selected, so the bar says what they come to. */
  const figuresFor = block && blockSize(block) > 1 ? block : null

  // The header shows an arrow only while the order in force is the one a click on it made.
  const sorted = table && tab.sorted?.orderBy === tab.view.orderBy ? tab.sorted : null
  const sortedColumn = sorted && rowsResult ? rowsResult.columns.findIndex((c) => c.source?.column === sorted.column) : -1
  // In a table tab that is the order the database was asked for. Anywhere else it is the one made here.
  const sort = table ? (sorted && sortedColumn >= 0 ? { column: sortedColumn, direction: sorted.direction } : null) : order
  /** The columns a filter or an order can be asked for by a click, when the rows are a table's and nothing is running. */
  const viewColumns = table && rowsResult && !tab.running ? rowsResult.columns : null
  const changes = countChanges(staged)
  // Nothing is offered to change through a read-only connection, whatever the result would allow.
  const editing = tab.running || readOnly ? undefined : rowsResult?.editing
  /** The rows are drawn in the grid, rather than a note that there are none. */
  const gridShown = rowsResult !== null && (stored > 0 || added.length > 0)

  /**
   * Adds a row, with the keyboard on the first column shown that the database
   * does not fill in by itself. The store goes by the result's order, and does
   * not know which columns are hidden or moved.
   */
  const addShownRow = () => {
    addRow(tab.id)
    const adding = editing?.adding
    const added = useStore.getState().tabs.find((each) => each.id === tab.id)?.selected
    if (!editing || !adding || !added) return
    const first =
      drawn.shown.find((col) => editing.editable.includes(col) && !adding.auto.includes(col)) ??
      drawn.shown.find((col) => editing.editable.includes(col)) ??
      drawn.colAt(0)
    if (first !== undefined && first !== added.col) selectCell(tab.id, { row: added.row, col: first })
  }

  const addRowHere = () => {
    gridWanted.current = true
    addShownRow()
  }

  /** Hides, pins or moves columns. The keyboard does not stay on a column that was hidden: it goes to the one drawn in its place. */
  const arrangeColumns = (change: ColumnChange) => {
    if (!arrangeKey) return
    const next = rearrange(keys, arrangement, change)
    useArrangements.getState().arrange(arrangeKey, next)
    if (!selected) return
    const after = arrangedLayout(keys, next)
    if (after.positionOf(selected.col) >= 0) return
    const at = Math.min(Math.max(drawn.positionOf(selected.col), 0), after.count - 1)
    selectCell(tab.id, { row: selected.row, col: after.colAt(at) })
  }

  /** Shows the selected row as a list of fields beside the grid, and gives it the keyboard. */
  const openRecordView = () => {
    // With no cell selected there is no row to show, and so nothing to take the keyboard.
    recordWanted.current = selected !== null
    setRecordView(true)
    setInspectorOpen(true)
    setRecordRequest((count) => count + 1)
  }
  const recordOpen = inspectorOpen && recordView
  const valueOpen = inspectorOpen && !recordView

  /** Goes to a column in the grid, in the row the keyboard is in, showing the column first if it is hidden. */
  const jumpToColumn = (col: number) => {
    if (drawn.positionOf(col) < 0) arrangeColumns({ kind: 'show', columns: [col], shown: true })
    setColumnsOpen(false)
    if (layout.count === 0) return
    gridWanted.current = true
    selectCell(tab.id, { row: selected?.row ?? layout.rowAt(0), col })
    setRevealRequest((count) => count + 1)
  }

  // This panel stays as tabs come and go, and a plan must not outlast what it was made for.
  // Shown over another result, its statements would be offered, and run, as that one's changes.
  // Shown after the grid was changed, they would leave the newer change out, and saving would
  // clear it as if it had been written.
  const planned = plan !== null && plan.tabId === tab.id && plan.entryId === entry?.id
  const reviewing = planned && plan.staged === staged ? plan : null

  const review = async () => {
    if (!entry || !staged) return
    const made = { tabId: tab.id, entryId: entry.id, staged }
    try {
      setPlan({ tabId: tab.id, ...(await planSave(tab.id)) })
    } catch (error) {
      setPlan({ ...made, problem: error instanceof Error ? error.message : String(error) })
    }
  }

  useEffect(() => {
    if (plan === null || reviewing !== null) return
    setPlan(null)
    // The grid was changed while the statements were being worked out, which takes a moment on
    // a slow connection. They are worked out again, for what is staged now.
    if (planned && changes > 0 && !tab.running) void review()
    // `review` reads what this render has, which is what the effect is for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, reviewing])

  // Save is where people expect it, whenever there is something to save.
  const canSave = changes > 0 && !tab.running && reviewing === null && !readOnly
  useEffect(() => {
    if (!canSave) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (modalOpen()) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void review()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // `review` only reads the tab and the result it is for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSave, tab.id, entry?.id])

  // Said for a moment. Why a copy failed stays until it is read and put away, or something else is done.
  useEffect(() => {
    if (!copied || copied.failed) return
    // Long enough to click the name of a file that was exported, to see it in its folder.
    const timer = setTimeout(() => setCopied(null), copied.file ? 10_000 : 3500)
    return () => clearTimeout(timer)
  }, [copied])
  const copyNote = copied && copied.tabId === tab.id && copied.entryId === entry?.id ? copied : null

  // The rows of a result lead to other rows along the foreign keys of the databases that have been read.
  const schemas = useStore((state) => state.live[tab.connectionId]?.schemas)
  const related = useMemo(() => {
    if (!rowsResult) return undefined
    const keys = Object.values(schemas ?? {}).flatMap((schema) => schema.foreignKeys)
    const tables = Object.entries(schemas ?? {}).flatMap(([database, schema]) =>
      schema.tables.map((table) => ({ database, table: table.name })),
    )
    const ways = relatedRows(rowsResult.columns, keys, tables)
    const labels = relatedLabels(ways)
    return ways.map((way, index) => ({ way, label: labels[index] }))
  }, [rowsResult, schemas])
  // A database whose columns a result shows is read for its keys, if the tree has not read it yet.
  useEffect(() => {
    if (!rowsResult) return
    for (const database of sourceDatabases(rowsResult.columns)) {
      if (!useStore.getState().live[tab.connectionId]?.schemas[database]) void loadSchema(tab.connectionId, database)
    }
  }, [rowsResult, tab.connectionId, loadSchema])

  /** Opens a tab on the rows a row leads to along a foreign key. */
  const openRelatedRows = async (way: RelatedRows, values: CellValue[]) => {
    if (!entry || !rowsResult) return
    const made = { tabId: tab.id, entryId: entry.id }
    try {
      const match = values.map((value, index) => ({ column: targetColumn(way, rowsResult.columns, index), value }))
      await openRelated(tab.connectionId, way.target, match)
    } catch (error) {
      setCopied({
        ...made,
        text: `Could not open the rows of ${way.target.table}. ${error instanceof Error ? error.message : String(error)}`,
        failed: true,
      })
    }
  }

  const copyAs = async (format: CopyFormat, cells: CopiedCells) => {
    if (!entry) return
    const made = { tabId: tab.id, entryId: entry.id }
    const noun = COPY_FORMATS.find((each) => each.format === format)?.noun ?? format
    try {
      let text: string
      if (format === 'insert' || format === 'where') {
        if (cells.unset) {
          throw new Error(
            'A new row here has cells that were not given a value, which the table decides. Give them one, or leave them out of the selection.',
          )
        }
        // A WHERE clause for a query that joins tables names its columns by table, whichever are copied.
        const tables = [...new Set(rowsResult?.columns.flatMap((column) => (column.table ? [column.table] : [])))]
        text = await rowsAsSql(tab.id, { kind: format, columns: cells.columns, rows: cells.rows, tables })
      } else {
        text = rowsAsText(format, cells.columns, cells.rows)
      }
      await navigator.clipboard.writeText(text)
      setCopied({ ...made, text: `Copied ${plural(cells.rows.length, 'row')} as ${noun}`, failed: false })
    } catch (error) {
      setCopied({
        ...made,
        text: `Could not copy as ${noun}. ${error instanceof Error ? error.message : String(error)}`,
        failed: true,
      })
    }
  }

  /** Copies a figure from the bar, and says which was copied. */
  const copyFigure = async (name: string, text: string) => {
    if (!entry) return
    const made = { tabId: tab.id, entryId: entry.id }
    try {
      await navigator.clipboard.writeText(text)
      setCopied({ ...made, text: `Copied the ${name}`, failed: false })
    } catch (error) {
      setCopied({
        ...made,
        text: `Could not copy the ${name}. ${error instanceof Error ? error.message : String(error)}`,
        failed: true,
      })
    }
  }

  const selectedKey = selected ? `${selected.row}:${selected.col}` : null
  const editInPanel = panelEdit !== null && panelEdit.cell === selectedKey
  // A save that emptied the result, or added a row it does not return, still has to say it happened, and
  // that it was rolled back: the rows on screen are not what the table holds then, even when there are none.
  const showNote =
    rowsResult !== null &&
    (stored > 0 || Boolean(entry?.saved) || Boolean(entry?.rolledBack)) &&
    !tab.running &&
    // Unsaved changes say enough, except that the rows under them were rolled back.
    (changes === 0 || Boolean(entry?.rolledBack))
  const selectedChange = selected ? staged?.cells[selected.row]?.[selected.col] : undefined
  const selectedDeleted = selected ? Boolean(staged?.deleted[selected.row]) : false
  const selectedChanged = selectedChange !== undefined && !selectedDeleted

  return (
    <section className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-8 shrink-0 items-center gap-2 overflow-x-auto border-b border-border bg-card pl-2 pr-1.5 text-[12px] [scrollbar-width:none]">
        {tab.results.length > 1 && (
          <div className="flex items-center gap-0.5" role="tablist" aria-label="Results">
            {tab.results.map((item, index) => (
              <button
                key={index}
                role="tab"
                aria-selected={index === tab.activeResult}
                title={item.sql}
                onClick={() => setActiveResult(tab.id, index)}
                className={cn(
                  'h-5 min-w-5 rounded-sm px-1.5 font-mono text-[11px]',
                  index === tab.activeResult
                    ? 'bg-tint-soft text-foreground'
                    : 'text-muted-foreground hover:bg-muted',
                  item.result.kind === 'error' && 'text-destructive',
                )}
              >
                {item.explained ? 'Plan' : index + 1}
                {countChanges(item.staged) > 0 && <span aria-label="Has unsaved changes">*</span>}
              </button>
            ))}
            <div className="mx-1 h-3.5 w-px bg-border" />
          </div>
        )}

        {paged && rowsResult && entry ? (
          // Kept in place while a page loads, so the buttons do not move under the pointer.
          // Never narrower than they are, so what comes after them cannot slide under them.
          <span className="flex shrink-0 items-center gap-1.5">
            <Pager
              offset={offset}
              shown={stored}
              truncated={rowsResult.truncated}
              limit={tab.rowLimit}
              total={entry.total}
              counting={tab.counting}
              countProblem={entry.countProblem}
              busy={tab.running}
              onPage={(target) => void turnPage(tab.id, entry.id, target)}
              onCount={async (then) => {
                // The count and the page that follows it are for this result, whichever is on screen by then.
                const { id: entryId } = entry
                const total = await countRows(tab.id, entryId)
                if (then !== 'last' || total === undefined) return
                const limit = useStore.getState().tabs.find((each) => each.id === tab.id)?.rowLimit ?? tab.rowLimit
                const last = lastPage(offset, limit, total)
                if (last !== offset) void turnPage(tab.id, entryId, last)
              }}
            />
            {tab.running && !tab.counting ? (
              <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-label="Running" />
            ) : (
              <span className="shrink-0 text-faint">{formatDuration(rowsResult.durationMs)}</span>
            )}
          </span>
        ) : tab.running ? (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" />
            Running…
          </span>
        ) : entry ? (
          // Only the note that more rows exist can be cut short. Without it, nothing here gives way.
          <span className={cn('flex items-center gap-2', rowsResult?.truncated ? 'min-w-0' : 'shrink-0')}>
            <span className={cn('shrink-0 font-medium', entry.result.kind === 'error' && 'text-destructive')}>
              {summary(entry)}
            </span>
            {rowsResult?.truncated && (
              <span className="truncate text-muted-foreground">
                More rows exist. Raise the limit and run again to load them.
              </span>
            )}
            {entry.result.kind !== 'error' && (
              <span className="shrink-0 text-faint">{formatDuration(entry.result.durationMs)}</span>
            )}
          </span>
        ) : (
          <span className="text-faint">Results</span>
        )}

        <div className="flex-1" />

        {copyNote && !copyNote.failed && (
          <span className="flex min-w-0 items-center gap-1 text-muted-foreground" role="status">
            <CircleCheck className="size-3.5 shrink-0 text-tint" />
            <span className="truncate">{copyNote.text}</span>
            {copyNote.file && (
              <button
                type="button"
                className="min-w-0 truncate font-medium text-foreground underline-offset-2 hover:underline"
                title={`Show ${copyNote.file.path} in its folder`}
                onClick={() => void window.api.files.show(copyNote.file!.path)}
              >
                {copyNote.file.name}
              </button>
            )}
          </span>
        )}
        {figuresFor && rowsResult && (
          // After the note, so that the figures stay put under the pointer when it appears.
          <SelectionFigures
            result={rowsResult}
            staged={staged}
            layout={layout}
            drawn={drawn}
            block={figuresFor}
            added={added.length}
            onCopy={(name, text) => void copyFigure(name, text)}
          />
        )}
        {showNote && (
          <EditingNote
            result={rowsResult}
            saved={entry?.saved}
            outside={entry?.outside}
            uncommitted={entry?.uncommitted}
            rolledBack={entry?.rolledBack}
            readOnly={readOnly}
          />
        )}
        {changes > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="font-medium">{plural(changes, 'unsaved change')}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={tab.running}
              title="Put the grid back to what the database holds"
              onClick={() => discardChanges(tab.id)}
            >
              Discard
            </Button>
            {/* Changes made before the connection was made read-only can still be discarded, but not saved. */}
            <span className="shrink-0" title={readOnly ? READ_ONLY_NOTE : undefined}>
              <Button
                size="sm"
                variant="tint"
                disabled={tab.running || readOnly}
                title={readOnly ? undefined : `See the statements, then save (${shortcut(MOD, 'S')})`}
                onClick={() => void review()}
              >
                Save…
              </Button>
            </span>
          </div>
        )}
        {editing && (
          // Last in its group, so that it stays put when the unsaved count appears beside it: a second
          // click must not land on Discard. On a wrapper, because a disabled button shows no tooltip.
          <span
            className="shrink-0"
            title={
              editing.adding
                ? `Add a row to ${editing.table.database}.${editing.table.table}. Nothing reaches the database until you save.`
                : editing.cannotAdd
            }
          >
            <Button size="sm" variant="ghost" aria-label="Add row" disabled={!editing.adding} onClick={addRowHere}>
              <Plus />
              <span className="@max-2xl:hidden">Add row</span>
            </Button>
          </span>
        )}
        {(showNote || changes > 0 || editing) && <div className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />}

        {rowsResult && entry && (
          <ExportButton
            result={rowsResult}
            table={table}
            situation={{ total: entry.total, unsaved: changes, searched: lookedFor !== '', ordered: order !== null }}
            disabled={tab.running}
            writeSql={(result) => rowsAsSql(tab.id, { kind: 'insert', columns: result.columns, rows: result.rows })}
            onSaved={(file, text) => setCopied({ tabId: tab.id, entryId: entry.id, text, failed: false, file })}
            onFailed={(text) => setCopied({ tabId: tab.id, entryId: entry.id, text, failed: true })}
          />
        )}

        <label
          className="flex shrink-0 items-center gap-1.5 text-muted-foreground"
          title="How many rows a statement shows at a time, and a page holds. Applies from the next run or page."
        >
          <span className="@max-2xl:sr-only">Limit</span>
          <select
            value={tab.rowLimit}
            onChange={(event) => setRowLimit(tab.id, Number(event.target.value))}
            className="h-6 rounded-sm border border-border bg-background px-1 text-[12px] text-foreground"
          >
            {ROW_LIMITS.map((limit) => (
              <option key={limit} value={limit}>
                {formatCount(limit)} rows
              </option>
            ))}
          </select>
        </label>
        {gridShown && rowsResult && (
          <ColumnsMenu
            columns={rowsResult.columns}
            keys={keys}
            arranged={arranged}
            drawn={drawn}
            open={columnsOpen}
            onOpenChange={setColumnsOpen}
            onArrange={arrangeColumns}
            onJump={jumpToColumn}
          />
        )}
        {gridShown && (
          <Button
            variant="ghost"
            size="icon-sm"
            title={
              recordOpen
                ? 'Hide record view'
                : `Show the selected row as a list of fields (${shortcut(MOD, 'Shift', 'Enter')} in the grid)`
            }
            aria-label="Record view"
            aria-pressed={recordOpen}
            className={cn(recordOpen && 'bg-muted text-foreground')}
            onClick={() => (recordOpen ? setInspectorOpen(false) : openRecordView())}
          >
            <TableProperties />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          title={valueOpen ? 'Hide value panel' : 'Show value panel'}
          aria-pressed={valueOpen}
          className={cn(valueOpen && 'bg-muted text-foreground')}
          onClick={() => {
            setRecordView(false)
            setInspectorOpen(!valueOpen)
          }}
        >
          <PanelRight />
        </Button>
      </div>

      {copyNote?.failed && (
        <div className="flex shrink-0 items-start gap-1.5 border-b border-border bg-card px-2 py-1.5 text-[12px] text-destructive" role="alert">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span className="selectable min-w-0 flex-1">{copyNote.text}</span>
          <button
            type="button"
            title="Put this away"
            aria-label="Put this away"
            className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => setCopied(null)}
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {table ? (
        // Its own boxes for each tab, so what was typed in one is not shown in another.
        <TableViewBar key={tab.id} tab={{ ...tab, table }}>
          {entry && <StatementButton sql={entry.sql} />}
        </TableViewBar>
      ) : (
        rowsResult &&
        entry &&
        stored > 0 && (
          <FindBar
            find={find}
            matches={visible?.length ?? stored}
            loaded={stored}
            truncated={rowsResult.truncated}
            offset={offset}
            onFind={(text) => setFind(tab.id, text)}
            order={
              order && {
                name: rowsResult.columns[order.column].name,
                direction: order.direction,
                exact: orderIsExact(rowsResult.columns[order.column]),
              }
            }
            onClearOrder={() => setOrder(tab.id, null)}
          >
            <StatementButton
              sql={entry.sql}
              note={
                find && order
                  ? 'The search and the order are not part of it. They only change the rows shown here.'
                  : find
                    ? 'The search is not part of it. It only narrows the rows shown here.'
                    : order
                      ? 'The order is not part of it. It only moves the rows shown here.'
                      : undefined
              }
            />
          </FindBar>
        )
      )}

      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1">
          {!entry ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-faint">
              {tab.running ? null : (
                <p>
                  Results appear here.
                  <br />
                  {MOD}+Enter runs the statement under the cursor.
                </p>
              )}
            </div>
          ) : entry.result.kind === 'plan' ? (
            // Its own view for each plan: what was folded and selected in one is not carried to the next.
            <PlanView key={entry.id} plan={entry.result.plan} sql={entry.sql} />
          ) : entry.result.kind === 'error' ? (
            <ErrorView sql={entry.sql} result={entry.result} />
          ) : entry.result.kind === 'ok' ? (
            <OkView sql={entry.sql} result={entry.result} />
          ) : entry.result.rows.length === 0 && added.length === 0 && offset > 0 ? (
            <div className="h-full overflow-auto p-4">
              <p className="text-[13px] font-medium">No rows past the first {formatCount(offset)}.</p>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                The statement returns fewer rows than it did, or fewer than the count said.
              </p>
              <Button className="mt-3" disabled={tab.running} onClick={() => void turnPage(tab.id, entry.id, 0)}>
                Back to the first page
              </Button>
              <Statement sql={entry.sql} />
            </div>
          ) : entry.result.rows.length === 0 && added.length === 0 ? (
            <div className="h-full overflow-auto p-4">
              <p className="text-[13px] font-medium">No rows matched.</p>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                The statement ran and returned {plural(entry.result.columns.length, 'column')} with nothing in them.
              </p>
              {editing?.adding && (
                // With no rows there is no grid, and so nowhere else to start the first one.
                <Button className="mt-3" onClick={addRowHere}>
                  <Plus />
                  Add a row to {editing.table.table}
                </Button>
              )}
              <Statement sql={entry.sql} />
            </div>
          ) : (
            <ResultsGrid
              // A new result is a new grid: column widths and scroll position start over.
              // Rows reloaded after a save keep their entry, and so their place.
              key={`${tab.id}:${entry.id}`}
              result={entry.result}
              selected={selected}
              staged={staged}
              editable={Boolean(editing)}
              claimFocus={() => {
                const wanted = gridWanted.current
                gridWanted.current = false
                return wanted
              }}
              onSelect={(selection) => {
                setPanelEdit(null)
                // Why a copy failed was about the cells that were selected then.
                setCopied((last) => (last?.failed ? null : last))
                selectCell(tab.id, selection)
              }}
              onOpen={() => {
                setRecordView(false)
                setInspectorOpen(true)
              }}
              onEditInPanel={(cell) => {
                setPanelEdit((last) => ({ cell: `${cell.row}:${cell.col}`, request: (last?.request ?? 0) + 1 }))
                setInspectorOpen(true)
              }}
              onStage={(cell, value) => stageCell(tab.id, cell, value)}
              onRevert={(cell) => revertCell(tab.id, cell)}
              onDeleteRow={(row, deleted) => setRowDeleted(tab.id, row, deleted)}
              onAddRow={addShownRow}
              onDuplicateRow={(row) => duplicateRow(tab.id, row)}
              visible={visible}
              emptyNote={
                lookedFor && visible?.length === 0
                  ? `None of the ${plural(stored, 'loaded row')} contains “${find.trim()}”` +
                    (drawn.count < entry.result.columns.length ? ' in the columns shown.' : '.')
                  : undefined
              }
              startOver={`${entry.views ?? 0}:${lookedFor}:${order ? `${order.column}${order.direction}` : ''}`}
              sort={sort}
              sortsLoaded={!table}
              onSort={
                table && !viewColumns
                  ? undefined
                  : (column) => {
                      const now = sort?.column === column ? sort.direction : null
                      // Lowest first, then highest first, then back to the order the rows came in.
                      const direction = now === null ? 'asc' : now === 'asc' ? 'desc' : null
                      if (viewColumns) void changeView(tab.id, { kind: 'sort', column: viewColumns[column], direction })
                      else setOrder(tab.id, direction && { column, direction })
                    }
              }
              onFilter={
                viewColumns
                  ? (column, value, exclude) =>
                      void changeView(tab.id, { kind: 'filter', column: viewColumns[column], value, exclude })
                  : undefined
              }
              onCopyAs={(format, cells) => void copyAs(format, cells)}
              related={related}
              onRelated={(way, values) => void openRelatedRows(way, values)}
              columnLayout={drawn}
              onArrange={arrangeColumns}
              onManageColumns={() => setColumnsOpen(true)}
              revealRequest={revealRequest}
              onRecordView={openRecordView}
            />
          )}
        </div>

        {inspectorOpen && rowsResult && (
          <>
            <ResizeHandle axis="x" reverse min={240} max={900} onChange={setInspectorWidth} />
            {/* In a narrow window, such as a tile beside another, some of the grid stays in view. */}
            <div className="shrink-0" style={{ width: `min(${inspectorWidth}px, max(70%, 100% - 240px))` }}>
              {recordView ? (
                selected ? (
                  <RecordView
                    // Starts over for another result: an edit open here was for a row of the last one.
                    key={entry?.id}
                    result={rowsResult}
                    staged={staged}
                    cell={selected}
                    layout={layout}
                    drawn={drawn}
                    editable={Boolean(editing)}
                    editRequest={editInPanel ? panelEdit.request : null}
                    claimFocus={() => {
                      const wanted = recordWanted.current
                      recordWanted.current = false
                      return wanted
                    }}
                    focusRequest={recordRequest}
                    onSelect={(cell) => {
                      // An edit the grid handed over has been started, and must not start again.
                      setPanelEdit(null)
                      setCopied((last) => (last?.failed ? null : last))
                      selectCell(tab.id, cell)
                      // The grid follows, and keeps the row in view, without taking the keyboard.
                      setRevealRequest((count) => count + 1)
                    }}
                    onStage={(cell, value) => stageCell(tab.id, cell, value)}
                    onRevert={(cell) => revertCell(tab.id, cell)}
                    onShowValue={() => setRecordView(false)}
                    onLeave={(close) => {
                      if (close) setInspectorOpen(false)
                      gridWanted.current = true
                      setRevealRequest((count) => count + 1)
                    }}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center border-l border-border p-6 text-center text-[12.5px] text-faint">
                    Select a cell to see its row, field by field.
                  </div>
                )
              ) : selected ? (
                <ValueInspector
                  // Remounts for another cell, and each time the grid asks to edit this one.
                  key={`${entry?.id}:${selectedKey}:${editInPanel ? panelEdit.request : 0}`}
                  column={rowsResult.columns[selected.col]}
                  value={
                    selectedNew
                      ? selectedNew.cells[selected.col]
                      : selectedChanged
                        ? selectedChange
                        : rowsResult.rows[selected.row][selected.col]
                  }
                  // A value typed into a new row is as unsaved as an edit to an existing one.
                  changed={selectedNew ? selectedNew.cells[selected.col] !== undefined : selectedChanged}
                  inNewRow={selectedNew !== undefined}
                  required={selectedNew !== undefined && Boolean(editing?.adding?.required.includes(selected.col))}
                  editable={
                    Boolean(editing?.editable.includes(selected.col)) &&
                    !selectedDeleted &&
                    // A new row has no key yet, and needs none to be typed into.
                    (selectedNew !== undefined || editing!.key.every((col) => rowsResult.rows[selected.row][col] !== null))
                  }
                  nullable={Boolean(editing?.nullable.includes(selected.col))}
                  startEditing={editInPanel}
                  onStage={(value) => stageCell(tab.id, selected, value)}
                  onEditEnd={() => setPanelEdit(null)}
                  onRevert={() => revertCell(tab.id, selected)}
                  onClose={() => setInspectorOpen(false)}
                />
              ) : (
                <div className="flex h-full items-center justify-center border-l border-border p-6 text-center text-[12.5px] text-faint">
                  Select a cell to see its full value.
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {reviewing && rowsResult?.editing && (
        <SaveChangesDialog
          plan={reviewing}
          table={rowsResult.editing.table}
          connection={connectionName}
          changes={changes}
          intoTransaction={tab.transaction || !tab.autocommit}
          onSave={(statements) => save(tab.id, { entryId: reviewing.entryId, staged: reviewing.staged, statements })}
          onStop={() => void cancel(tab.id)}
          onClose={() => setPlan(null)}
        />
      )}
    </section>
  )
}
