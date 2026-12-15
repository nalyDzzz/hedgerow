/**
 * The contract every database driver implements.
 *
 * Drivers run in a separate utility process and must not import Electron or
 * anything from the UI. Everything that crosses this boundary has to survive
 * structured clone, so results are plain data: no Dates, Buffers or classes.
 *
 * To add a database: add its id to `DriverId` and `DRIVER_INFO` below, implement
 * `Driver` in `src/drivers/<id>/`, and register it in `src/drivers/index.ts`.
 */

export type DriverId = 'mysql'

/** What the UI needs to know about a driver to offer its kind of table for editing. */
export interface DesignHints {
  /** Column types to offer, as they would be typed. Any other type can still be typed. */
  types: string[]
  /** The type a new column starts with. */
  columnType: string
  /** The type the numbered key of a new table starts with. */
  keyType: string
  /** The kinds of index a table can have besides its primary key, most common first. */
  indexKinds: Exclude<IndexKind, 'primary'>[]
  /** What a foreign key can do when the row it points at is deleted or its key changes. The first is the default. */
  referenceActions: ReferenceAction[]
}

/** What the UI needs to know about each driver without loading it. */
export const DRIVER_INFO: Record<DriverId, { label: string; defaultPort: number; design: DesignHints }> = {
  mysql: {
    label: 'MySQL',
    defaultPort: 3306,
    design: {
      types: [
        'int',
        'bigint',
        'int unsigned',
        'bigint unsigned',
        'smallint',
        'tinyint',
        'tinyint(1)',
        'decimal(10,2)',
        'double',
        'float',
        'varchar(255)',
        'char(36)',
        'text',
        'mediumtext',
        'longtext',
        'json',
        'date',
        'datetime',
        'datetime(6)',
        'timestamp',
        'time',
        'year',
        "enum('a','b')",
        'binary(16)',
        'varbinary(255)',
        'blob',
        'longblob',
      ],
      columnType: 'varchar(255)',
      keyType: 'int unsigned',
      indexKinds: ['index', 'unique', 'fulltext', 'spatial'],
      referenceActions: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'],
    },
  },
}

/**
 * How a connection is protected on the way. `required` encrypts it but takes
 * the server's word for who it is. `verify` also has the server prove it: its
 * certificate has to be signed by a trusted authority and be made out to the
 * host that was asked for.
 */
export type TlsMode = 'disabled' | 'required' | 'verify'

export interface ConnectionParams {
  host: string
  port: number
  user: string
  password: string
  /** Database selected when the session opens. Optional. */
  database?: string
  tls: TlsMode
  /**
   * Certificates of the authorities to trust under `verify`, as PEM text, for a
   * server whose certificate does not come from a public one. Absent to trust the public ones.
   */
  ca?: string
  /**
   * True to open the session so that it cannot change the database. The server
   * is asked to refuse whatever writes, as far as it can, and the driver refuses
   * what would get around that, such as a statement that turns it off. A session
   * that cannot be made read-only is not opened at all.
   */
  readOnly?: boolean
}

/** A binary value is summarised instead of shipped whole. */
export interface BinaryCell {
  type: 'binary'
  bytes: number
  /** Hex of the first bytes, for display. */
  preview: string
}

/**
 * A single value in a result. Numbers that do not fit a double (large BIGINT,
 * DECIMAL) arrive as strings so no precision is lost. Dates arrive as the
 * exact text the server sent, with no timezone conversion.
 */
export type CellValue = string | number | null | BinaryCell

export type ColumnKind = 'number' | 'text' | 'json' | 'datetime' | 'binary' | 'other'

/** A table or view named in full, so it means the same whichever database a session has selected. */
export interface TableRef {
  database: string
  table: string
}

export interface ResultColumn {
  name: string
  /** Type name for display, e.g. `VARCHAR`, `BIGINT`, `JSON`. */
  dbType: string
  kind: ColumnKind
  /** Source table, when the server reports one. This is the name the query used, which may be an alias. */
  table?: string
  primaryKey: boolean
  /** False when the server says this column never holds NULL. */
  nullable: boolean
  /**
   * The stored column this one shows, when the server says it is a plain column
   * of a table. Absent for expressions, literals and aggregates.
   */
  source?: TableRef & { column: string }
}

