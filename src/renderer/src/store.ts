import { create } from 'zustand'
import type { ConnectionInput, KeptTabs, RanStatement, SavedConnection } from '@shared/api'
import type {
  CellValue,
  DatabaseInfo,
  ProgramRef,
  ExplainOptions,
  ResultColumn,
  ExplainedResult,
  ParameterValue,
  RowChange,
  RowsAsSql,
  RowsResult,
  SaveResult,
  SchemaChange,
  SchemaPlan,
  StatementResult,
  TableDesign,
  TableRef,
  TableView,
  ViewChange,
} from '@shared/driver'
import { checkBeforeRunning, type RunPurpose } from './before-run'
import { keepInHistory, sendHistoryNow } from './history-queue'
import { SYSTEM_DATABASES, nodeKey } from './lib/find-in-tree'
import { plainNumber } from './lib/format'
import { keptRowLimit, lastQueryNumber } from './lib/kept-tabs'
import type { LocalOrder } from './lib/order'
import { commentLines, programTabText } from './lib/programs'
import type { CellSelection } from './lib/selection'
import { changesSchema } from './lib/sql'
import { MOD, shortcut } from './lib/utils'

const api = window.api

/** A database as the tree has read it. While it is read again, it shows what it held before. */
export interface SchemaState extends DatabaseInfo {
  status: 'loading' | 'ready' | 'failed'
  error?: string
}

/** What the tree shows of a database before it has been read. */
const NOTHING_READ: DatabaseInfo = { tables: [], programs: [], foreignKeys: [] }

/** A saved connection that is open right now. */
export interface LiveConnection {
  status: 'connecting' | 'connected' | 'failed'
  error?: string
  /** Session used for the schema tree. Query tabs each get their own. */
  sessionId?: string
  serverVersion?: string
  /** How a session on this connection reads a backslash in a string when it opens. */
  backslashEscapes?: boolean
  databases: string[]
  schemas: Record<string, SchemaState>
}

/** A row added in the grid that is not in the database yet. */
export interface NewRow {
  /** Tells new rows apart while they wait to be saved. */
  id: number
  /**
   * The values given so far, by column. A column that is absent is not set,
   * which is not the same as NULL: the table decides what it holds.
   */
  cells: Record<number, string | null>
}

/**
 * Changes made in the grid that have not been saved. Rows and columns are
 * numbered as in the result they belong to.
 */
export interface StagedChanges {
  /** New values of edited cells, by row and then by column. NULL and '' are different values. */
  cells: Record<number, Record<number, string | null>>
  /** Rows marked to be deleted. */
  deleted: Record<number, true>
  /**
   * Rows to add, oldest first. They have no number in the result, so the grid
   * shows them after its rows and counts on from the last one.
   */
  added: NewRow[]
}

export interface ResultEntry {
  /** Stays the same when a save reloads the rows, so the grid keeps its place. */
  id: number
  sql: string
  /** What running the statement gave, or for an entry Explain made, its plan or why there is none. */
  result: StatementResult | ExplainedResult
  /** True for the entry Explain made. A tab has at most one, and it goes beside the results of the last run. */
  explained?: true
  staged?: StagedChanges
  /** How many changes the last save wrote. Shown until something else happens to this result. */
  saved?: number
  /** How many rows that save added which the rows read back afterwards do not include. */
  outside?: number
  /**
   * True when that save went into the transaction the tab has open: it is not
   * committed, and stays or goes with that transaction.
   */
  uncommitted?: true
  /**
   * True when a save into a transaction was shown here, and the transaction
   * ended without being committed. The rows still show what the save wrote,
   * which the database no longer holds, until they are read again.
   */
  rolledBack?: true
  /** Text looked for in the rows that are loaded. It narrows what the grid shows and is never sent to the database. */
  find?: string
  /**
   * The column the loaded rows are ordered by, when a click on a header ordered them where they are.
   * Like `find` it changes only what the grid shows: the rows keep their numbers, and nothing is sent to the database.
   */
  order?: LocalOrder
  /** How many times a filter or an order put new rows in this entry's place. The grid goes back to the top when it changes. */
  views?: number
  /**
   * How many rows the statement returns with no row limit, once that is known:
   * counted when asked, or seen when the last page was read. Rows added or
   * deleted since are not in it.
   */
  total?: number
  /** Why counting the rows failed, until the next count or page. */
  countProblem?: string
}

export interface CellRef {
  row: number
  col: number
}

export interface Tab {
  id: string
  connectionId: string
  title: string
  database: string | null
  /**
   * The table this tab was opened to show. Null for a tab that began as a
   * query, and from the moment its SQL is edited, because it may then show anything.
   */
  table: TableRef | null
  /** The filter and the order the table is shown with. Only means something while `table` is set. */
  view: TableView
  /**
   * The column a click on a header ordered the rows by, with the order the
   * driver wrote for it. It stands for as long as `view.orderBy` is that text.
   */
  sorted: SortedBy | null
  /** Why the last change to the view could not be made, when the driver refused it. */
  viewProblem: string | null
  sessionId: string | null
  /**
   * True while the tab's session has a transaction open: changes that are not
   * committed yet, and that are thrown away if the session ends first.
   */
  transaction: boolean
  /**
   * False in manual commit mode: what changes data stays in a transaction
   * until Commit or Rollback, saves from the grid included. Every session the
   * tab opens is put in this mode first. It follows what the session says, so
   * a typed `SET autocommit = 0` changes it too. Not kept when the app quits.
   */
  autocommit: boolean
  /** What became of the last Commit, Rollback or change of commit mode, until the tab runs something else. */
  transactionNote: TransactionNote | null
  /**
   * How the tab's session reads a backslash in a string, as it last said. Null
   * until the tab has had a session. The editor reads the tab's SQL the same way.
   */
  backslashEscapes: boolean | null
  sql: string
  running: boolean
  /** True while what runs is a count of the active result's rows, and its rows stay on screen. */
  counting: boolean
  cancelRequested: boolean
  results: ResultEntry[]
  activeResult: number
  /** The cells selected in the active result. Its row and column are the cell the keyboard is on. */
  selected: CellSelection | null
  rowLimit: number
  /**
   * The values the tab last ran parameters such as `${customer}` with, by name,
   * offered again the next time. They are kept here and never written into `sql`.
   */
  parameters: Record<string, ParameterValue>
}

/** Said in a tab's toolbar after Commit, Rollback or a change of commit mode. */
export interface TransactionNote {
  text: string
  /** True when what was asked for did not happen, or it is not known whether it did. */
  failed: boolean
}

export interface SortedBy {
  /** The column's name in the table. */
  column: string
  direction: 'asc' | 'desc'
  orderBy: string
}

export const NO_VIEW: TableView = { where: '', orderBy: '' }

/** Said beside the count of a result's rows when counting them was stopped. */
export const COUNT_STOPPED = 'Counting was stopped.'

/**
 * Said wherever something that would change the database is not offered, or is
 * refused, because the connection is read-only.
 */
export const READ_ONLY_NOTE = 'This connection is read-only. Turn that off in Edit connection to change anything through it.'

/** Said wherever a tab finds that its connection is gone, before the way to carry on. */
export const CONNECTION_LOST =
  'The connection to the server was lost, and with it anything this tab had open there, such as a transaction.'

export type DialogState =
  | { mode: 'closed' }
  | { mode: 'new' }
  | { mode: 'edit'; connection: SavedConnection }

interface NewTabOptions {
  database?: string | null
  sql?: string
  title?: string
  run?: boolean
  /** Opens the tab on this table's rows. */
  table?: TableRef
  /** With `table`, the filter and the order its rows are shown with. */
  view?: TableView
}

/** The statements that would save a result's staged changes, with what they were worked out from. */
export interface PlannedSave {
  /** The result the changes belong to. */
  entryId: number
  /**
   * The staged changes as they stood. Anything done in the grid afterwards puts
   * others in their place, and the statements then no longer say what would be saved.
   */
  staged: StagedChanges
  statements: string[]
}

/** The window that is open over the app to change what a database holds, as opposed to its rows. */
export type SchemaDialogState =
  | { kind: 'create'; connectionId: string; database: string }
  | { kind: 'alter'; connectionId: string; table: TableRef }
  | { kind: 'rename' | 'truncate' | 'drop'; connectionId: string; table: TableRef; view: boolean }
  | { kind: 'dropProgram'; connectionId: string; program: ProgramRef }
  /** Rows read from a file, into a new table in `database`, or into `table` when there is one. */
  | { kind: 'import'; connectionId: string; database: string; table: string | null }
  /** A diagram of a database's tables and foreign keys, or of one table and the tables it is linked to. */
  | { kind: 'diagram'; connectionId: string; database: string; table?: string }

/** How running the statements of a change to a table went. */
export type SchemaOutcome =
  | { ok: true }
  | {
      ok: false
      message: string
      /** Driver-specific code, e.g. `ER_DUP_FIELDNAME`. */
      code?: string
      /**
       * How many statements ran before the one that failed. They stay in force:
       * a database does not take back a statement that changes a table.
       */
      done: number
      connectionLost?: boolean
    }

/** Asked before something in a tab would be thrown away: changes made in a grid, or an open transaction. */
export interface DiscardPrompt {
  tabId: string
  /** How many changes made in the grid are not saved. */
  changes: number
  /** True when closing the tab would end a session that has a transaction open, which rolls it back. */
  transaction: boolean
  /**
   * What the person was doing: running a statement replaces the results, closing removes them,
   * and another page replaces the rows of one result.
   */
  reason: 'run' | 'close' | 'page'
  /** With `page`, the result whose changes go. Those of the tab's other results stay. */
  entryId?: number
}

