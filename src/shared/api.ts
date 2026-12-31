/**
 * The API the renderer sees as `window.api`. The preload script implements it
 * by forwarding each call to the main process.
 */
import type {
  DatabaseInfo,
  DriverId,
  EditRequest,
  ExecuteOptions,
  ProgramRef,
  ProgramScript,
  ExplainOptions,
  ExplainResult,
  ImportOutcome,
  ImportRows,
  ParameterValue,
  RowCount,
  RowsAsSql,
  SaveResult,
  SchemaChange,
  SchemaPlan,
  StatementCheck,
  StatementResult,
  TableDesign,
  TableRef,
  TableView,
  TlsMode,
  TransactionStep,
  ViewChange,
} from './driver'

/** Hue (0-360) that tints the workspace while this connection is active. */
export type ConnectionHue = number

/** A saved connection as the UI sees it. The password never leaves the main process. */
export interface SavedConnection {
  id: string
  name: string
  driver: DriverId
  host: string
  port: number
  user: string
  database: string
  tls: TlsMode
  /** The certificate authorities to trust when the server is verified, as PEM text. Empty for the public ones. */
  ca: string
  hue: ConnectionHue
  hasPassword: boolean
  /** Whether the statements run on this connection go into its history. */
  keepHistory: boolean
  /**
   * True when nothing is to change the database through this connection. Its
   * sessions are opened read-only, so the server refuses what writes, and the
   * app offers nothing that would.
   */
  readOnly: boolean
}

export interface ConnectionInput {
  /** Omit to create a new connection. */
  id?: string
  name: string
  driver: DriverId
  host: string
  port: number
  user: string
  /** `undefined` keeps the stored password when editing. */
  password?: string
  database: string
  tls: TlsMode
  /** As in `SavedConnection`. Left out, it is empty. */
  ca?: string
  hue: ConnectionHue
  /** As in `SavedConnection`. Left out, a new connection keeps a history and one that was saved stays as it was. */
  keepHistory?: boolean
  /** As in `SavedConnection`. Left out, a new connection can write and one that was saved stays as it was. */
  readOnly?: boolean
}

/** A certificate file that was chosen, or why it cannot be used. Null when no file was chosen. */
export type ChosenCertificate = { name: string; ca: string } | { problem: string } | null

export type TestResult = { ok: true; serverVersion: string } | { ok: false; message: string }

export interface SessionInfo {
  sessionId: string
  serverVersion: string
  database: string | null
  /** Whether the session reads a backslash in a string as an escape. See `DriverSession.backslashEscapes`. */
  backslashEscapes: boolean
}

export type ThemeMode = 'system' | 'light' | 'dark'

/** The colors that are used of an Omarchy theme. */
export type OmarchyColor = 'background' | 'foreground' | 'green' | 'yellow' | 'orange' | 'blue' | 'magenta'

/** The look of the desktop on Omarchy, the Linux desktop, which the app takes on when it matches the system. */
export interface OmarchyTheme {
  mode: 'light' | 'dark'
  /** Each as `#rrggbb`. */
  colors: Record<OmarchyColor, string>
  /** How round the corners of windows are, in pixels. */
  radius: number
  /** The name of the monospace font, when it is known. */
  font: string | null
}

/** The colors the window itself is drawn with, around and behind the page. */
export interface WindowColors {
  window: string
  titleBar: string
  /** The window buttons, where the title bar has them. */
  symbols: string
}

/**
 * A query tab as it is kept while the app is closed: what it was set to run, without its results.
 * Nor the values given for its parameters, which are kept in memory only.
 */
export interface KeptTab {
  id: string
  connectionId: string
  title: string
  database: string | null
  sql: string
  /** How many rows a statement shows at most. Absent for a tab kept before it was. */
  rowLimit?: number
}

/** The query tabs that were open, in order, and the one that was showing. */
export interface KeptTabs {
  tabs: KeptTab[]
  activeTabId: string | null
}