/**
 * What the UI needs to know to start a new row. Indexes point into the result's
 * columns, and all of them are editable columns.
 */
export interface RowAdding {
  /**
   * Columns the table gives no default and that do not accept NULL, so a new
   * row is expected to give them a value. This is a hint to show, not a rule to
   * enforce: a trigger may fill one in, and only the server knows.
   */
  required: number[]
  /** Columns the database numbers by itself when a new row leaves them out. */
  auto: number[]
}

/**
 * How the rows of a result can be changed. A driver offers this only when it can
 * find each row again: the rows all come from one table, and the result includes
 * a primary key or unique key of that table. Indexes point into the result's columns.
 */
export interface ResultEditing {
  table: TableRef
  /** The columns that together identify one row. */
  key: number[]
  /** The columns whose values can be changed. */
  editable: number[]
  /** Of those, the ones that accept NULL. */
  nullable: number[]
  /** Present when rows can be added to the table from this result. */
  adding?: RowAdding
  /** When they cannot: why, in a sentence fit to show a person as-is. */
  cannotAdd?: string
}

/** What counting a statement's rows found. */
export interface RowCount {
  rows: number
  /** True when the session has a transaction open afterwards, as counting with autocommit off opens one. */
  transaction: boolean
}

export interface RowsResult {
  kind: 'rows'
  columns: ResultColumn[]
  rows: CellValue[][]
  /** True when more rows existed than were returned. */
  truncated: boolean
  /**
   * How many rows of the statement's result come before the first one here,
   * when they were passed over to read a later page. Absent for the first page.
   */
  offset?: number
  /**
   * True when the statement can be run again to read another page of its rows,
   * with `ExecuteOptions.offset`, or to count them with `DriverSession.countRows`.
   * Only a statement that just reads can: running it again changes nothing.
   */
  pageable?: boolean
  /** Present when changes to these rows can be written back. */
  editing?: ResultEditing
  /** When they cannot: why, in a sentence fit to show a person as-is. */
  readOnly?: string
  durationMs: number
}

export interface OkResult {
  kind: 'ok'
  affectedRows: number
  /** Present when the statement generated an auto-increment id. */
  insertId?: string
  /** Extra server message, e.g. "Rows matched: 1  Changed: 0  Warnings: 0". */
  info?: string
  durationMs: number
}

export interface ErrorResult {
  kind: 'error'
  message: string
  /** Driver-specific code, e.g. `ER_NO_SUCH_TABLE`. */
  code?: string
  /**
   * True when it was the connection that failed, not the statement. The session
   * cannot be used again, and whatever it had open on the server is gone with it.
   */
  connectionLost?: boolean
  durationMs: number
}

export type StatementResult = (RowsResult | OkResult | ErrorResult) & {
  /** The session's selected database after the statement ran. */
  database: string | null
  /**
   * True when the statement leaves the session with a transaction open: changes
   * that are not committed, and that are thrown away if the session ends first.
   */
  transaction: boolean
  /**
   * How the session reads a backslash inside a string after the statement, as
   * `DriverSession.backslashEscapes` says it. A statement can change it. Absent
   * when the statement never reached a session.
   */
  backslashEscapes?: boolean
  /**
   * False when the session does not commit each statement by itself after the
   * statement, as after `SET autocommit = 0`: what changes data stays in a
   * transaction until it is committed. Absent when the statement never reached a session.
   */
  autocommit?: boolean
}

export interface ExecuteOptions {
  /** Maximum rows returned for a statement that has no LIMIT of its own. */
  rowLimit: number
  /**
   * Rows of the result to pass over before the first one returned, to read a
   * later page of a result the row limit cut short. The statement runs from the
   * start again: the rows before the page are read and let go, and the statement
   * itself is not changed. Absent or zero for the first page.
   */
  offset?: number
}