/** Asked before Explain Analyze runs a statement that does more than read, since measuring it runs it. */
export interface AnalyzePrompt {
  tabId: string
  /** The statement to measure, with the values of its parameters written in. */
  sql: string
  /** The same statement as it was written, with its parameters. What the history keeps. */
  written: string
  /** Why it needs a yes, as the driver says it. */
  reason: string
}

interface State {
  connections: SavedConnection[]
  loaded: boolean
  live: Record<string, LiveConnection>
  tabs: Tab[]
  activeTabId: string | null
  /** Connection last touched in the sidebar; decides the tint when no tab is open. */
  focusedConnectionId: string | null
  expanded: Record<string, boolean>
  /** Key of the sidebar row last clicked. */
  selectedNode: string | null
  dialog: DialogState
  inspectorOpen: boolean
  discardPrompt: DiscardPrompt | null
  analyzePrompt: AnalyzePrompt | null
  schemaDialog: SchemaDialogState | null

  loadConnections(): Promise<void>
  saveConnection(input: ConnectionInput): Promise<SavedConnection>
  removeConnection(id: string): Promise<void>
  connect(id: string): Promise<void>
  disconnect(id: string): Promise<void>
  /**
   * Reads the list of databases and the open schemas again. Query tabs keep their
   * sessions, and whatever they have open on the server.
   */
  refreshConnection(id: string): Promise<void>
  loadSchema(connectionId: string, database: string, force?: boolean): Promise<void>
  toggleNode(key: string, open?: boolean): void
  selectNode(key: string): void
  focusConnection(id: string): void

  newTab(connectionId: string, options?: NewTabOptions): void
  /**
   * Opens a tab on the rows of a table that hold these values, one in each
   * column, as a filter the driver writes. Rejects, saying why, when the filter
   * cannot be written, such as for an approximate number.
   */
  openRelated(connectionId: string, table: TableRef, match: { column: ResultColumn; value: CellValue }[]): Promise<void>
  /**
   * Opens the tabs kept from the last time the app ran, after any that are open, and
   * shows the one that was showing if none is. They have run nothing, have no session,
   * and do not connect: that is up to whoever shows them.
   */
  restoreTabs(kept: KeptTabs): void
  /**
   * Opens a tab on statements the driver writes for a procedure, function,
   * trigger or event: with `source` the ones that make it again as it is, to be
   * changed and run, and with `call` the ones that run it. Nothing is run.
   */
  openProgram(connectionId: string, program: ProgramRef, purpose: 'source' | 'call'): Promise<void>
  closeTab(id: string): void
  setActiveTab(id: string): void
  setTabSql(id: string, sql: string): void
  setTabDatabase(id: string, database: string): Promise<void>
  setRowLimit(id: string, rowLimit: number): void
  run(id: string, statements: string[]): Promise<void>
  cancel(id: string): Promise<void>
  selectCell(id: string, selection: CellSelection | null): void
  setActiveResult(id: string, index: number): void
  /**
   * Shows another page of one of a tab's results: the rows from `offset` on, as
   * many as the row limit allows. The statement runs again, in the database it
   * ran in the first time, and is not changed.
   */
  turnPage(id: string, entryId: number, offset: number): Promise<void>
  /**
   * Counts the rows one of a tab's results would have with no row limit, and gives
   * the count. Runs its statement again, in the database it ran in the first time.
   */
  countRows(id: string, entryId: number): Promise<number | undefined>
  /**
   * Shows how the database would run a statement, or with `analyze` runs it and
   * shows how it ran. The plan goes beside the tab's results, in place of the
   * plan before it. A statement that does more than read is measured only after
   * `analyzePrompt` has been answered yes. Given more than one statement, it
   * says that it explains one at a time.
   */
  explain(id: string, statements: string[], options: ExplainOptions): Promise<void>
  /**
   * Answers the question in `analyzePrompt`: run the statement to measure it
   * after all, show the plan without running it, or neither.
   */
  answerAnalyze(answer: 'measure' | 'estimate' | null): void

  /**
   * Shows a table tab's rows with a filter and an order as they were typed. The
   * database runs the statement again, and the editor shows that statement.
   */
  applyView(id: string, view: TableView): Promise<void>
  /** The same for a change asked for in the grid, which the driver writes: a value picked from a cell, or a column to order by. */
  changeView(id: string, change: ViewChange): Promise<void>
  /** Narrows the active result to the loaded rows that contain `text`. Nothing is sent to the database. */
  setFind(id: string, text: string): void
  /**
   * Orders the loaded rows of the active result by a column, or with null puts them back in the
   * order they were loaded in. Nothing is sent to the database.
   */
  setOrder(id: string, order: LocalOrder | null): void

  /** Stages a new value for a cell of the active result. Nothing is sent to the database. */
  stageCell(id: string, cell: CellRef, value: string | null): void
  revertCell(id: string, cell: CellRef): void
  /** Marks a row of the active result to be deleted, or takes the mark off. A new row is simply removed. */
  setRowDeleted(id: string, row: number, deleted: boolean): void
  /** Starts a new row after the rows of the active result and selects it. Nothing is sent to the database. */
  addRow(id: string): void
  /** Starts a new row holding what another row shows, except what the database numbers by itself. */
  duplicateRow(id: string, row: number): void
  discardChanges(id: string): void
  /** Asks the driver for the statements that would save the active result's changes. Runs nothing. */
  planSave(id: string): Promise<PlannedSave>
  /** Asks the driver to write rows out as SQL for a person to copy, on the tab's session. Runs nothing. */
  rowsAsSql(id: string, request: RowsAsSql): Promise<string>
  /**
   * Runs those statements in one transaction, then reloads the rows to show what
   * was stored. They are run only for the result they were planned for, and only
   * while its staged changes are still the ones they were worked out from.
   */
  save(id: string, plan: PlannedSave): Promise<SaveResult>
  /**
   * Puts a tab in manual commit mode, or back in auto-commit mode. Auto-commit
   * is not turned on while a transaction is open, since that would commit it,
   * and a read-only connection is not put in manual mode: nothing it runs
   * changes data, so nothing is left to commit.
   */
  setCommitMode(id: string, manual: boolean): Promise<void>
  /** Commits or rolls back the transaction a tab's session has open. */
  endTransaction(id: string, how: 'commit' | 'rollback'): Promise<void>
  /** Answers the question in `discardPrompt`. */
  answerDiscard(discard: boolean): void

  setDialog(dialog: DialogState): void
  setInspectorOpen(open: boolean): void

  setSchemaDialog(dialog: SchemaDialogState | null): void
  /** A table's columns, indexes and foreign keys as it declares them. */
  describeTable(connectionId: string, table: TableRef): Promise<TableDesign>
  /** The statements that would make a change to a table, with what they lose. Runs nothing. */
  planSchemaChange(connectionId: string, change: SchemaChange): Promise<SchemaPlan>
  /** What importing rows into a table cannot promise, such as taking them back. Changes nothing. */
  importWarnings(connectionId: string, table: TableRef): Promise<string[]>
  /**
   * Runs those statements one after the other on a session of their own, and
   * stops at the first that fails. The tree is read again afterwards either way.
   */
  applySchemaChange(connectionId: string, database: string, statements: string[]): Promise<SchemaOutcome>
  /** Interrupts a change to a table that is running, such as one that waits for a lock. */
  cancelSchemaChange(): Promise<void>
}

export { SYSTEM_DATABASES }

export const ROW_LIMITS = [500, 1000, 5000, 25_000, 100_000]

let queryCounter = 0
let resultCounter = 0
let newRowCounter = 0
/** What to carry on with if the person agrees to discard their changes. */
let afterDiscard: (() => void) | null = null
/** The session a change to a table is running on, while one is. */
let schemaSession: string | null = null
/** The session each database's tables are being read on, by connection and database. */
const schemaReads = new Map<string, string>()
/** Shows a statement the app wrote in a tab's editor. Set by the editor, which the store knows nothing else about. */
let showInEditor: (tabId: string, sql: string) => void = () => {}
/**
 * Statements the checks before running handed back, which `run` and `explain` send as they
 * are, each with the statements as they were written: one for each, with their parameters,
 * which is what the history keeps. Each list is made for the purpose, so no caller can hold one.
 */
const checked = new WeakMap<string[], string[]>()

/**
 * Registers the editor to be told, at that moment, when the app has written a
 * tab's statement itself. The editor is not driven by the store: what is typed
 * goes from the editor to the store, and this is the only thing that goes back.
 */