/** A statement that was run in a query tab, as it goes into its connection's history. What it returned never does. */
export interface RanStatement {
  connectionId: string
  /** The database it ran in. */
  database: string | null
  /** As it was written, with its parameters such as `${customer}`. The values it ran with are never kept. */
  sql: string
  durationMs: number
  failed: boolean
  /** True when Explain Analyze ran it, to measure it. A plain Explain runs nothing and is not kept. */
  explainAnalyze?: boolean
}

/** A statement in a connection's history. */
export interface HistoryEntry extends RanStatement {
  id: number
  /** When it last ran, in milliseconds since 1970. */
  ranAt: number
  explainAnalyze: boolean
}

/** The newest statements in a history that match a search, and how many match in all. */
export interface HistoryPage {
  entries: HistoryEntry[]
  total: number
}

/** A release that is newer than the app that is running. */
export interface AvailableUpdate {
  /** Its version, such as `0.3.0`. */
  version: string
  /** The opening lines of its release notes, as plain text. Empty when it has none. */
  summary: string
  /** When it came out, as an ISO date. */
  publishedAt: string | null
  /** The page that describes it. */
  releaseUrl: string
  /**
   * The installer for this system, when the release has one. `size` is in bytes, and
   * `checksums` is the release's list of SHA-256 sums, when it has one.
   */
  download: { name: string; url: string; size: number; checksums: string | null } | null
  /**
   * True when the app can download this release and install it by itself. Otherwise
   * the installer is handed to the browser, as on macOS until the app is signed.
   */
  installable: boolean
}

/** A kind of file the windows for saving and opening files offer, such as `{ name: 'CSV', extensions: ['csv'] }`. */
export interface FileKind {
  name: string
  /** Without the dot. */
  extensions: string[]
}

/** What the window that asks where to save a file shows. */
export interface SaveFileRequest {
  /** The window's title, such as `Export rows as CSV`. */
  title: string
  /** The name offered for the file, with its extension. */
  name: string
  /** The kinds of file it offers to save as, the one meant first. Every file is offered after them. */
  kinds: FileKind[]
}

/** What the window that asks for a file to open shows. */
export interface OpenFileRequest {
  /** The window's title, such as `Import a CSV file`. */
  title: string
  /** The kinds of file it offers, the one meant first. Every file is offered after them. */
  kinds: FileKind[]
}

/** A file the person chose, read whole. */
export interface OpenedFile {
  path: string
  /** Without its folder. */
  name: string
  /** Everything it holds. What the bytes mean, such as the encoding of its text, is for the reader to work out. */
  bytes: Uint8Array
}

/** A file that was written where the person chose. */
export interface SavedFile {
  /** In full, to ask for it to be shown later. */
  path: string
  /** Without its folder. */
  name: string
  bytes: number
}

/** The answer to "is there a newer version?". `current` is the version that is running. */
export type UpdateCheck =
  | { status: 'current'; current: string }
  | { status: 'available'; current: string; update: AvailableUpdate }
  | { status: 'failed'; current: string; message: string }

/** How far the app has got with downloading a new version. `received` and `total` are bytes. */
export type UpdateDownload =
  | { state: 'none' }
  | { state: 'downloading'; version: string; received: number; total: number }
  /** Downloaded and checked. It is installed when the app restarts or closes. */
  | { state: 'ready'; version: string }
  | { state: 'failed'; version: string; message: string }