/** Something about a step of a plan that can make a statement slow. */
export interface PlanFlag {
  kind: 'full-scan' | 'index-scan' | 'join-without-index' | 'sort' | 'temporary'
  /** A few words to show beside the step, such as `Full table scan`. */
  label: string
  /** What it means for this step, in a sentence fit to show a person as-is. */
  detail: string
}

/** How one step went when the statement was run to measure it. */
export interface PlanMeasure {
  /** How many times the step ran. Zero for a step that never ran, and then the rest is zero too. */
  loops: number
  /** The rows it gave, on average each time it ran. */
  rows: number
  /** Milliseconds until its first row, on average each time it ran. */
  firstRowMs: number
  /** Milliseconds until its last row, on average each time it ran. */
  lastRowMs: number
}

/** One step of the way a database runs a statement, with the steps that feed it rows. */
export interface PlanStep {
  /** What the step does, as the database words it: `Table scan on orders`, `Nested loop inner join`. */
  operation: string
  /** A title the database puts over the step, such as `Hash` or `Select #2 (subquery in projection; dependent)`. */
  heading?: string
  /** The table the step reads, by the name the statement gives it: an alias, when it has one. */
  table?: string
  /** The index it reads the table through. */
  index?: string
  /** A condition it tests the rows against, in the database's SQL. */
  condition?: string
  /** The rows the database expects the step to give, each time it runs. */
  rows?: number
  /** What the database expects the step to cost, in its own units, as it reports it. */
  cost?: number
  /** How the step went, when the statement was run to measure it. Absent for a plan that only estimates. */
  measured?: PlanMeasure
  /** What may make the step slow. */
  flags: PlanFlag[]
  /** Everything else the database says about the step, as a label and text, in the order it says it. */
  details: { label: string; value: string }[]
  /** The steps whose rows this one takes, in the order the database gives them. */
  inputs: PlanStep[]
}

/** How a database means to run a statement, or how it ran one. */
export interface QueryPlan {
  /**
   * The steps the statement starts from: usually one, which gives the result. A
   * statement can have more, such as a subquery the database runs on its own.
   */
  steps: PlanStep[]
  /** True when the statement was run to measure each step. */
  measured: boolean
  /** Things to know about the plan as a whole, in sentences fit to show a person as-is. */
  notes: string[]
  /** What the database answered, unchanged, for whoever wants every detail. */
  raw: string
  /** What `raw` is written in. */
  rawFormat: 'json' | 'text'
}

export interface PlanResult {
  kind: 'plan'
  plan: QueryPlan
  durationMs: number
}

/**
 * Explain Analyze was asked for a statement that does more than read, without
 * `ExplainOptions.confirmed`. Nothing was run.
 */
export interface UnconfirmedResult {
  kind: 'unconfirmed'
  /** Why running it needs a yes first, in a sentence fit to show a person as-is. */
  reason: string
}

/** A plan, or why there is none, with the state of the session as `StatementResult` gives it. */
export type ExplainedResult = (PlanResult | ErrorResult) &
  Pick<StatementResult, 'database' | 'transaction' | 'backslashEscapes'>

export type ExplainResult = ExplainedResult | UnconfirmedResult

export interface ExplainOptions {
  /** Runs the statement as well, and measures each step. Only a plan is made otherwise, and nothing runs. */
  analyze: boolean
  /**
   * With `analyze`, runs a statement that does more than read. Without it, such
   * a statement is not run, and the answer is `UnconfirmedResult`, so that the
   * person can be asked first.
   */
  confirmed?: boolean
}

/**
 * How a table's rows are narrowed and ordered when it is opened. Both parts are
 * text in the database's own SQL, as a person would type them: the app passes
 * them on to the driver and never takes them apart.
 */
export interface TableView {
  /** A condition, as it would follow WHERE. Empty for every row. */
  where: string
  /** Sort terms, as they would follow ORDER BY. Empty for the order the database gives. */
  orderBy: string
}

/**
 * One change to a view that is asked for in the grid instead of typed. The
 * driver writes it, because names and values have to be quoted its way.
 */