export function onStatementWritten(show: (tabId: string, sql: string) => void): void {
  showInEditor = show
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a connection among these is read-only. False for one that is not saved. */
function readOnlyIn(connections: SavedConnection[], connectionId: string | null | undefined): boolean {
  return Boolean(connectionId && connections.find((connection) => connection.id === connectionId)?.readOnly)
}

/**
 * True when saving `input` over a connection makes the sessions opened on it
 * stale: where or how they connect has changed. They are closed, and what they
 * had open on the server goes with them, such as a tab's transaction.
 */
export function reconnects(before: SavedConnection, input: ConnectionInput): boolean {
  return (
    input.password !== undefined ||
    before.host !== input.host.trim() ||
    before.port !== input.port ||
    before.user !== input.user.trim() ||
    before.database !== input.database.trim() ||
    before.tls !== input.tls ||
    before.ca !== (input.ca ?? '') ||
    before.readOnly !== (input.readOnly ?? before.readOnly)
  )
}

/** What a result says about whether its session commits each statement by itself, as the tab keeps it. */
function commitMode(result: Pick<StatementResult, 'autocommit'>): Pick<Tab, 'autocommit'> | Record<string, never> {
  return result.autocommit === undefined ? {} : { autocommit: result.autocommit }
}

/**
 * A tab as it is once its session has no transaction open any more. Saves that
 * went into the one it had, and were not committed, went with it. Commit takes
 * the mark off them as it commits, so whatever else ended it rolled them back.
 */
function afterTransaction(tab: Tab): Tab {
  if (tab.transaction || !tab.results.some((entry) => entry.uncommitted)) return tab
  return {
    ...tab,
    results: tab.results.map((entry) =>
      entry.uncommitted
        ? { ...entry, uncommitted: undefined, saved: undefined, outside: undefined, rolledBack: true }
        : entry,
    ),
  }
}

/** What a result says about how its session reads a backslash, as the tab keeps it. Nothing when it does not say. */
function stringReading(
  result: Pick<StatementResult, 'backslashEscapes'>,
): Pick<Tab, 'backslashEscapes'> | Record<string, never> {
  return result.backslashEscapes === undefined ? {} : { backslashEscapes: result.backslashEscapes }
}

/**
 * Puts a statement that ran in a tab, or failed to, into the history of the tab's connection,
 * in the order statements finished, whichever tab ran them. It is saved with the statements
 * after it, a moment later or when the run ends. `database` is where it ran. A table's own statement, as its tab was opened with it,
 * is not something to look for there.
 *
 * `sql` is the statement as it was written, with its parameters such as `${customer}`:
 * the values they ran with are never kept. With `explainAnalyze`, Explain Analyze ran it.
 */
function remember(
  tab: Tab,
  database: string | null,
  sql: string,
  result: Pick<StatementResult | ExplainedResult, 'kind' | 'durationMs' | 'database'>,
  explainAnalyze = false,
): void {
  if (tab.table) return
  const ran: RanStatement = {
    connectionId: tab.connectionId,
    database: database ?? result.database,
    sql,
    durationMs: result.durationMs,
    failed: result.kind === 'error',
    ...(explainAnalyze ? { explainAnalyze } : {}),
  }
  keepInHistory(ran)
}

/** How many changes are staged: every edited cell, every row marked to be deleted, and every new row. */
export function countChanges(staged: StagedChanges | undefined): number {
  if (!staged) return 0
  let count = Object.keys(staged.deleted).length + staged.added.length
  for (const [row, cells] of Object.entries(staged.cells)) {
    // A row that will be deleted counts once, whatever was typed into it first.
    if (!staged.deleted[Number(row)]) count += Object.keys(cells).length
  }
  return count
}

function unsavedChanges(tab: Tab): number {
  return tab.results.reduce((sum, entry) => sum + countChanges(entry.staged), 0)
}

/** True when a typed value is what the cell already holds. */
function sameAsStored(stored: CellValue, value: string | null): boolean {
  if (stored === null || value === null) return stored === value
  return typeof stored !== 'object' && String(stored) === value
}

function cellChanges(cells: Record<number, string | null>): { column: number; value: string | null }[] {
  return Object.entries(cells)
    .map(([column, value]) => ({ column: Number(column), value }))
    .sort((a, b) => a.column - b.column)
}

/**
 * The staged changes as the driver wants them: one per changed row, top to
 * bottom, then the new rows. New rows go last so that one can take a value a
 * deleted or edited row gives up, such as a unique email address.
 */
function rowChanges(rows: CellValue[][], key: number[], staged: StagedChanges): RowChange[] {
  const changed = new Set([...Object.keys(staged.cells), ...Object.keys(staged.deleted)].map(Number))
  const existing = [...changed]
    .sort((a, b) => a - b)
    .map((row): RowChange => {
      const rowKey = key.map((column) => rows[row][column])
      if (staged.deleted[row]) return { kind: 'delete', key: rowKey }
      return { kind: 'update', key: rowKey, set: cellChanges(staged.cells[row]) }
    })
  return [...existing, ...staged.added.map((row): RowChange => ({ kind: 'insert', set: cellChanges(row.cells) }))]
}

/**
 * How many of the rows a save added are not among the rows read back after it.
 * A statement's conditions, its order or the row limit can leave a new row out,
 * and then it would vanish from the grid without a word.
 *
 * A row is looked for by its key: what was typed for it, or the number the
 * database generated. Where the key is not known, or is of a kind whose stored
 * form may differ from what was typed, nothing is claimed.
 */
function rowsOutside(before: RowsResult, added: NewRow[], ids: (string | null)[], after: StatementResult): number {
  const editing = before.editing
  if (!editing || added.length === 0 || after.kind !== 'rows') return 0
  if (after.columns.length !== before.columns.length) return 0
  const { key } = editing
  const kinds = key.map((column) => before.columns[column].kind)
  if (!kinds.every((kind) => kind === 'number' || kind === 'text')) return 0
  // 007 and 7 are the same number, and a CHAR column drops the spaces typed after a value.
  // Null when a number is written in a way that cannot be compared digit by digit, such as 1e3.
  const comparable = (values: CellValue[]) => {
    const parts = values.map((value, at) => (kinds[at] === 'number' ? plainNumber(value) : String(value).trimEnd()))
    return parts.includes(null) ? null : JSON.stringify(parts)
  }

  const present = new Set(after.rows.map((row) => comparable(key.map((column) => row[column]))))
  const auto = editing.adding?.auto ?? []
  let outside = 0
  added.forEach((row, index) => {
    const values = key.map((column) => row.cells[column] ?? (auto.includes(column) ? ids[index] : null))
    if (values.includes(null)) return
    const wanted = comparable(values)
    if (wanted !== null && !present.has(wanted)) outside += 1
  })
  return outside
}

/**
 * How many rows the statement returns in all, when a page shows it: the page
 * ends before the row limit, so it is the last. Not when it is empty, since the
 * rows may then have ended anywhere before it.
 */
function seenTotal(result: StatementResult): number | undefined {
  if (result.kind !== 'rows' || result.truncated || result.rows.length === 0) return undefined
  return (result.offset ?? 0) + result.rows.length
}

export const useStore = create<State>()((set, get) => {
  const patchTab = (id: string, patch: Partial<Tab> | ((tab: Tab) => Partial<Tab>)) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === id ? afterTransaction({ ...tab, ...(typeof patch === 'function' ? patch(tab) : patch) }) : tab,
      ),
    }))

  const patchLive = (id: string, patch: Partial<LiveConnection>) =>
    set((state) => {
      const current = state.live[id]
      if (!current) return state
      return { live: { ...state.live, [id]: { ...current, ...patch } } }
    })

  const tabById = (id: string) => get().tabs.find((tab) => tab.id === id)

  /** True when the tab's connection is read-only, and nothing is to be changed through it. */
  const readOnlyTab = (id: string) => readOnlyIn(get().connections, tabById(id)?.connectionId)

  /** Changes the staged changes of a tab's active result, if that result can be edited. */
  const restage = (id: string, change: (staged: StagedChanges, entry: ResultEntry) => StagedChanges | undefined) =>
    patchTab(id, (tab) => {
      // Not while a statement or a save runs: the rows are about to be replaced, or the changes written.
      if (tab.running) return {}
      const entry = tab.results[tab.activeResult] as ResultEntry | undefined
      if (entry?.result.kind !== 'rows' || !entry.result.editing) return {}
      const staged = change(entry.staged ?? { cells: {}, deleted: {}, added: [] }, entry)
      const next: ResultEntry = {
        ...entry,
        staged: countChanges(staged) > 0 ? staged : undefined,
        saved: undefined,
        outside: undefined,
      }
      const total = entry.result.rows.length + (next.staged?.added.length ?? 0)
      return {
        results: tab.results.map((item) => (item === entry ? next : item)),
        // A new row that was removed may have been the selected one. Stay near where it was.
        selected:
          tab.selected && tab.selected.row >= total
            ? total > 0
              ? { row: total - 1, col: tab.selected.col }
              : null
            : tab.selected,
      }
    })

  /** Appends a new row to the active result, holding `cells`, and selects it in `column`. */
  const appendRow = (id: string, cells: Record<number, string | null>, column?: number) => {
    const tab = tabById(id)
    const entry = tab?.results[tab.activeResult]
    if (!tab || tab.running || entry?.result.kind !== 'rows' || !entry.result.editing?.adding) return
    if (readOnlyTab(id)) return
    const { editing, rows } = entry.result
    const before = entry.staged?.added.length ?? 0
    restage(id, (staged) => ({ ...staged, added: [...staged.added, { id: ++newRowCounter, cells }] }))
    // Start where typing is likely to: the first column the database does not fill in by itself.
    const first = editing.editable.find((index) => !editing.adding!.auto.includes(index)) ?? editing.editable[0] ?? 0
    patchTab(id, { selected: { row: rows.length + before, col: column ?? first } })
  }

  /**
   * Holds back something that would throw away unsaved changes until the person
   * has agreed. Returns true when it did, and `proceed` then runs on their yes.
   */
  const askBeforeDiscarding = (
    tab: Tab,
    reason: DiscardPrompt['reason'],
    proceed: () => void,
    entryId?: number,
  ): boolean => {
    const changes =
      entryId === undefined
        ? unsavedChanges(tab)
        : countChanges(tab.results.find((entry) => entry.id === entryId)?.staged)
    // Running a statement leaves a transaction as it is. Closing the tab ends its session, and the transaction with it.
    const transaction = reason === 'close' && tab.transaction
    if (changes === 0 && !transaction) return false
    afterDiscard = proceed
    set({ discardPrompt: { tabId: tab.id, changes, transaction, reason, ...(entryId === undefined ? {} : { entryId }) } })
    return true
  }

  /** Throws away the staged changes of a tab's results, or of one of them. */
  const dropChanges = (id: string, entryId?: number) =>
    patchTab(id, (tab) => ({
      results: tab.results.map((entry) =>
        entryId === undefined || entry.id === entryId ? { ...entry, staged: undefined } : entry,
      ),
    }))

  // Disconnect also invalidates a session that has not finished opening with the old settings.
  const disconnected = new Map<string, number>()

  /** The tab's own session, opened on first use. Null if closed or disconnected while it opened. */
  const sessionFor = async (id: string): Promise<string | null> => {
    const tab = tabById(id)
    if (!tab) return null
    if (tab.sessionId) return tab.sessionId
    const before = disconnected.get(tab.connectionId)
    const stale = () => !tabById(id) || before !== disconnected.get(tab.connectionId)
    const info = await api.sessions.open(tab.connectionId, tab.database ?? undefined)
    if (stale()) {
      void api.sessions.close(info.sessionId)
      return null
    }
    // A tab in manual commit mode keeps it on every session it opens. A session that cannot be put in it is
    // not used: what the tab runs would be committed as it runs. A read-only connection has nothing to commit,
    // and offers no way back out of manual mode, so a tab on one that has become read-only commits by itself.
    if (tabById(id)?.autocommit === false && readOnlyTab(id)) patchTab(id, { autocommit: true })
    if (tabById(id)?.autocommit === false) {
      const manual = await api.sessions
        .transaction(info.sessionId, 'manual')
        .catch((error: unknown) => ({ kind: 'error' as const, message: message(error) }))
      if (manual.kind === 'error' || stale()) {
        void api.sessions.close(info.sessionId).catch(() => {})
        if (manual.kind !== 'error') return null
        throw new Error(
          `This tab is in manual commit mode, and the session it opened could not be put in it, so it was not used. ${manual.message}`,
        )
      }
    }
    patchTab(id, { sessionId: info.sessionId, database: info.database, backslashEscapes: info.backslashEscapes })
    return info.sessionId
  }

  /** Lets go of a tab's session once its connection has failed, so that what the tab does next opens another. */
  const forgetSession = (id: string, sessionId: string) => {
    patchTab(id, (tab) => (tab.sessionId === sessionId ? { sessionId: null, transaction: false } : {}))
    void api.sessions.close(sessionId).catch(() => {})
  }

  /**
   * Says why something asked of a tab's session failed. If its connection is gone, the
   * session is let go and the answer says so, with `again` as the way to carry on.
   * Any other failure is passed on as it came.
   */
  const explainFailure = async (id: string, sessionId: string, error: unknown, again: string): Promise<string> => {
    if (await api.sessions.usable(sessionId).catch(() => false)) return message(error)
    forgetSession(id, sessionId)
    return `${CONNECTION_LOST} ${again}`
  }

  /**
   * Runs something on a tab's session in the database a result was read in, then
   * puts the session back where it was. A name the result's statement did not
   * qualify then means the table it meant the first time, even after the tab
   * was moved to another database or a later statement ran USE.
   */
  const inResultDatabase = async <T,>(id: string, sessionId: string, entry: ResultEntry, work: () => Promise<T>) => {
    const wanted = entry.result.database
    const now = tabById(id)?.database ?? null
    if (!wanted || wanted === now) return work()
    await api.sessions.setDatabase(sessionId, wanted)
    try {
      return await work()
    } finally {
      // A session cannot be taken out of a database again, only moved to another.
      if (now) await api.sessions.setDatabase(sessionId, now).catch(() => {})
      if (tabById(id)?.sessionId === sessionId) patchTab(id, { database: now ?? wanted })
    }
  }

  /**
   * Takes statements through the checks in `before-run.ts`, as `run` and `explain`
   * do with any they are given, and gives back the ones to send. Null when nothing
   * is to run. When the checks cannot be made, nothing runs either, and the tab says
   * why: with `refused` where the plan goes, and otherwise where its results go.
   */
  const checkFirst = async (
    tab: Tab,
    statements: string[],
    purpose: RunPurpose = 'run',
    refused?: (message: string) => void,
  ): Promise<string[] | null> => {
    const connection = get().connections.find((each) => each.id === tab.connectionId)
    try {
      if (!connection) throw new Error('Its connection is no longer saved.')
      const ready = await checkBeforeRunning({
        tabId: tab.id,
        purpose,
        driver: connection.driver,
        connection: connection.name,
        database: tab.database,
        statements,
        // Only the session that will run the statement can say how to quote its values.
        backslashEscapes: tab.sessionId ? tab.backslashEscapes : null,
        openSession: async () => {
          let session: string | null
          try {
            session = await sessionFor(tab.id)
          } catch (error) {
            throw new Error(
              `The session could not be opened to find out how it reads a backslash, which decides how the values are written. ${message(error)}`,
            )
          }
          // The tab was closed while it opened: nothing is asked or run.
          if (session === null) throw new Error('The tab was closed.')
          return readsBackslashAsEscape(tab.id)
        },
        parameters: tab.parameters,
        remember: (values) => patchTab(tab.id, (latest) => ({ parameters: { ...latest.parameters, ...values } })),
      })
      if (!ready) return null
      const copy = [...ready]
      checked.set(copy, [...statements])
      return copy
    } catch (error) {
      const latest = tabById(tab.id)
      if (!latest) return null
      if (refused) {
        refused(`Nothing was run, because the statement could not be checked first. ${message(error)}`)
        return null
      }
      const report = () =>
        patchTab(tab.id, (now) => ({
          results: [
            {
              id: ++resultCounter,
              sql: statements[0],
              result: {
                kind: 'error',
                message: `Nothing was run, because the statements could not be checked first. ${message(error)}`,
                durationMs: 0,
                database: now.database,
                transaction: now.transaction,
              },
            },
          ],
          activeResult: 0,
          selected: null,
        }))
      // This takes the place of the results, and unsaved changes to them would go too.
      if (!askBeforeDiscarding(latest, 'run', report)) report()
      return null
    }
  }

  /** One of a tab's results, while it shows rows that can be paged. */
  const pageableEntry = (tab: Tab | undefined, entryId: number) => {
    const entry = tab?.results.find((item) => item.id === entryId)
    return entry?.result.kind === 'rows' && entry.result.pageable ? entry : undefined
  }

  /** A tab that has run nothing and has no session yet. It is not among the tabs until it is put there. */
  const blankTab = (connectionId: string, options: NewTabOptions, id: string = crypto.randomUUID()): Tab => {
    const connection = get().connections.find((c) => c.id === connectionId)
    const database = options.database ?? (connection?.database || null)
    return {
      id,
      connectionId,
      title: options.title ?? `Query ${++queryCounter}`,
      database,
      table: options.table ?? null,
      view: options.view ?? NO_VIEW,
      sorted: null,
      viewProblem: null,
      sessionId: null,
      transaction: false,
      autocommit: true,
      transactionNote: null,
      backslashEscapes: null,
      sql: options.sql ?? '',
      running: false,
      counting: false,
      cancelRequested: false,
      results: [],
      activeResult: 0,
      selected: null,
      rowLimit: 1000,
      parameters: {},
    }
  }

  const createTab = (connectionId: string, options: NewTabOptions): Tab => {
    const tab = blankTab(connectionId, options)
    const { database } = tab
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: tab.id, focusedConnectionId: connectionId }))

    void get()
      .connect(connectionId)
      .then(() => {
        if (database) void get().loadSchema(connectionId, database)
      })
    if (options.run && tab.sql) void get().run(tab.id, [tab.sql])
    return tab
  }

  /**
   * Runs the statement a view made and puts its rows where the table's rows
   * were. The result keeps its place in the tab, so the grid keeps its column
   * widths and stays scrolled to the column that was just sorted or filtered.
   */
  const reload = async (id: string, sql: string) => {
    const tab = tabById(id)
    const entry = tab?.results.length === 1 ? tab.results[0] : undefined
    if (!tab || !entry) return get().run(id, [sql])

    const replace = (result: StatementResult) =>
      patchTab(id, (latest) => ({
        results: latest.results.map((item) =>
          item.id === entry.id ? { id: entry.id, sql, result, views: (entry.views ?? 0) + 1 } : item,
        ),
        database: result.database,
        transaction: result.transaction,
        ...stringReading(result),
        ...commitMode(result),
      }))

    patchTab(id, { running: true, cancelRequested: false, selected: null })
    try {
      const sessionId = await sessionFor(id)
      if (sessionId) {
        const result = await api.sessions.execute(sessionId, sql, { rowLimit: tab.rowLimit })
        replace(result)
        if (result.kind === 'error' && result.connectionLost) forgetSession(id, sessionId)
      }
    } catch (error) {
      // The call itself failed, so the session is gone; the next run opens a new one.
      replace({ kind: 'error', message: message(error), durationMs: 0, database: tab.database, transaction: false })
      patchTab(id, { sessionId: null, transaction: false })
    } finally {
      patchTab(id, { running: false, cancelRequested: false })
    }
  }

  /**
   * Gives a table tab another view. The driver writes the statement, the editor
   * is handed it so that what ran can always be read there, and then it runs.
   */
  const openView = async (
    id: string,
    make: (sessionId: string, tab: Tab & { table: TableRef }) => Promise<Pick<Tab, 'view' | 'sorted'>>,
  ) => {
    const tab = tabById(id)
    if (!tab?.table || tab.running) return
    let sessionId: string | null = null
    try {
      sessionId = await sessionFor(id)
      if (!sessionId) return
      const next = await make(sessionId, tab as Tab & { table: TableRef })
      const sql = await api.sessions.tableQuery(sessionId, tab.table, next.view)
      const latest = tabById(id)
      // The SQL was edited while the driver answered. The tab is no longer just this table.
      if (!latest?.table || latest.running) return
      const proceed = () => {
        patchTab(id, { ...next, sql, viewProblem: null })
        showInEditor(id, sql)
        void reload(id, sql)
      }
      // New rows replace the ones on screen, and unsaved changes to them would go too.
      if (!askBeforeDiscarding(latest, 'run', proceed)) proceed()
    } catch (error) {
      const problem = sessionId
        ? await explainFailure(id, sessionId, error, 'Apply the view again to reconnect.')
        : message(error)
      patchTab(id, { viewProblem: problem })
    }
  }

  /**
   * Asks something of the session behind the tree. If that session's connection has
   * gone it gets another, once, so that a server restarted meanwhile is not an error.
   */
  const onTreeSession = async <T,>(connectionId: string, ask: (sessionId: string) => Promise<T>): Promise<T> => {
    await get().connect(connectionId)
    const sessionId = get().live[connectionId]?.sessionId
    if (!sessionId) throw new Error(get().live[connectionId]?.error ?? 'This connection is not open.')
    try {
      return await ask(sessionId)
    } catch (error) {
      if (await api.sessions.usable(sessionId).catch(() => false)) throw error
      await get().refreshConnection(connectionId)
      const again = get().live[connectionId]?.sessionId
      if (!again || again === sessionId) throw error
      return ask(again)
    }
  }

  /** Opens a tab on a table's rows. The driver writes the statement: it knows how its database quotes a name. */
  const openTable = async (connectionId: string, table: TableRef, view?: TableView) => {
    await get().connect(connectionId)
    // If connecting failed, the sidebar already says why.
    const sessionId = get().live[connectionId]?.sessionId
    if (!sessionId) return
    try {
      const sql = await api.sessions.tableQuery(sessionId, table, view)
      createTab(connectionId, { database: table.database, title: table.table, table, view, sql, run: true })
    } catch (error) {
      // The session behind the tree is gone, so the connection is too.
      patchLive(connectionId, { status: 'failed', error: message(error) })
    }
  }

  return {
    connections: [],
    loaded: false,
    live: {},
    tabs: [],
    activeTabId: null,
    focusedConnectionId: null,
    expanded: {},
    selectedNode: null,
    dialog: { mode: 'closed' },
    inspectorOpen: false,
    discardPrompt: null,
    analyzePrompt: null,
    schemaDialog: null,

    async loadConnections() {
      const connections = await api.connections.list()
      set({ connections, loaded: true })
    },

    async saveConnection(input) {
      const before = get().connections.find((connection) => connection.id === input.id)
      const saved = await api.connections.save(input)
      await get().loadConnections()
      // If where or how we connect changed, sessions opened with the old settings are stale. That includes
      // whether they are read-only: the next session each tab opens is opened as the connection now says.
      const reconnect = before !== undefined && reconnects(before, input)
      if (reconnect) await get().disconnect(saved.id)
      // Nothing is left to commit on a read-only connection, and no switch to leave manual mode with. The tabs'
      // sessions were closed above, and the next ones commit each statement by themselves.
      if (saved.readOnly && before?.readOnly === false) {
        set((state) => ({
          tabs: state.tabs.map((tab) =>
            tab.connectionId === saved.id && !tab.autocommit ? { ...tab, autocommit: true } : tab,
          ),
        }))
      }
      return saved
    },

    async removeConnection(id) {
      await get().disconnect(id)
      for (const tab of get().tabs.filter((tab) => tab.connectionId === id)) {
        // Deleting the connection was confirmed, and its dialog says the tabs go with it.
        dropChanges(tab.id)
        get().closeTab(tab.id)
      }
      await api.connections.remove(id)
      await get().loadConnections()
      if (get().focusedConnectionId === id) set({ focusedConnectionId: null })
    },

    async connect(id) {
      const existing = get().live[id]
      if (existing && existing.status !== 'failed') return
      set((state) => ({
        live: { ...state.live, [id]: { status: 'connecting', databases: [], schemas: {} } },
      }))
      try {
        const info = await api.sessions.open(id)
        const databases = await api.sessions.listDatabases(info.sessionId)
        patchLive(id, {
          status: 'connected',
          sessionId: info.sessionId,
          serverVersion: info.serverVersion,
          backslashEscapes: info.backslashEscapes,
          databases,
        })
        get().toggleNode(nodeKey.connection(id), true)
      } catch (error) {
        patchLive(id, { status: 'failed', error: message(error) })
      }
    },

    async disconnect(id) {
      // A query can reopen its tab's session while the tree is still disconnected.
      disconnected.set(id, (disconnected.get(id) ?? 0) + 1)
      const sessions = [
        get().live[id]?.sessionId,
        ...get()
          .tabs.filter((tab) => tab.connectionId === id)
          .map((tab) => tab.sessionId),
      ].filter((sessionId): sessionId is string => Boolean(sessionId))
      set((state) => {
        const rest = { ...state.live }
        delete rest[id]
        return {
          live: rest,
          tabs: state.tabs.map((tab) =>
            tab.connectionId === id ? afterTransaction({ ...tab, sessionId: null, transaction: false }) : tab,
          ),
        }
      })
      await Promise.allSettled(sessions.map((sessionId) => api.sessions.close(sessionId)))
    },

    async refreshConnection(id) {
      const live = get().live[id]
      if (!live?.sessionId || live.status !== 'connected') return get().connect(id)
      const open = Object.keys(live.schemas)
      try {
        patchLive(id, { databases: await api.sessions.listDatabases(live.sessionId) })
      } catch {
        // The session behind the tree is gone. It gets another. The tabs have sessions of
        // their own, and closing those would roll back whatever a tab has open.
        void api.sessions.close(live.sessionId).catch(() => {})
        try {
          const info = await api.sessions.open(id)
          const databases = await api.sessions.listDatabases(info.sessionId)
          patchLive(id, {
            sessionId: info.sessionId,
            serverVersion: info.serverVersion,
            backslashEscapes: info.backslashEscapes,
            databases,
          })
        } catch (error) {
          patchLive(id, { status: 'failed', error: message(error), sessionId: undefined })
          return
        }
      }
      for (const database of open) void get().loadSchema(id, database, true)
    },

    async loadSchema(connectionId, database, force = false) {
      const live = get().live[connectionId]
      if (!live?.sessionId) return
      const { sessionId } = live
      const current = live.schemas[database]
      const read = JSON.stringify([connectionId, database])
      // A read still going on another session, one the tree has since replaced, is not waited for: it will not count.
      const pending = current?.status === 'loading' && schemaReads.get(read) === sessionId
      if (pending || (current?.status === 'ready' && !force)) return

      const setSchema = (schema: SchemaState) => {
        const latest = get().live[connectionId]
        // Disconnected, or reconnected on another session, since the read began: what it found is not this tree's to show.
        if (latest?.sessionId === sessionId) patchLive(connectionId, { schemas: { ...latest.schemas, [database]: schema } })
      }

      schemaReads.set(read, sessionId)
      setSchema({ ...(current ?? NOTHING_READ), status: 'loading', error: undefined })
      try {
        const info = await api.sessions.describeDatabase(sessionId, database)
        setSchema({ ...info, status: 'ready' })
      } catch (error) {
        setSchema({ ...NOTHING_READ, status: 'failed', error: message(error) })
      } finally {
        if (schemaReads.get(read) === sessionId) schemaReads.delete(read)
      }
    },

    toggleNode(key, open) {
      set((state) => ({ expanded: { ...state.expanded, [key]: open ?? !state.expanded[key] } }))
    },

    selectNode(key) {
      set({ selectedNode: key })
    },

    focusConnection(id) {
      set({ focusedConnectionId: id })
    },

    newTab(connectionId, options = {}) {
      if (options.table && options.sql === undefined) void openTable(connectionId, options.table, options.view)
      else createTab(connectionId, options)
    },

    async openRelated(connectionId, table, match) {
      // Written on the tree's session, which reads a string as a new tab's session will.
      const view = await onTreeSession(connectionId, async (sessionId) => {
        let view = NO_VIEW
        for (const { column, value } of match) {
          view = await api.sessions.changeView(sessionId, view, { kind: 'filter', column, value, exclude: false })
        }
        return view
      })
      get().newTab(connectionId, { database: table.database, title: table.table, table, view })
    },

    restoreTabs(kept) {
      // A table tab comes back as the statement it showed: it is not a view of the table any more.
      const restored = kept.tabs.map((tab) => {
        const blank = blankTab(tab.connectionId, { title: tab.title, database: tab.database, sql: tab.sql }, tab.id)
        return { ...blank, rowLimit: keptRowLimit(tab, ROW_LIMITS, blank.rowLimit) }
      })
      if (restored.length === 0) return
      // New tabs count on from the ones that came back.
      queryCounter = Math.max(queryCounter, lastQueryNumber(restored.map((tab) => tab.title)))
      set((state) => {
        const tabs = [...state.tabs, ...restored]
        if (state.activeTabId) return { tabs }
        const showing = restored.find((tab) => tab.id === kept.activeTabId) ?? restored[0]
        return { tabs, activeTabId: showing.id, focusedConnectionId: showing.connectionId }
      })
    },

    async openProgram(connectionId, program, purpose) {
      let sql: string
      try {
        const script = await onTreeSession(connectionId, (sessionId) =>
          purpose === 'source'
            ? api.sessions.programSource(sessionId, program)
            : api.sessions.programCall(sessionId, program),
        )
        sql = programTabText(script, shortcut(MOD, 'Shift', 'Enter'))
      } catch (error) {
        // Said where the statements would have been, which is where they were looked for.
        sql = `${commentLines(`The statements for ${program.name} could not be written: ${message(error)}`)}\n`
      }
      createTab(connectionId, {
        database: program.database,
        title: purpose === 'call' ? `${program.name}()` : program.name,
        sql,
      })
    },

    closeTab(id) {
      const tab = tabById(id)
      if (!tab) return
      // The transaction stays open until its session closes. Asking again after confirmation would never close it.
      const close = () => {
        const current = tabById(id)
        if (!current) return
        if (current.sessionId) {
          const { sessionId } = current
          const closing = current.running ? api.sessions.cancel(sessionId).catch(() => {}) : Promise.resolve()
          void closing.then(() => api.sessions.close(sessionId)).catch(() => {})
        }
        set((state) => {
          const index = state.tabs.findIndex((t) => t.id === id)
          const tabs = state.tabs.filter((t) => t.id !== id)
          const activeTabId =
            state.activeTabId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : state.activeTabId
          return { tabs, activeTabId }
        })
      }
      if (!askBeforeDiscarding(tab, 'close', close)) close()
    },

    setActiveTab(id) {
      const tab = tabById(id)
      if (tab) set({ activeTabId: id, focusedConnectionId: tab.connectionId })
    },

    setTabSql(id, sql) {
      // Typed SQL may show anything, so the tab stops being a view of one table.
      patchTab(id, { sql, table: null, view: NO_VIEW, sorted: null, viewProblem: null })
    },

    async setTabDatabase(id, database) {
      const tab = tabById(id)
      if (!tab) return
      patchTab(id, { database })
      void get().loadSchema(tab.connectionId, database)
      if (!tab.sessionId) return
      try {
        await api.sessions.setDatabase(tab.sessionId, database)
      } catch {
        // The session is still on the database it was on, and the tab must not name another.
        // A session whose connection is gone says so at the next statement, and the one that
        // replaces it opens on the database chosen here.
        if (await api.sessions.usable(tab.sessionId).catch(() => false)) patchTab(id, { database: tab.database })
      }
    },

    setRowLimit(id, rowLimit) {
      patchTab(id, { rowLimit })
    },

    async run(id, statements) {
      const tab = tabById(id)
      if (!tab || tab.running || statements.length === 0) return
      // Nothing is sent before the checks have let the statements through, and they may hand back others to send.
      const written = checked.get(statements)
      if (!written) {
        const ready = await checkFirst(tab, statements)
        if (ready) await get().run(id, ready)
        return
      }
      // Running replaces the results, and unsaved changes to them would go too.
      if (askBeforeDiscarding(tab, 'run', () => void get().run(id, statements))) return
      patchTab(id, {
        running: true,
        cancelRequested: false,
        results: [],
        activeResult: 0,
        selected: null,
        transactionNote: null,
      })

      let current = 0
      // Where the next statement runs, for the history. A USE moves it.
      let database = tab.database
      try {
        const sessionId = await sessionFor(id)
        if (!sessionId) return

        for (const [index, sql] of statements.entries()) {
          // Stop may have been pressed while the session was still opening. A tab that was closed is stopped too:
          // its session is being closed, and a statement sent before that lands would still run.
          const currentTab = tabById(id)
          if (currentTab?.sessionId !== sessionId || currentTab.cancelRequested) break
          current = index
          const result = await api.sessions.execute(sessionId, sql, { rowLimit: tab.rowLimit })
          // The result says that the connection was lost. The next run opens another.
          if (result.kind === 'error' && result.connectionLost) forgetSession(id, sessionId)
          // As it was written: the values of its parameters are not kept.
          remember(tab, database, written[index], result)
          database = result.database
          patchTab(id, (latest) => ({
            results: [...latest.results, { id: ++resultCounter, sql, result }],
            activeResult: latest.results.length,
            database: result.database,
            // A session that was let go has nothing open any more, whatever its last answer said.
            ...(latest.sessionId === sessionId ? { transaction: result.transaction, ...commitMode(result) } : {}),
            ...stringReading(result),
          }))
          if (result.kind === 'error' || (tabById(id)?.cancelRequested ?? true)) break
        }
      } catch (error) {
        remember(tab, database, written[current], { kind: 'error', durationMs: 0, database: null })
        // The call itself failed, so the session is gone; the next run opens a new one.
        patchTab(id, (latest) => ({
          sessionId: null,
          transaction: false,
          results: [
            ...latest.results,
            {
              id: ++resultCounter,
              sql: statements[current],
              result: {
                kind: 'error',
                message: message(error),
                durationMs: 0,
                database: latest.database,
                transaction: false,
              },
            },
          ],
          activeResult: latest.results.length,
        }))
      } finally {
        patchTab(id, { running: false, cancelRequested: false })
        sendHistoryNow()
      }

      const after = tabById(id)
      if (after?.database && statements.some(changesSchema)) {
        void get().loadSchema(after.connectionId, after.database, true)
      }
    },

    async cancel(id) {
      const tab = tabById(id)
      if (!tab?.running) return
      patchTab(id, { cancelRequested: true })
      if (tab.sessionId) await api.sessions.cancel(tab.sessionId).catch(() => {})
    },

    selectCell(id, selection) {
      patchTab(id, { selected: selection })
    },

    setActiveResult(id, index) {
      patchTab(id, { activeResult: index, selected: null })
    },

    async turnPage(id, entryId, offset) {
      const tab = tabById(id)
      if (!tab || tab.running || !pageableEntry(tab, entryId)) return
      const page = Math.max(0, Math.floor(offset))

      const proceed = async () => {
        const latest = tabById(id)
        // Asked first, the result may have been run again or closed by the time the answer came.
        const entry = pageableEntry(latest, entryId)
        if (!latest || latest.running || !entry) return
        const replace = (result: StatementResult) =>
          patchTab(id, (now) => ({
            results: now.results.map((item) =>
              // Stopped on the way, the page that was on screen stays.
              item.id === entry.id && !(result.kind === 'error' && result.code === 'ER_QUERY_INTERRUPTED')
                ? {
                    id: entry.id,
                    sql: entry.sql,
                    result,
                    find: item.find,
                    // An order made here would only order this page, and pass for an order of them all.
                    views: (item.views ?? 0) + 1,
                    total: seenTotal(result) ?? item.total,
                  }
                : item,
            ),
            // Not the database: a query cannot change it, and the session was put back where it was.
            transaction: result.transaction,
            ...stringReading(result),
            ...commitMode(result),
          }))

        patchTab(id, { running: true, cancelRequested: false, selected: null })
        try {
          const sessionId = await sessionFor(id)
          if (!sessionId) return
          const result = await inResultDatabase(id, sessionId, entry, async () =>
            // Stop may have been pressed while the session was opening. The page on screen then stays.
            tabById(id)?.cancelRequested
              ? null
              : api.sessions.execute(sessionId, entry.sql, { rowLimit: latest.rowLimit, offset: page }),
          )
          if (!result) return
          replace(result)
          if (result.kind === 'error' && result.connectionLost) forgetSession(id, sessionId)
        } catch (error) {
          // The call itself failed, so the session is gone; the next run opens a new one.
          replace({ kind: 'error', message: message(error), durationMs: 0, database: latest.database, transaction: false })
          patchTab(id, { sessionId: null, transaction: false })
        } finally {
          patchTab(id, { running: false, cancelRequested: false })
        }
      }
      // Another page replaces the rows of this result, and unsaved changes to them would go too.
      if (!askBeforeDiscarding(tab, 'page', () => void proceed(), entryId)) await proceed()
    },

    async countRows(id, entryId) {
      const tab = tabById(id)
      const entry = pageableEntry(tab, entryId)
      if (!tab || tab.running || !entry) return undefined
      const note = (patch: Partial<ResultEntry>) =>
        patchTab(id, (latest) => ({
          results: latest.results.map((item) => (item.id === entry.id ? { ...item, ...patch } : item)),
        }))

      patchTab(id, { running: true, counting: true, cancelRequested: false })
      note({ countProblem: undefined })
      let sessionId: string | null = null
      try {
        sessionId = await sessionFor(id)
        if (!sessionId) return undefined
        const counted = await inResultDatabase(id, sessionId, entry, async () => {
          // Stop may have been pressed while the session was opening.
          if (tabById(id)?.cancelRequested) throw Object.assign(new Error(COUNT_STOPPED), { code: 'ER_QUERY_INTERRUPTED' })
          return api.sessions.countRows(sessionId!, entry.sql)
        })
        note({ total: counted.rows })
        patchTab(id, (latest) => (latest.sessionId === sessionId ? { transaction: counted.transaction } : {}))
        return counted.rows
      } catch (error) {
        const stopped = (error as { code?: string }).code === 'ER_QUERY_INTERRUPTED' || tabById(id)?.cancelRequested
        const problem = stopped
          ? COUNT_STOPPED
          : sessionId
            ? await explainFailure(id, sessionId, error, 'Count again to reconnect.')
            : message(error)
        note({ countProblem: problem })
        return undefined
      } finally {
        patchTab(id, { running: false, counting: false, cancelRequested: false })
      }
    },

    async explain(id, statements, options) {
      const tab = tabById(id)
      if (!tab || tab.running || statements.length === 0) return
      const sql = statements.join('\n')
      /** Puts the plan beside the results. Rows on screen, and changes made to them, stay. */
      const show = (result: ExplainedResult, sessionId: string | null) =>
        patchTab(id, (latest) => {
          const kept = latest.results.filter((entry) => !entry.explained)
          return {
            results: [...kept, { id: ++resultCounter, sql, result, explained: true }],
            activeResult: kept.length,
            selected: null,
            database: result.database,
            // A session that was let go has nothing open any more, whatever its last answer said.
            ...(sessionId !== null && latest.sessionId === sessionId ? { transaction: result.transaction } : {}),
            ...stringReading(result),
          }
        })
      const fail = (said: string) =>
        show({ kind: 'error', message: said, durationMs: 0, database: tab.database, transaction: tab.transaction }, null)

      if (statements.length > 1) {
        fail(
          `The selection holds ${statements.length} statements, and a plan is for one. Select one of them, or put ` +
            'the cursor in it and select nothing.',
        )
        return
      }
      // Its parameters are asked for first, as Run asks for them. The history keeps it as it was written.
      const written = checked.get(statements)?.[0]
      if (written === undefined) {
        const ready = await checkFirst(tab, statements, options.analyze ? 'analyze' : 'explain', fail)
        if (ready) await get().explain(id, ready, options)
        return
      }

      patchTab(id, { running: true, cancelRequested: false })
      try {
        const sessionId = await sessionFor(id)
        // Stop may have been pressed while the session was still opening.
        if (!sessionId || tabById(id)?.cancelRequested) return
        const result = await api.sessions.explain(sessionId, sql, options)
        if (result.kind === 'unconfirmed') {
          set({ analyzePrompt: { tabId: id, sql, written, reason: result.reason } })
          return
        }
        if (result.kind === 'error' && result.connectionLost) forgetSession(id, sessionId)
        // Explain Analyze ran the statement, so it goes into the history. A plain Explain ran nothing.
        if (options.analyze) remember(tab, tab.database, written, result, true)
        show(result, sessionId)
      } catch (error) {
        if (options.analyze) remember(tab, tab.database, written, { kind: 'error', durationMs: 0, database: null }, true)
        // The call itself failed, so the session is gone; the next run opens a new one.
        patchTab(id, { sessionId: null, transaction: false })
        show({ kind: 'error', message: message(error), durationMs: 0, database: tab.database, transaction: false }, null)
      } finally {
        patchTab(id, { running: false, cancelRequested: false })
        if (options.analyze) sendHistoryNow()
      }
    },

    answerAnalyze(answer) {
      const prompt = get().analyzePrompt
      set({ analyzePrompt: null })
      if (!prompt || !answer) return
      const analyze = answer === 'measure'
      // Its parameters were filled in before it was asked about, and are not asked for again.
      const statements = [prompt.sql]
      checked.set(statements, [prompt.written])
      void get().explain(prompt.tabId, statements, { analyze, confirmed: analyze })
    },

    async applyView(id, view) {
      const typed = { where: view.where.trim(), orderBy: view.orderBy.trim() }
      await openView(id, async (_sessionId, tab) => ({
        view: typed,
        sorted: tab.sorted?.orderBy === typed.orderBy ? tab.sorted : null,
      }))
    },

    async changeView(id, change) {
      await openView(id, async (sessionId, tab) => {
        const view = await api.sessions.changeView(sessionId, tab.view, change)
        if (change.kind !== 'sort') return { view, sorted: tab.sorted?.orderBy === view.orderBy ? tab.sorted : null }
        const column = change.column.source?.column
        const sorted = change.direction && column ? { column, direction: change.direction, orderBy: view.orderBy } : null
        return { view, sorted }
      })
    },

    setFind(id, text) {
      patchTab(id, (tab) => ({
        results: tab.results.map((entry, index) =>
          index === tab.activeResult ? { ...entry, find: text || undefined } : entry,
        ),
      }))
    },

    setOrder(id, order) {
      patchTab(id, (tab) => ({
        results: tab.results.map((entry, index) =>
          index === tab.activeResult ? { ...entry, order: order ?? undefined } : entry,
        ),
      }))
    },

    stageCell(id, { row, col }, value) {
      if (readOnlyTab(id)) return
      restage(id, (staged, entry) => {
        if (entry.result.kind !== 'rows') return staged
        const { editing, rows } = entry.result
        if (!editing?.editable.includes(col)) return staged
        if (value === null && !editing.nullable.includes(col)) return staged
        if (row >= rows.length) {
          // A new row has nothing stored to compare with: whatever is typed is its value.
          const at = row - rows.length
          if (!staged.added[at]) return staged
          const added = staged.added.map((item, index) =>
            index === at ? { ...item, cells: { ...item.cells, [col]: value } } : item,
          )
          return { ...staged, added }
        }
        const stored = rows[row]?.[col]
        if (stored === undefined) return staged

        const cells = { ...staged.cells, [row]: { ...staged.cells[row] } }
        // Typing a cell back to what it holds takes the change away.
        if (sameAsStored(stored, value)) delete cells[row][col]
        else cells[row][col] = value
        if (Object.keys(cells[row]).length === 0) delete cells[row]
        return { ...staged, cells }
      })
    },

    revertCell(id, { row, col }) {
      restage(id, (staged, entry) => {
        const stored = entry.result.kind === 'rows' ? entry.result.rows.length : 0
        if (row >= stored) {
          // In a new row, taking a value back leaves the cell not set.
          const at = row - stored
          if (staged.added[at]?.cells[col] === undefined) return staged
          const added = staged.added.map((item, index) => {
            if (index !== at) return item
            const cells = { ...item.cells }
            delete cells[col]
            return { ...item, cells }
          })
          return { ...staged, added }
        }
        if (staged.cells[row]?.[col] === undefined) return staged
        const cells = { ...staged.cells, [row]: { ...staged.cells[row] } }
        delete cells[row][col]
        if (Object.keys(cells[row]).length === 0) delete cells[row]
        return { ...staged, cells }
      })
    },

    setRowDeleted(id, row, deleted) {
      // Taking a mark off changes nothing in the database, and stays possible.
      if (deleted && readOnlyTab(id)) return
      restage(id, (staged, entry) => {
        if (entry.result.kind !== 'rows' || row < 0) return staged
        if (row >= entry.result.rows.length) {
          // A new row is not in the database, so there is nothing to mark: it just goes.
          const at = row - entry.result.rows.length
          return deleted ? { ...staged, added: staged.added.filter((_, index) => index !== at) } : staged
        }
        const marked = { ...staged.deleted }
        if (deleted) marked[row] = true
        else delete marked[row]
        return { ...staged, deleted: marked }
      })
    },

    addRow(id) {
      appendRow(id, {})
    },

    duplicateRow(id, row) {
      const tab = tabById(id)
      const entry = tab?.results[tab.activeResult]
      if (!tab || entry?.result.kind !== 'rows' || !entry.result.editing?.adding) return
      const { editing, rows } = entry.result
      const staged = entry.staged
      const cells: Record<number, string | null> = {}
      for (const column of editing.editable) {
        // A copy of a generated number would collide with the row it was copied from.
        if (editing.adding!.auto.includes(column)) continue
        if (row >= rows.length) {
          const given = staged?.added[row - rows.length]?.cells[column]
          if (given !== undefined) cells[column] = given
          continue
        }
        // The copy holds what the row shows, so an edit that is not saved yet goes with it.
        const change = staged?.deleted[row] ? undefined : staged?.cells[row]?.[column]
        const value = change !== undefined ? change : rows[row]?.[column]
        if (value === undefined || (typeof value === 'object' && value !== null)) continue
        cells[column] = value === null ? null : String(value)
      }
      appendRow(id, cells, tab.selected?.col)
    },

    discardChanges(id) {
      restage(id, () => undefined)
    },

    async planSave(id) {
      const tab = tabById(id)
      const entry = tab?.results[tab.activeResult]
      if (!tab || entry?.result.kind !== 'rows' || !entry.result.editing || !entry.staged) {
        throw new Error('There are no changes to save.')
      }
      if (readOnlyTab(id)) throw new Error(READ_ONLY_NOTE)
      const { columns, editing, rows } = entry.result
      // Taken now, before anything is waited for. The grid can still be changed meanwhile, and
      // whoever gets the statements has to be able to tell that they are for these changes.
      const { staged } = entry
      const changes = rowChanges(rows, editing.key, staged)
      const sessionId = await sessionFor(id)
      if (!sessionId) throw new Error('This tab was closed.')
      try {
        const statements = await api.sessions.planEdits(sessionId, { columns, editing, changes })
        return { entryId: entry.id, staged, statements }
      } catch (error) {
        throw new Error(await explainFailure(id, sessionId, error, 'Save again to reconnect.'))
      }
    },

    async rowsAsSql(id, request) {
      const sessionId = await sessionFor(id)
      if (!sessionId) throw new Error('This tab was closed.')
      try {
        return await api.sessions.rowsAsSql(sessionId, request)
      } catch (error) {
        throw new Error(await explainFailure(id, sessionId, error, 'Try again to reconnect.'))
      }
    },

    async save(id, plan) {
      const { statements } = plan
      const tab = tabById(id)
      const entry = tab?.results[tab.activeResult]
      if (!tab || !entry || tab.running) {
        return { ok: false, message: 'Wait for the running statement to finish, then save again.', durationMs: 0 }
      }
      if (readOnlyTab(id)) return { ok: false, message: READ_ONLY_NOTE, code: 'READ_ONLY', durationMs: 0 }
      // Saving clears what is staged. Statements worked out from other changes would leave some
      // of it unwritten and cleared all the same.
      if (entry.id !== plan.entryId || entry.staged !== plan.staged) {
        return {
          ok: false,
          message: 'These statements were not planned for the changes that are on screen now. Close this and save again.',
          durationMs: 0,
        }
      }
      const replaceEntry = (patch: Partial<ResultEntry>) =>
        patchTab(id, (latest) => ({
          results: latest.results.map((item) => (item.id === entry.id ? { ...item, ...patch } : item)),
        }))

      patchTab(id, { running: true, cancelRequested: false, transactionNote: null })
      try {
        const sessionId = await sessionFor(id)
        if (!sessionId) return { ok: false, message: 'This tab was closed.', durationMs: 0 }
        const outcome = await api.sessions.applyEdits(sessionId, statements)
        if (!outcome.ok) {
          if (outcome.connectionLost) forgetSession(id, sessionId)
          // A failure can take the transaction the save ran inside with it, as a deadlock does.
          const { transaction } = outcome
          if (transaction !== undefined) {
            patchTab(id, (latest) => (latest.sessionId === sessionId ? { transaction } : {}))
          }
          return outcome
        }

        // The changes are in the database now, whatever happens to the reload below. Saved into the
        // transaction the tab has open, they are not committed, and stay or go with it.
        patchTab(id, (latest) => ({
          results: latest.results.map((item) =>
            item.id === entry.id
              ? {
                  ...item,
                  staged: undefined,
                  saved: countChanges(entry.staged),
                  outside: undefined,
                  uncommitted: outcome.uncommitted ? true : undefined,
                  rolledBack: undefined,
                }
              : item,
          ),
          ...(outcome.uncommitted && latest.sessionId === sessionId ? { transaction: true } : {}),
        }))
        // Read the rows again instead of trusting what was typed: the stored value is what
        // the server made of it, and a trigger or a default may have changed more.
        // The same page again.
        const offset = entry.result.kind === 'rows' ? entry.result.offset : undefined
        const result = await inResultDatabase(id, sessionId, entry, () =>
          api.sessions.execute(sessionId, entry.sql, { rowLimit: tab.rowLimit, offset }),
        )
        if (result.kind === 'error' && result.connectionLost) forgetSession(id, sessionId)
        // The new rows were the last statements, in the order they were added.
        const added = entry.staged?.added ?? []
        const ids = added.map((_, index) => outcome.insertIds?.[statements.length - added.length + index] ?? null)
        const outside = entry.result.kind === 'rows' ? rowsOutside(entry.result, added, ids, result) : 0
        // A count from before may be wrong now: rows were added or deleted, or an edited cell took a row
        // out of what the query keeps, or into it. It is counted again when asked.
        replaceEntry({ result, outside: outside || undefined, total: seenTotal(result), countProblem: undefined })
        // Not the database: the rows are read by a query, which cannot change it, and the session was put back where it was.
        patchTab(id, (latest) => ({
          ...(latest.sessionId === sessionId ? { transaction: result.transaction, ...commitMode(result) } : {}),
          ...stringReading(result),
        }))
        return outcome
      } catch (error) {
        // The call itself failed, so the session is gone; the next run opens a new one.
        patchTab(id, { sessionId: null, transaction: false })
        if (tabById(id)?.results.find((item) => item.id === entry.id)?.staged) {
          return { ok: false, message: message(error), durationMs: 0 }
        }
        // Saved, but the rows could not be read back. Say so where the rows were.
        replaceEntry({
          result: { kind: 'error', message: message(error), durationMs: 0, database: tab.database, transaction: false },
        })
        return { ok: true, durationMs: 0 }
      } finally {
        patchTab(id, { running: false, cancelRequested: false })
      }
    },

    async setCommitMode(id, manual) {
      const tab = tabById(id)
      if (!tab || tab.running || tab.autocommit === !manual) return
      if (manual && readOnlyTab(id)) return
      // Turning auto-commit on would commit what is open. The driver refuses it too, in case this is not current.
      if (!manual && tab.transaction) return
      // A tab without a session opens its next one in the mode asked for.
      if (!tab.sessionId) return patchTab(id, { autocommit: !manual, transactionNote: null })
      const { sessionId } = tab
      patchTab(id, { running: true, cancelRequested: false, transactionNote: null })
      try {
        const result = await api.sessions.transaction(sessionId, manual ? 'manual' : 'autocommit')
        if (result.kind === 'error' && result.connectionLost) {
          // The next session opens in the mode asked for, and what was open is gone with this one.
          forgetSession(id, sessionId)
          patchTab(id, { autocommit: !manual, transactionNote: { text: CONNECTION_LOST, failed: true } })
          return
        }
        patchTab(id, (latest) =>
          latest.sessionId === sessionId
            ? {
                transaction: result.transaction,
                autocommit: result.autocommit ?? (result.kind === 'error' ? latest.autocommit : !manual),
                transactionNote: result.kind === 'error' ? { text: result.message, failed: true } : null,
              }
            : {},
        )
      } catch {
        // The call itself failed, so the session is gone. The next one opens in the mode asked for.
        patchTab(id, { sessionId: null, transaction: false, autocommit: !manual })
      } finally {
        patchTab(id, { running: false, cancelRequested: false })
      }
    },

    async endTransaction(id, how) {
      const tab = tabById(id)
      if (!tab?.sessionId || tab.running || !tab.transaction) return
      const { sessionId } = tab
      const done = how === 'commit' ? 'Committed' : 'Rolled back'
      const failed = how === 'commit' ? 'The commit failed.' : 'The rollback failed.'
      /** The tab's results with the saves that went into the transaction no longer waiting on it. */
      const settled = (results: ResultEntry[], kept: boolean) =>
        results.map((entry) =>
          entry.uncommitted ? { ...entry, uncommitted: undefined, ...(kept ? {} : { saved: undefined }) } : entry,
        )
      patchTab(id, { running: true, cancelRequested: false, transactionNote: null })
      try {
        const result = await api.sessions.transaction(sessionId, how)
        if (result.kind === 'error' && result.connectionLost) {
          // A commit the server never answered may or may not have been made. A rollback was: the server
          // rolls back what a connection leaves open when it ends. Said of the saves before the session
          // is let go, which would take them for rolled back.
          const unknown = how === 'commit'
          if (unknown) patchTab(id, (latest) => ({ results: settled(latest.results, false) }))
          forgetSession(id, sessionId)
          patchTab(id, {
            transactionNote: {
              text: unknown
                ? `${CONNECTION_LOST} It is not known whether the commit was made. Run a statement to see what the tables hold now.`
                : `${CONNECTION_LOST} The server rolls back what a connection leaves open.`,
              failed: true,
            },
          })
          return
        }
        if (result.kind === 'error') {
          patchTab(id, (latest) =>
            latest.sessionId === sessionId
              ? {
                  transaction: result.transaction,
                  ...commitMode(result),
                  transactionNote: { text: `${failed} ${result.message}`, failed: true },
                }
              : {},
          )
          return
        }
        patchTab(id, (latest) =>
          latest.sessionId === sessionId
            ? {
                // Committed, the saves stay. Rolled back, they went, and `afterTransaction` marks them so.
                ...(how === 'commit' ? { results: settled(latest.results, true) } : {}),
                transaction: result.transaction,
                ...commitMode(result),
                transactionNote: { text: done, failed: false },
              }
            : {},
        )
      } catch (error) {
        // The call itself failed, so the session is gone; the next run opens a new one. Whether a commit
        // was made then is not known.
        patchTab(id, (latest) => ({
          ...(how === 'commit' ? { results: settled(latest.results, false) } : {}),
          sessionId: null,
          transaction: false,
          transactionNote: { text: `${failed} ${message(error)}`, failed: true },
        }))
      } finally {
        patchTab(id, { running: false, cancelRequested: false })
      }
    },

    answerDiscard(discard) {
      const prompt = get().discardPrompt
      const proceed = afterDiscard
      afterDiscard = null
      set({ discardPrompt: null })
      if (!prompt || !discard) return
      dropChanges(prompt.tabId, prompt.entryId)
      proceed?.()
    },

    setDialog(dialog) {
      set({ dialog })
    },

    setInspectorOpen(open) {
      set({ inspectorOpen: open })
    },

    setSchemaDialog(dialog) {
      set({ schemaDialog: dialog })
    },

    describeTable(connectionId, table) {
      return onTreeSession(connectionId, (sessionId) => api.sessions.describeTable(sessionId, table))
    },

    planSchemaChange(connectionId, change) {
      return onTreeSession(connectionId, (sessionId) => api.sessions.planSchemaChange(sessionId, change))
    },

    importWarnings(connectionId, table) {
      return onTreeSession(connectionId, (sessionId) => api.sessions.importWarnings(sessionId, table))
    },

    async applySchemaChange(connectionId, database, statements) {
      if (readOnlyIn(get().connections, connectionId)) return { ok: false, message: READ_ONLY_NOTE, done: 0 }
      let sessionId: string | null = null
      let done = 0
      try {
        // A session of its own: a change to a large table can take a while, or wait for a lock,
        // and the tree and the tabs should not wait with it.
        sessionId = (await api.sessions.open(connectionId, database)).sessionId
        schemaSession = sessionId
        for (const sql of statements) {
          const result = await api.sessions.execute(sessionId, sql, { rowLimit: 1 })
          if (result.kind === 'error') {
            return {
              ok: false,
              message: result.message,
              code: result.code,
              done,
              ...(result.connectionLost ? { connectionLost: true } : {}),
            }
          }
          done += 1
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, message: message(error), done }
      } finally {
        schemaSession = null
        if (sessionId) void api.sessions.close(sessionId).catch(() => {})
        // Whatever came of it, the tree shows what the database holds now.
        void get().loadSchema(connectionId, database, true)
      }
    },

    async cancelSchemaChange() {
      if (schemaSession) await api.sessions.cancel(schemaSession).catch(() => {})
    },
  }
})