export interface AppApi {
  platform: 'win32' | 'darwin' | 'linux' | string
  connections: {
    list(): Promise<SavedConnection[]>
    save(input: ConnectionInput): Promise<SavedConnection>
    remove(id: string): Promise<void>
    test(input: ConnectionInput): Promise<TestResult>
    /** False when the system has nothing to encrypt a password with. One is then held only until the app closes. */
    keepsPasswords(): Promise<boolean>
    /** Asks for a file of certificate authorities and reads the certificates in it. */
    chooseCertificate(): Promise<ChosenCertificate>
  }
  sessions: {
    open(connectionId: string, database?: string): Promise<SessionInfo>
    /** Ends the session. A statement it is running is stopped first. */
    close(sessionId: string): Promise<void>
    /** False once the session's connection has failed. A new one has to be opened to carry on. */
    usable(sessionId: string): Promise<boolean>
    listDatabases(sessionId: string): Promise<string[]>
    describeDatabase(sessionId: string, database: string): Promise<DatabaseInfo>
    setDatabase(sessionId: string, database: string): Promise<void>
    execute(sessionId: string, sql: string, options: ExecuteOptions): Promise<StatementResult>
    /** How many rows a statement whose result is `pageable` returns with no row limit. Runs it again; `cancel` stops it. */
    countRows(sessionId: string, sql: string): Promise<RowCount>
    /** How the database would run one statement, or with `analyze` how it ran it. `cancel` stops it. */
    explain(sessionId: string, sql: string, options: ExplainOptions): Promise<ExplainResult>
    cancel(sessionId: string): Promise<void>
    /** The statement that shows a table's rows, or the rows a view keeps, written by the driver. */
    tableQuery(sessionId: string, table: TableRef, view?: TableView): Promise<string>
    /** A view after one change asked for in the grid, with the name and value written by the driver. Nothing is run. */
    changeView(sessionId: string, view: TableView, change: ViewChange): Promise<TableView>
    /** The statements that would make these changes. Nothing is run. */
    planEdits(sessionId: string, request: EditRequest): Promise<string[]>
    /** Runs planned statements in one transaction that commits only if each changes exactly one row. */
    applyEdits(sessionId: string, statements: string[]): Promise<SaveResult>
    /** Commits or rolls back the session's transaction, or sets whether it commits each statement by itself. */
    transaction(sessionId: string, step: TransactionStep): Promise<StatementResult>
    /** Rows written out as SQL for a person to copy, by the driver. Nothing is run. */
    rowsAsSql(sessionId: string, request: RowsAsSql): Promise<string>
    /** A table's columns, indexes and foreign keys as it declares them. */
    describeTable(sessionId: string, table: TableRef): Promise<TableDesign>
    /** The statements that would make a change to a table, with what they lose. Nothing is run. */
    planSchemaChange(sessionId: string, change: SchemaChange): Promise<SchemaPlan>
    /** The statements that make a procedure, function, trigger or event again as it is, to be changed in a tab. Nothing is run. */
    programSource(sessionId: string, program: ProgramRef): Promise<ProgramScript>
    /** The statements that run a procedure or a function, with a placeholder for each value. Nothing is run. */
    programCall(sessionId: string, program: ProgramRef): Promise<ProgramScript>
    /** Adds rows read from a file to a table, in the transaction the session has open. `cancel` stops it. */
    importRows(sessionId: string, request: ImportRows): Promise<ImportOutcome>
    /** What importing into a table cannot promise, such as taking rows back. Changes nothing. */
    importWarnings(sessionId: string, table: TableRef): Promise<string[]>
  }
  /** What a driver can say without a connection. */
  drivers: {
    /** What the app asks about before it runs each statement. Nothing is run, and nothing is connected to. */
    checkStatements(driver: DriverId, statements: string[]): Promise<StatementCheck[]>
    /** The names of the parameters statements ask for, such as `${customer}`, each once, in order. */
    findParameters(driver: DriverId, statements: string[], backslashEscapes: boolean): Promise<string[]>
    /** The statements with their parameters replaced by these values. Nothing is run. */
    fillParameters(
      driver: DriverId,
      statements: string[],
      values: Record<string, ParameterValue>,
      backslashEscapes: boolean,
    ): Promise<string[]>
  }
  updates: {
    /** The version that is running. */
    current(): Promise<string>
    /** Asks GitHub for the latest release. Sends nothing else, and never rejects. */
    check(): Promise<UpdateCheck>
    /**
     * Downloads the release the last check found, when it is installable, and checks
     * it against the release's checksums. Resolves once that is done, has failed or
     * was called off, and never rejects.
     */
    download(): Promise<UpdateDownload>
    /** Calls off a download that is under way. */
    cancelDownload(): Promise<void>
    /** How far the download has got. */
    downloadState(): Promise<UpdateDownload>
    /** Closes the app, installs the downloaded version and starts it. */
    restart(): Promise<UpdateDownload>
  }
  window: {
    /** Keeps native window chrome in step with the app theme. */
    setTheme(mode: ThemeMode, colors: WindowColors): Promise<void>
  }
  /** The desktop the app runs on. Known before the first frame is drawn, so that it is drawn in the right colors. */
  desktop: {
    /** Its theme when the page was loaded. Null anywhere but on Omarchy. */
    omarchy: OmarchyTheme | null
    /** Calls `listener` whenever that theme changes. */
    onOmarchyChange(listener: (theme: OmarchyTheme) => void): void
  }
  tabs: {
    /** The query tabs that were open when the app last closed. */
    load(): Promise<KeptTabs>
    /** Keeps these tabs for the next time the app starts, in place of those kept before. */
    keep(tabs: KeptTabs): Promise<void>
  }
  history: {
    /**
     * Puts statements that ran into their connections' history, except where a connection keeps none,
     * and except a statement that carries a password, as its driver reads it.
     */
    record(statements: RanStatement[]): Promise<void>
    /**
     * A connection's history, newest first: at most `limit` statements, those holding
     * every word of `search` when it has any.
     */
    list(connectionId: string, search: string, limit: number): Promise<HistoryPage>
    /** Takes one statement out of its history. */
    remove(id: number): Promise<void>
    /** Empties a connection's history. */
    clear(connectionId: string): Promise<void>
  }
  /** Files the person chooses. Nothing is read or written anywhere else. */
  files: {
    /**
     * Asks where to save a file, and writes `text` there as UTF-8, whole or not
     * at all. Null when no place was chosen. Rejects, saying why, when it cannot be written.
     */
    saveText(request: SaveFileRequest, text: string): Promise<SavedFile | null>
    /** Shows a file saved with `saveText` in the system's file manager. */
    show(path: string): Promise<void>
    /**
     * Asks for a file to open, and reads it whole. Null when none was chosen.
     * Rejects, saying why, for a file that cannot be read or is too large to read whole.
     */
    open(request: OpenFileRequest): Promise<OpenedFile | null>
  }
}