export type ViewChange =
  /** Keeps only the rows that hold `value` in `column`, or with `exclude` only the ones that do not. */
  | { kind: 'filter'; column: ResultColumn; value: CellValue; exclude: boolean }
  /** Orders by `column` alone. No direction takes the order away. */
  | { kind: 'sort'; column: ResultColumn; direction: 'asc' | 'desc' | null }

/** A new value for one cell: text as it was typed, or NULL. An empty string is a value, not NULL. */
export interface CellChange {
  /** Index of the result column. */
  column: number
  value: string | null
}

/**
 * One staged change to a row of an editable result. `key` holds the row's
 * values for `ResultEditing.key`, in that order and exactly as the result
 * returned them. A new row has no key yet: an insert names only the columns
 * that were given a value, and every other column is left to its default.
 */
export type RowChange =
  | { kind: 'update'; key: CellValue[]; set: CellChange[] }
  | { kind: 'delete'; key: CellValue[] }
  | { kind: 'insert'; set: CellChange[] }

export interface EditRequest {
  /** The columns of the result being edited. */
  columns: ResultColumn[]
  /** That result's `editing`. */
  editing: ResultEditing
  changes: RowChange[]
}

/**
 * Rows of a result to be written out as SQL for a person to copy. Each row
 * holds the values of `columns`, in that order, as the grid shows them.
 */
export interface RowsAsSql {
  /** INSERT statements that would add the rows to the table, or a WHERE clause that finds rows holding the same values. */
  kind: 'insert' | 'where'
  columns: ResultColumn[]
  rows: CellValue[][]
  /**
   * Every table the result's columns come from, by the name the query used. When
   * there is more than one, a WHERE clause names each column with its table, so it
   * can be added to the query the rows came from even when they are all of one table.
   */
  tables?: string[]
}

/**
 * What `DriverSession.transaction` is asked to do: commit or roll back the
 * session's transaction, or set whether the session commits each statement by
 * itself, `autocommit`, or keeps what changes data in a transaction until it is
 * committed, `manual`.
 */
export type TransactionStep = 'commit' | 'rollback' | 'manual' | 'autocommit'

/** The outcome of saving changes. A save that is not `ok` changed nothing, unless it says otherwise in `notUndone`. */
export type SaveResult =
  | {
      ok: true
      durationMs: number
      /**
       * One entry per statement, in order: the number the database generated for
       * the row a statement added, or null when it added none or generated none.
       */
      insertIds?: (string | null)[]
      /**
       * True when the changes went into the transaction the session has open,
       * which it had before or opened for them because it does not commit each
       * statement by itself. They are not committed: they stay or go with that transaction.
       */
      uncommitted?: boolean
    }
  | {
      ok: false
      message: string
      /** Driver-specific code, e.g. `ER_DUP_ENTRY`. */
      code?: string
      /** Index of the statement that stopped the save, when one did. */
      statement?: number
      /** True when the connection failed. The session cannot be used again. */
      connectionLost?: boolean
      /**
       * Present when it cannot be said that nothing was saved: the server could
       * not undo everything, or the connection failed before the server could
       * say that it had, or before it answered the commit. Says which, in words
       * fit to show a person as-is.
       */
      notUndone?: string
      /**
       * Whether the session has a transaction open after the failure: the one
       * the save ran inside may have gone with it. Absent when it is not known.
       */
      transaction?: boolean
      durationMs: number
    }

/**
 * Rows read from a file, to be added to a table. Each row holds a value for
 * each of `columns`, in that order: text as the file has it, or NULL.
 */
export interface ImportRows {
  table: TableRef
  /** The table's columns the values go into, as the table names them. Every other column gets its default. */
  columns: string[]
  rows: (string | null)[][]
}

/** What adding rows from a file did. When it is not `ok`, none of the rows it was given were added, unless `notUndone` says otherwise. */
export type ImportOutcome =
  | {
      ok: true
      inserted: number
      /**
       * True when the table keeps no transactions, so that these rows stay in it
       * whatever comes after, even when the transaction is rolled back.
       */
      kept?: boolean
    }
  | {
      ok: false
      /** The row the table refused, by its place in the request. Absent when no single row was to blame, or the import was stopped. */
      row?: number
      /** Why, as the server said it, in words fit to show a person as-is. */
      message: string
      /** Driver-specific code, e.g. `ER_DUP_ENTRY`. `ER_QUERY_INTERRUPTED` when `cancel` stopped it. */
      code?: string
      /** True when the connection failed. The session cannot be used again. */
      connectionLost?: boolean
      /** Present when the table could not take back what was added, saying what stays, in words fit to show a person as-is. */
      notUndone?: string
    }