/**
 * True when nothing is to change the database through this connection. Ask it
 * before offering anything that would, and say `READ_ONLY_NOTE` where it would
 * have been. Its sessions are read-only too, so the server refuses what is missed.
 */
export function isReadOnly(connectionId: string | null | undefined): boolean {
  return readOnlyIn(useStore.getState().connections, connectionId)
}

/** `isReadOnly`, for a component that is to change when the connection does. */
export function useReadOnly(connectionId: string | null | undefined): boolean {
  return useStore((state) => readOnlyIn(state.connections, connectionId))
}

/** The connection whose color tints the window. */
export function useActiveConnection(): SavedConnection | undefined {
  return useStore((state) => {
    const tab = state.tabs.find((t) => t.id === state.activeTabId)
    const id = tab?.connectionId ?? state.focusedConnectionId
    return state.connections.find((connection) => connection.id === id)
  })
}

/**
 * How the session a tab runs on reads a backslash in a string: as the tab's own
 * session last said, else as the connection's first session did, else the way
 * MySQL reads one unless it is told otherwise.
 */
export function readsBackslashAsEscape(tabId: string): boolean {
  return knownBackslashReading(tabId) ?? true
}

/** The same, but null when no session on the tab's connection has said yet. */
export function knownBackslashReading(tabId: string): boolean | null {
  const state = useStore.getState()
  const tab = state.tabs.find((each) => each.id === tabId)
  if (!tab) return null
  return (tab.sessionId ? tab.backslashEscapes : null) ?? state.live[tab.connectionId]?.backslashEscapes ?? null
}

export function useActiveTab(): Tab | undefined {
  return useStore((state) => state.tabs.find((tab) => tab.id === state.activeTabId))
}