/** Every call crosses IPC wrapped in this envelope so errors arrive intact. */
export type IpcEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { message: string; code?: string } }

/** The groups of the API that are calls and nothing else. `platform` and `desktop` are made by the preload script. */
export type ApiCalls = Omit<AppApi, 'platform' | 'desktop'>

/** Answers at once with the theme on Omarchy, and carries each change to it. */
export const OMARCHY_CHANNEL = 'desktop:omarchy'

/** `connections.list` -> `"connections:list"` */
export type ApiChannel = {
  [G in keyof ApiCalls]: { [M in keyof ApiCalls[G]]: `${G & string}:${M & string}` }[keyof ApiCalls[G]]
}[keyof ApiCalls]

export const API_CHANNELS = [
  'connections:list',
  'connections:save',
  'connections:remove',
  'connections:test',
  'connections:keepsPasswords',
  'connections:chooseCertificate',
  'sessions:open',
  'sessions:close',
  'sessions:usable',
  'sessions:listDatabases',
  'sessions:describeDatabase',
  'sessions:setDatabase',
  'sessions:execute',
  'sessions:countRows',
  'sessions:explain',
  'sessions:cancel',
  'sessions:tableQuery',
  'sessions:changeView',
  'sessions:planEdits',
  'sessions:applyEdits',
  'sessions:transaction',
  'sessions:rowsAsSql',
  'sessions:describeTable',
  'sessions:planSchemaChange',
  'sessions:programSource',
  'sessions:programCall',
  'sessions:importRows',
  'sessions:importWarnings',
  'drivers:checkStatements',
  'drivers:findParameters',
  'drivers:fillParameters',
  'updates:current',
  'updates:check',
  'updates:download',
  'updates:cancelDownload',
  'updates:downloadState',
  'updates:restart',
  'window:setTheme',
  'tabs:load',
  'tabs:keep',
  'history:record',
  'history:list',
  'history:remove',
  'history:clear',
  'files:saveText',
  'files:show',
  'files:open',
] as const satisfies readonly ApiChannel[]