export interface ColumnInfo {
  name: string
  /** Full declared type, e.g. `varchar(255)`. */
  dataType: string
  nullable: boolean
  key: 'primary' | 'unique' | 'index' | null
}

export interface TableInfo {
  name: string
  type: 'table' | 'view'
  columns: ColumnInfo[]
}

/**
 * The code a database keeps and runs by itself, which MySQL calls stored
 * programs: procedures and functions, triggers that run when rows change, and
 * events that run on a schedule.
 */
export type ProgramKind = 'procedure' | 'function' | 'trigger' | 'event'

/** A procedure, function, trigger or event, named in full. A procedure and a function may have the same name. */
export interface ProgramRef {
  database: string
  kind: ProgramKind
  name: string
}

export interface ParameterInfo {
  name: string
  /** Which way the value goes: into the routine, out of it, or both. A function's are all `in`. */
  mode: 'in' | 'out' | 'inout'
  /** Full declared type, e.g. `varchar(20)`. */
  dataType: string
}

/** A procedure or a function. */
export interface RoutineInfo {
  kind: 'procedure' | 'function'
  name: string
  parameters: ParameterInfo[]
  /** The type a function returns. Absent for a procedure. */
  returns?: string
  /** Empty when it has none. */
  comment: string
}

export interface TriggerInfo {
  kind: 'trigger'
  name: string
  /** The table whose rows set it off. It is in the trigger's own database. */
  table: string
  timing: 'before' | 'after'
  /** The change to a row that sets it off. */
  event: 'insert' | 'update' | 'delete'
}

export interface EventInfo {
  kind: 'event'
  name: string
  /** When it runs, in words fit to show a person: `every 1 day`, `at 2026-01-01 03:00:00`. */
  schedule: string
  /** False while it is switched off. It does not run until it is switched on again. */
  enabled: boolean
  /** Empty when it has none. */
  comment: string
}

export type ProgramInfo = RoutineInfo | TriggerInfo | EventInfo

/**
 * A foreign key: columns of one table whose values point at a row of another
 * table, or of the same one. A key of several columns is one key.
 */
export interface ForeignKeyInfo {
  name: string
  /** The table that holds the key, whose rows point. */
  table: TableRef
  /** Its columns, in the order of the key. */
  columns: string[]
  /** The table pointed at, and its columns in the order of `columns`. */
  references: TableRef & { columns: string[] }
  onDelete: ReferenceAction
  onUpdate: ReferenceAction
}

/**
 * What a database holds, as the schema tree and autocomplete show it. Each kind
 * of thing has a list of its own, so that more kinds can be added beside them.
 */
export interface DatabaseInfo {
  /** Its tables and views, with their columns, by name. */
  tables: TableInfo[]
  /** Its procedures, functions, triggers and events, by name. Empty for a database that keeps none. */
  programs: ProgramInfo[]
  /**
   * The foreign keys its tables hold, by table and name. One may point at a
   * table of another database. Those of other databases that point here are
   * listed with the database that holds them.
   */
  foreignKeys: ForeignKeyInfo[]
}

/**
 * Statements written for a procedure, function, trigger or event, to be shown
 * in a tab and changed there before they are run.
 */
export interface ProgramScript {
  /** In the order to run them. */
  statements: string[]
  /** What to know before running them, in sentences fit to show a person as-is. */
  notes: string[]
}

/**
 * A column as its table declares it. The type, the default and `extra` are
 * text in the database's own SQL: the app shows them and hands them back, and
 * only the driver reads them.
 */
export interface ColumnDefinition {
  name: string
  /** The name the column has in the database now. Absent for a column that is being added. */
  was?: string
  /** The type with its size, as it would be declared: `varchar(255)`, `int unsigned`, `enum('a','b')`. */
  type: string
  nullable: boolean
  /** The default as it would follow DEFAULT: `0`, `'new'`, `CURRENT_TIMESTAMP`. Null for none. */
  default: string | null
  /** True when the database numbers the column by itself. */
  autoIncrement: boolean
  comment: string
  /**
   * Whatever else the declaration says, such as a collation, what happens on
   * update, or the expression of a generated column. It is written back as it is.
   */
  extra: string
}

export type IndexKind = 'primary' | 'unique' | 'index' | 'fulltext' | 'spatial'

/** One part of an index: a column, or something worked out from the row. */
export type IndexPart =
  | {
      column: string
      /** Set when only the first characters of the value are indexed. */
      length?: number
      descending?: boolean
    }
  | {
      /** In the database's own SQL, without the brackets around it. */
      expression: string
      descending?: boolean
    }

export interface IndexDefinition {
  /** Empty for the primary key, and for a new index that the database is left to name. */
  name: string
  /** The name the index has in the database now. Absent for one that is being added. */
  was?: string
  kind: IndexKind
  parts: IndexPart[]
  /** Whatever else the declaration says, such as its algorithm or a comment. It is written back as it is. */
  extra: string
}

/** What happens to a row when the row its foreign key points at is deleted, or that row's key changes. */
export type ReferenceAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT'

export interface ForeignKeyDefinition {
  /** Empty for a new one that the database is left to name. */
  name: string
  /** The name the foreign key has in the database now. Absent for one that is being added. */
  was?: string
  columns: string[]
  /** The table pointed at, and its columns in the order of `columns`. */
  references: TableRef & { columns: string[] }
  onDelete: ReferenceAction
  onUpdate: ReferenceAction
}

/** The parts of a table that can be changed from the app. */
export interface TableDefinition {
  name: string
  comment: string
  /** In the order the table has them. */
  columns: ColumnDefinition[]
  /** The primary key, if there is one, is the index of that kind. */
  indexes: IndexDefinition[]
  foreignKeys: ForeignKeyDefinition[]
}

export interface TableDesign {
  definition: TableDefinition
  /**
   * What else the table holds that cannot be changed here, such as check
   * constraints, in sentences fit to show a person as-is. It is left as it is.
   */
  notes: string[]
}

/** A change to what a database holds, as opposed to the rows in it. */
export type SchemaChange =
  | { kind: 'create'; database: string; table: TableDefinition }
  /**
   * `before` is the table as `describeTable` gave it. In `after`, `was` says
   * which column, index or foreign key each one used to be; whatever `before`
   * holds that nothing in `after` claims is dropped.
   */
  | { kind: 'alter'; table: TableRef; before: TableDefinition; after: TableDefinition }
  | { kind: 'rename'; table: TableRef; to: string }
  /** Deletes every row and keeps the table. */
  | { kind: 'truncate'; table: TableRef }
  | { kind: 'drop'; table: TableRef; view: boolean }
  | { kind: 'dropProgram'; program: ProgramRef }

export interface SchemaPlan {
  /** The statements that make the change, in the order to run them. Empty when there is nothing to change. */
  statements: string[]
  /** What running them loses or puts at risk, in sentences fit to show a person as-is. */
  warnings: string[]
}

export interface DriverSession {
  readonly serverVersion: string
  /** Currently selected database, if any. */
  readonly database: string | null
  /** False once the connection has failed or the session was closed. Nothing can be run on it again. */
  readonly usable: boolean
  /**
   * True when the session reads a backslash inside a string as the start of an
   * escape, so that `'it\'s'` is one string. False when it takes a backslash as
   * it stands, and that string ends at the second quote. Whoever splits a script
   * into statements has to read strings the same way.
   */
  readonly backslashEscapes: boolean
  listDatabases(): Promise<string[]>
  /** What one database holds: its tables and views with their columns, and its stored programs. */
  describeDatabase(database: string): Promise<DatabaseInfo>
  setDatabase(database: string): Promise<void>
  /** Runs exactly one statement. Never rejects for SQL errors; returns an `ErrorResult`. */
  execute(sql: string, options: ExecuteOptions): Promise<StatementResult>
  /**
   * How many rows a statement returns with no row limit, for one whose result
   * is `pageable`. Runs it again, and can be stopped with `cancel` like any
   * statement. Rejects for a statement that does more than read or that locks
   * the rows it reads, and with the database's error for one that fails.
   */
  countRows(sql: string): Promise<RowCount>
  /**
   * How the database would run one statement, as a tree of steps. With
   * `analyze` it runs the statement as well and measures each step, and only a
   * statement that just reads is run without `confirmed`. Can be stopped with
   * `cancel` like any statement. Never rejects for SQL errors; returns an `ErrorResult`.
   */
  explain(sql: string, options: ExplainOptions): Promise<ExplainResult>
  /**
   * Interrupts the statement that is running, if any. The session stays usable,
   * and a statement that starts afterwards is never the one interrupted.
   */
  cancel(): Promise<void>
  /**
   * The statement that reads the rows of a table, with names quoted the way
   * this database quotes them. With a view, only the rows it keeps, in its order.
   * The table is read under its own name, so the rows stay editable.
   */
  tableQuery(table: TableRef, view?: TableView): Promise<string>
  /**
   * Makes one change to a view and gives back the view that results, with the
   * name and the value written for this session. Runs nothing. Rejects when
   * rows cannot be found by the value, such as an approximate number.
   */
  changeView(view: TableView, change: ViewChange): Promise<TableView>
  /**
   * Turns staged changes into the statements that make them, one per change
   * and in the same order, with every name and value quoted for this session. Runs nothing.
   * Rejects when a change cannot be written, such as text for a number column.
   */
  planEdits(request: EditRequest): Promise<string[]>
  /**
   * Runs statements from `planEdits` as one change, which takes effect only if
   * every statement changes or adds exactly one row and none raises a warning;
   * otherwise all of it is taken back, and if the server cannot take back all
   * of it the result says so. Never rejects for SQL errors.
   *
   * Outside a transaction, with each statement committed by itself, they run
   * in a transaction of their own, which is committed. When the session has a
   * transaction open, or does not commit each statement by itself, they run
   * inside that transaction and are not committed: whoever opened it commits
   * it or rolls it back, and the result says `uncommitted`. A save never
   * commits a transaction it did not open.
   */
  applyEdits(statements: string[]): Promise<SaveResult>
  /**
   * Commits or rolls back the session's transaction, or changes whether the
   * session commits each statement by itself, with the statement the database
   * has for it. The result says how the session stands after it, as
   * `execute`'s does. Turning `autocommit` back on while a transaction is open
   * is refused, with the code `IN_TRANSACTION`: a database commits the
   * transaction then, and nothing is committed without being asked. Never
   * rejects for SQL errors.
   */
  transaction(step: TransactionStep): Promise<StatementResult>
  /**
   * Writes rows out as SQL for a person to copy: INSERT statements that would
   * add them to the table their columns are stored in, or a WHERE clause that
   * finds rows holding the same values. Every name and value is quoted for this
   * session. Runs nothing. Rejects, saying why, when the rows cannot be written
   * that way, such as a column the query worked out or a binary value that was
   * not loaded whole.
   */
  rowsAsSql(request: RowsAsSql): Promise<string>
  /**
   * A table's columns, indexes and foreign keys as it declares them, complete
   * enough to write any of them again. Rejects when the definition holds
   * something the driver does not understand, instead of guessing at it.
   */
  describeTable(table: TableRef): Promise<TableDesign>
  /**
   * Turns a change to a table into the statements that make it, with what they
   * lose. Runs nothing. A database that cannot undo such a statement should be
   * given as few as will do. Rejects when the change cannot be written, such as
   * a column with no type.
   */
  planSchemaChange(change: SchemaChange): Promise<SchemaPlan>
  /**
   * The statements that make a procedure, function, trigger or event again as
   * it is now, complete enough to run as they are, for it to be changed and
   * made again. The last one makes it. A database that cannot replace one in
   * place drops it first. Runs nothing. Rejects when the server does not show
   * this user its definition.
   */
  programSource(program: ProgramRef): Promise<ProgramScript>
  /**
   * The statements that run a procedure, or a function, with a placeholder for
   * each value it takes, which fails until a value is put in its place. Runs nothing.
   */
  programCall(program: ProgramRef): Promise<ProgramScript>
  /**
   * Adds rows read from a file to a table, with INSERT statements the driver
   * writes, many rows to a statement. Each value is written so that its column
   * reads it as its own kind of value, and the server refuses one it cannot
   * read. It runs in the transaction the session has open, and rejects when
   * none is, since nothing it added could then be taken back. A row the table
   * refuses, a value the server warns it had to change, or `cancel` takes back
   * every row of this call, and the outcome says which row and why. Rows added
   * by earlier calls stay until the transaction ends.
   */
  importRows(request: ImportRows): Promise<ImportOutcome>
  /**
   * What adding rows to a table from a file cannot promise, in sentences fit to
   * show a person as-is: for a table whose engine keeps no transactions, that
   * rows added before a failure stay. The table need not exist yet. Empty when
   * a failed import leaves the table as it was. Changes nothing.
   */
  importWarnings(table: TableRef): Promise<string[]>
  /** Ends the session. A statement it is still running is interrupted first, not left to finish unseen. */
  close(): Promise<void>
}

/**
 * A statement that changes or deletes every row of a table, or rows that nothing
 * in it chooses: an UPDATE or a DELETE with no WHERE, or with one that holds for
 * every row, such as WHERE 1, and a TRUNCATE.
 */
export interface EveryRowChange {
  /** The tables whose rows it changes, as the statement names them, without quotes. */
  tables: string[]
  /** True when it deletes the rows, false when it changes values in them. */
  deletes: boolean
  /**
   * True when it reaches every row of those tables. False when a LIMIT stops it
   * after so many, or a join keeps it to the rows the join finds.
   */
  whole: boolean
  /** Why nothing narrows it down, in a sentence fit to show a person as-is. */
  reason: string
}

/** A value given for a parameter of a statement, such as `${customer}`, which the driver writes in its place. */
export interface ParameterValue {
  /** As it was typed. */
  text: string
  /**
   * How it is written: `text` as a string, quoted the way the database quotes
   * one; `number` bare, once it is found to be a number; `sql` exactly as it
   * was typed, for a value such as NOW() or a list for IN.
   */
  kind: 'text' | 'number' | 'sql'
}

/** What the app asks about before it runs a statement, as the driver reads the statement. */
export interface StatementCheck {
  /** Present when the statement changes every row of a table. */
  everyRow?: EveryRowChange
  /**
   * True when the statement may carry a password, such as `CREATE USER ... IDENTIFIED BY '...'`.
   * The app keeps such a statement out of the query history. One that only has the word in a
   * string or a comment does not count.
   */
  password?: true
}

export interface Driver {
  id: DriverId
  connect(params: ConnectionParams): Promise<DriverSession>
  /**
   * Reads statements without running them or connecting anywhere, and says for
   * each what the app asks about before it runs it, and whether it may be kept
   * in the history: one check per statement, in the same order. A statement is read every way the server could read it,
   * such as with either reading of a backslash, so that a quote only one of
   * them closes cannot hide what the statement does.
   */
  checkStatements(statements: string[]): Promise<StatementCheck[]>
  /**
   * The parameters statements ask for, such as `customer` for `${customer}`:
   * each name once, in the order they first appear. One in a string, a quoted
   * name or a comment is text, not a parameter. `backslashEscapes` says how the
   * session that will run them reads a backslash, as `DriverSession.backslashEscapes` does.
   */
  findParameters(statements: string[], backslashEscapes: boolean): Promise<string[]>
  /**
   * The statements with each parameter replaced by its value, written for a
   * session that reads a backslash that way. Runs nothing. Rejects when a value
   * cannot be written, such as a number that is not one, or a parameter has no value.
   */
  fillParameters(
    statements: string[],
    values: Record<string, ParameterValue>,
    backslashEscapes: boolean,
  ): Promise<string[]>
}
