import { isIP } from 'node:net'
import mysql from 'mysql2'
import type { Connection, ConnectionOptions } from 'mysql2'
import type {
  BinaryCell,
  CellValue,
  ColumnInfo,
  ColumnKind,
  ConnectionParams,
  DatabaseInfo,
  Driver,
  DriverSession,
  EditRequest,
  ExecuteOptions,
  ParameterInfo,
  ProgramInfo,
  ProgramRef,
  ProgramScript,
  ExplainOptions,
  ForeignKeyInfo,
  ExplainResult,
  ImportOutcome,
  ImportRows,
  QueryPlan,
  ParameterValue,
  ReferenceAction,
  ResultColumn,
  RoutineInfo,
  ResultEditing,
  RowCount,
  RowsAsSql,
  RowsResult,
  SaveResult,
  SchemaChange,
  SchemaPlan,
  StatementCheck,
  StatementResult,
  TableDesign,
  TableInfo,
  TableRef,
  TableView,
  TransactionStep,
  ViewChange,
} from '@shared/driver'
import { DriverError } from '../error'
import { analyzeAsText, explainable, jsonHasNoTree, planFromJson, planFromTree, textHasNoTree } from './explain'
import { parseCreateTable, renamesColumns, schemaPlan } from './ddl'
import { PROGRAM_WORD, callScript, definerOf, eventSchedule, quoteProgram, sourceScript, type SourceContext } from './programs'
import {
  carriesPassword,
  changedView,
  changesEveryRow,
  editStatements,
  fillBatchParameters,
  givesNameAway,
  importStatements,
  isEditStatement,
  isInsert,
  isQuery,
  locksRows,
  pagedQuery,
  parameterNames,
  quoteIdentifier,
  quoteTable,
  readOnlyRefusal,
  rowsAsSql,
  statementBody,
  tableQuery,
  writesFile,
  type ImportColumn,
  type SqlMode,
} from './sql'

/**
 * Upper bound on rows held for one statement, whatever LIMIT it asks for.
 * Past this the statement is interrupted and the result marked truncated.
 * The largest row limit is one row above it, because a limit asks for one row
 * more than it shows.
 */
const HARD_ROW_CAP = 100_000

const BINARY_CHARSET = 63
/** How much of a binary value is loaded. A longer one is known only by its start. */
const BINARY_PREVIEW_BYTES = 32
const FLAG_NOT_NULL = 1
const FLAG_PRIMARY_KEY = 2
const FLAG_UNSIGNED = 32
const FLAG_ENUM = 256
const FLAG_SET = 2048
/** Set on a column that belongs to an index, as long as the row comes straight from the table. */
const FLAG_PART_OF_KEY = 16384
const ER_QUERY_INTERRUPTED = 1317
const ER_PARSE_ERROR = 1064
const ER_UNKNOWN_SYSTEM_VARIABLE = 1193
/** What the server says when a savepoint is gone, as it is once the server has rolled back the whole transaction. */
const ER_SP_DOES_NOT_EXIST = 1305
/** The savepoint a save sets inside a transaction it did not open, to take back its own statements only. */
const SAVEPOINT = 'hedgerow_save'
/** The statement for each thing `transaction` is asked to do. */
const TRANSACTION_STATEMENTS: Record<TransactionStep, string> = {
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  manual: 'SET autocommit = 0',
  autocommit: 'SET autocommit = 1',
}
/** What the server says of a statement that would write in a read-only transaction. */
const ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION = 1792
/**
 * What the server says when a query cannot be counted inside another one: two
 * columns share a name, the server takes the query alone but not in brackets,
 * it does not allow that kind of query there, or an option such as
 * SQL_CALC_FOUND_ROWS may only stand in the outermost query.
 */
const CANNOT_NEST = new Set([1060, ER_PARSE_ERROR, 1234, 1235])
/** Said of a plan that MySQL could not measure, because it does not run the statement as a tree of steps. */
const NO_TREE =
  'MySQL plans a single-table UPDATE or DELETE without the tree of steps it uses for other statements, and ' +
  'cannot measure one as it runs. This is the plan it gives instead, with its estimates.'
/** The point an import takes its rows back to when one of them is refused. */
const IMPORT_SAVEPOINT = 'hedgerow_import'
/** Bit of the status the server sends with every answer: a transaction is open. */
const STATUS_IN_TRANSACTION = 1
/** Another bit of it: each statement is committed by itself, unless a transaction was started. */
const STATUS_AUTOCOMMIT = 2
/** And another: the session has NO_BACKSLASH_ESCAPES set, and takes a backslash in a string as it stands. */
const STATUS_NO_BACKSLASH_ESCAPES = 512
/**
 * Storage engines that keep no transactions, in lower case. What is written to
 * one of their tables stays written, so a save could not be all or nothing.
 */
const NO_ROLLBACK = new Set([
  'myisam',
  'aria',
  'memory',
  'heap',
  'csv',
  'archive',
  'mrg_myisam',
  'merge',
  'federated',
  'blackhole',
  'connect',
])

/** MySQL protocol column type codes mapped to a display name and a kind. */
const COLUMN_TYPES: Record<number, [dbType: string, kind: ColumnKind]> = {
  0: ['DECIMAL', 'number'],
  1: ['TINYINT', 'number'],
  2: ['SMALLINT', 'number'],
  3: ['INT', 'number'],
  4: ['FLOAT', 'number'],
  5: ['DOUBLE', 'number'],
  6: ['NULL', 'other'],
  7: ['TIMESTAMP', 'datetime'],
  8: ['BIGINT', 'number'],
  9: ['MEDIUMINT', 'number'],
  10: ['DATE', 'datetime'],
  11: ['TIME', 'datetime'],
  12: ['DATETIME', 'datetime'],
  13: ['YEAR', 'number'],
  14: ['DATE', 'datetime'],
  15: ['VARCHAR', 'text'],
  16: ['BIT', 'number'],
  242: ['VECTOR', 'binary'],
  245: ['JSON', 'json'],
  246: ['DECIMAL', 'number'],
  247: ['ENUM', 'text'],
  248: ['SET', 'text'],
  249: ['TINYBLOB', 'binary'],
  250: ['MEDIUMBLOB', 'binary'],
  251: ['LONGBLOB', 'binary'],
  252: ['BLOB', 'binary'],
  253: ['VARCHAR', 'text'],
  254: ['CHAR', 'text'],
  255: ['GEOMETRY', 'binary'],
}

const TEXT_NAMES: Record<number, string> = {
  249: 'TINYTEXT',
  250: 'MEDIUMTEXT',
  251: 'LONGTEXT',
  252: 'TEXT',
}

interface FieldLike {
  name: string
  columnType?: number
  flags?: number | string[]
  characterSet?: number
  /** The name the query used for the table, which may be an alias. */
  table?: string
  orgTable?: string
  /** The column's name in its table, whatever the query called it. */
  orgName?: string
  /** The database the table is in. */
  schema?: string
}

/** What the server answers to a statement that returns no rows. */
interface OkHeader {
  affectedRows?: number
  insertId?: number | string
  info?: string
  serverStatus?: number
  warningStatus?: number
}

/** The keys and columns of one table, as far as editing needs them. */
interface TableShape {
  /** Every column, in lower case. */
  columns: Set<string>
  /** Columns the server computes, which cannot be assigned. */
  generated: Set<string>
  /** Columns the server numbers by itself when a new row leaves them out. */
  auto: Set<string>
  /** Columns with no default that do not accept NULL, as the table spells them. */
  required: string[]
  /** Unique indexes. A part with no column is an expression. */
  keys: { name: string; parts: { column: string | null; nullable: boolean }[] }[]
  /** The storage engine that holds the table, when the server names one. */
  engine: string | null
}

interface MysqlError extends Error {
  code?: string
  errno?: number
  sqlMessage?: string
  /** Set when the connection itself failed and cannot be used again. */
  fatal?: boolean
}

function toColumn(field: FieldLike): ResultColumn {
  const code = field.columnType ?? -1
  const flags = flagsOf(field)
  const binary = field.characterSet === BINARY_CHARSET
  let [dbType, kind] = COLUMN_TYPES[code] ?? ['UNKNOWN', 'other' as ColumnKind]

  if (code >= 249 && code <= 252 && !binary) {
    dbType = TEXT_NAMES[code]
    kind = 'text'
  } else if ((code === 253 || code === 254) && binary) {
    dbType = code === 253 ? 'VARBINARY' : 'BINARY'
    kind = 'binary'
  } else if (code === 254 && flags & FLAG_ENUM) {
    dbType = 'ENUM'
  } else if (code === 254 && flags & FLAG_SET) {
    dbType = 'SET'
  } else if (kind === 'number' && flags & FLAG_UNSIGNED && code !== 16) {
    dbType += ' UNSIGNED'
  }

  const column: ResultColumn = {
    name: field.name,
    dbType,
    kind,
    table: field.table || undefined,
    primaryKey: (flags & FLAG_PRIMARY_KEY) !== 0,
    nullable: (flags & FLAG_NOT_NULL) === 0,
  }
  if (field.schema && field.orgTable && field.orgName) {
    column.source = { database: field.schema, table: field.orgTable, column: field.orgName }
  }
  return column
}

function flagsOf(field: FieldLike): number {
  return typeof field.flags === 'number' ? field.flags : 0
}

function toBinaryCell(buffer: Buffer): BinaryCell {
  return {
    type: 'binary',
    bytes: buffer.length,
    preview: buffer.subarray(0, BINARY_PREVIEW_BYTES).toString('hex'),
  }
}

/** Keeps every value exact and cloneable: buffers are summarised, the rest passes through. */
const typeCast: ConnectionOptions['typeCast'] = (field, next) => {
  if (field.type === 'BIT') {
    const bits = field.buffer()
    if (bits === null) return null
    return bits.length <= 6 ? bits.readUIntBE(0, bits.length) : `0x${bits.toString('hex')}`
  }
  if (field.type === 'GEOMETRY') {
    const raw = field.buffer()
    return raw === null ? null : toBinaryCell(raw)
  }
  const value: unknown = next()
  if (Buffer.isBuffer(value)) return toBinaryCell(value)
  return value
}

/** What the MySQL library is told about encryption. Exported to be tested. */
export function tlsOptions(params: Pick<ConnectionParams, 'tls' | 'ca'>): ConnectionOptions['ssl'] {
  if (params.tls === 'disabled') return undefined
  if (params.tls === 'required') return { rejectUnauthorized: false }
  // Both have to be asked for. Without the second, any certificate a trusted authority
  // signed is accepted, whoever it was made out to.
  return { rejectUnauthorized: true, verifyIdentity: true, ca: params.ca || undefined }
}

function connectionOptions(params: ConnectionParams): ConnectionOptions {
  return {
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    database: params.database || undefined,
    ssl: tlsOptions(params),
    connectTimeout: 10_000,
    charset: 'utf8mb4',
    multipleStatements: false,
    // Report rows actually changed, as the mysql client does, not rows merely matched.
    flags: ['-FOUND_ROWS'],
    // Exactness over convenience: no Date objects, no lossy numbers, JSON as sent.
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    jsonStrings: true,
    typeCast,
  }
}

function describeError(error: MysqlError, params: ConnectionParams): DriverError {
  const where = `${params.host}:${params.port}`
  switch (error.code) {
    case 'ECONNREFUSED':
      return new DriverError(
        `Nothing is listening at ${where}. Check the host and port, and that the server is running.`,
        error.code,
      )
    case 'ENOTFOUND':
      return new DriverError(`The host "${params.host}" could not be found.`, error.code)
    case 'ETIMEDOUT':
      return new DriverError(`Timed out connecting to ${where}.`, error.code)
    case 'HANDSHAKE_NO_SSL_SUPPORT':
      return new DriverError(
        `The server at ${where} does not offer encryption. Setting Encryption to Off connects without it, ` +
          'and everything sent can then be read on the way.',
        error.code,
      )
    case 'HANDSHAKE_SSL_ERROR': {
      // The library puts its own code on every failure to set up encryption, so the reason is in the words.
      const said = error.message
      if (/does not match certificate/i.test(said)) {
        // The library checks a name only. Asked for by address, a server cannot be told from another.
        const byAddress = isIP(params.host) !== 0
        return new DriverError(
          `The server's certificate was not made out to "${params.host}", so this may not be the server it ` +
            `claims to be. ${byAddress ? 'A certificate is checked against a name: connect by the name of the server, not its address. ' : ''}${said}`,
          error.code,
        )
      }
      if (/self[- ]signed|unable to (verify|get)|issuer/i.test(said)) {
        return new DriverError(
          `The server's certificate is not signed by an authority this connection trusts (${said}). ` +
            "If the server has an authority of its own, choose that authority's certificate file in the connection.",
          error.code,
        )
      }
      return new DriverError(`The connection could not be encrypted: ${said}`, error.code)
    }
    default:
      return new DriverError(
        error.sqlMessage || error.message || error.code || 'The connection failed.',
        error.code,
      )
  }
}

function openConnection(params: ConnectionParams): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection(connectionOptions(params))
    // A connection with no error listener takes the process down when the socket drops.
    connection.on('error', () => {})
    connection.connect((error) => {
      if (error) {
        connection.destroy()
        reject(describeError(error, params))
      } else {
        resolve(connection)
      }
    })
  })
}

function queryRows(connection: Connection, sql: string, values: unknown[] = []): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    connection.query({ sql, values, rowsAsArray: true }, (error, rows) => {
      if (error) reject(error)
      else resolve(Array.isArray(rows) ? (rows as unknown[][]) : [])
    })
  })
}

/** Runs a statement that must not return rows, and gives back the server's answer to it. */
function runCommand(connection: Connection, sql: string): Promise<OkHeader> {
  return new Promise((resolve, reject) => {
    connection.query(sql, (error, result) => {
      if (error) reject(error)
      else if (Array.isArray(result)) {
        reject(new DriverError('The statement returns rows instead of changing one.', 'NOT_A_CHANGE'))
      } else resolve(result as OkHeader)
    })
  })
}

/**
 * How many rows a statement reached. This connection counts rows changed, so an
 * UPDATE that finds its row already holding the new value counts none; the
 * server's message says how many it matched. A server set to another language
 * words that message differently, and then rows changed is what there is.
 */
function rowsReached(header: OkHeader): number {
  const matched = /^Rows matched: (\d+)/.exec(header.info ?? '')
  return matched ? Number(matched[1]) : (header.affectedRows ?? 0)
}

/**
 * The number the server generated for the row a statement added, if it did.
 * One too large to be exact as a JavaScript number is left out: a wrong id is worse than none.
 */
function generatedId(header: OkHeader): string | null {
  const id = typeof header.insertId === 'string' ? Number(header.insertId) : header.insertId
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null
}

/** True for a binary value that was only loaded in part, so that its whole value is not known. */
function isCutShort(value: CellValue): boolean {
  return typeof value === 'object' && value !== null && value.preview.length !== value.bytes * 2
}

/** True for the error a statement fails with when cancel() interrupts it. */
function isStop(error: unknown): boolean {
  return (error as MysqlError).code === 'ER_QUERY_INTERRUPTED' || (error as MysqlError).errno === ER_QUERY_INTERRUPTED
}

/** True when two rows carry the same key, which means the result holds one row of the table twice. */
function repeatsKey(rows: CellValue[][], key: number[]): boolean {
  const seen = new Set<string>()
  for (const row of rows) {
    const values = key.map((index) => row[index])
    // An outer join can return many rows with no key at all. None of them can be edited anyway.
    if (values.includes(null)) continue
    const id = JSON.stringify(values)
    if (seen.has(id)) return true
    seen.add(id)
  }
  return false
}

function toParameter(name: unknown, mode: unknown, dataType: unknown): ParameterInfo {
  return {
    name: String(name),
    // A function's parameters have no mode, and they are all for passing a value in.
    mode: lowerOneOf(mode, ['in', 'out', 'inout'] as const) ?? 'in',
    dataType: String(dataType ?? ''),
  }
}

/** A word the server wrote in capitals, in lower case, when it is one of `words`. */
function lowerOneOf<T extends string>(value: unknown, words: readonly T[]): T | undefined {
  const lower = String(value ?? '').toLowerCase()
  return words.find((word) => word === lower)
}

/** What a foreign key does, as the server words it. The server's default is taken when it says nothing known. */
function referenceAction(rule: unknown): ReferenceAction {
  const words = String(rule ?? '').toUpperCase().trim().replace(/\s+/g, ' ')
  return REFERENCE_ACTIONS.find((action) => action === words) ?? 'NO ACTION'
}

const REFERENCE_ACTIONS: readonly ReferenceAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']

function nameList(names: string[]): string {
  const quoted = names.map((name) => `\`${name}\``)
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}` : quoted.join('')
}

type Outcome =
  | {
      kind: 'rows'
      columns: ResultColumn[]
      fields: FieldLike[]
      rows: CellValue[][]
      truncated: boolean
      /** How many rows were read and let go before the first one kept. */
      passed: number
    }
  | { kind: 'ok'; affectedRows: number; insertId?: string; info?: string }

class MysqlSession implements DriverSession {
  private currentDatabase: string | null
  /** The SQL_SELECT_LIMIT this session currently has; null is the server default. */
  private selectLimit: number | null = null
  private running = false
  /** Counts the statements this session has started, so a kill can tell the one it was meant for. */
  private started = 0
  /** Set by cancel() so a statement that has not reached the server yet is skipped. */
  private cancelRequested = false
  /** Kills that are on their way to the server. */
  private readonly kills = new Set<Promise<void>>()
  /** True once a kill was sent, until a statement that does nothing has been run to take it. */
  private strayKill = false
  /** The status the server last sent with an answer, which says whether a transaction is open. */
  private status: number | null = null
  /** True when that status came with the answer to the statement that is running or just ran. */
  private statusIsCurrent = false
  private closed = false

  constructor(
    private readonly connection: Connection,
    private readonly params: ConnectionParams,
    readonly serverVersion: string,
    database: string | null,
    /** How the session reads a backslash in a string when it opens. Kept up to date from the server's status. */
    private escapes: boolean,
  ) {
    this.currentDatabase = database
    connection.on('error', () => {
      this.closed = true
    })
  }

  get database(): string | null {
    return this.currentDatabase
  }

  get usable(): boolean {
    return !this.closed
  }

  get backslashEscapes(): boolean {
    return this.escapes
  }

  /** Takes in the status that came with an answer from the server. */
  private noteStatus(status: number | undefined): void {
    if (typeof status !== 'number') return
    this.status = status
    this.escapes = (status & STATUS_NO_BACKSLASH_ESCAPES) === 0
  }

  /** Whether the session commits each statement by itself, as the server last said. Nothing before it has said. */
  private commitMode(): Pick<StatementResult, 'autocommit'> {
    return this.status === null ? {} : { autocommit: (this.status & STATUS_AUTOCOMMIT) !== 0 }
  }

  /** True when the session was opened read-only. */
  private get readOnly(): boolean {
    return this.params.readOnly === true
  }

  /**
   * What a failure says. When the server refused a statement because the session
   * is read-only, it says that first, in words that name the connection's setting.
   */
  private said(failure: MysqlError, otherwise: string, refused = 'so the server refused the statement'): string {
    const said = failure.sqlMessage || failure.message || otherwise
    if (!this.readOnly || failure.errno !== ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION) return said
    return `This connection is read-only, ${refused}. It said: ${said}`
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.internalQuery('SHOW DATABASES')
    return rows.map((row) => String(row[0]))
  }

  async describeDatabase(database: string): Promise<DatabaseInfo> {
    const tableRows = await this.internalQuery(
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [database],
    )
    const columnRows = await this.internalQuery(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [database],
    )

    const tables = new Map<string, TableInfo>()
    for (const [name, type] of tableRows) {
      tables.set(String(name), {
        name: String(name),
        type: String(type).toUpperCase().includes('VIEW') ? 'view' : 'table',
        columns: [],
      })
    }
    for (const [table, name, dataType, nullable, key] of columnRows) {
      const column: ColumnInfo = {
        name: String(name),
        dataType: String(dataType),
        nullable: String(nullable).toUpperCase() === 'YES',
        key: key === 'PRI' ? 'primary' : key === 'UNI' ? 'unique' : key === 'MUL' ? 'index' : null,
      }
      tables.get(String(table))?.columns.push(column)
    }
    return {
      tables: [...tables.values()],
      programs: await this.describePrograms(database),
      foreignKeys: await this.describeForeignKeys(database),
    }
  }

  /**
   * The foreign keys a database's tables hold, in one query. A server that does
   * not list them where MySQL does has none to show, and the tables are shown
   * all the same.
   */
  private async describeForeignKeys(database: string): Promise<ForeignKeyInfo[]> {
    const keyRows = await this.internalQuery(
      `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME,
              k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
              r.DELETE_RULE, r.UPDATE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = ?
       ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [database],
    ).catch((error: DriverError): unknown[][] => {
      // The server refused the question. Anything else, such as a lost connection, is passed on.
      if (error.code?.startsWith('ER_')) return []
      throw error
    })

    // One row per column, so the rows of a key follow each other.
    const keys = new Map<string, ForeignKeyInfo>()
    for (const [table, name, column, toSchema, toTable, toColumn, onDelete, onUpdate] of keyRows) {
      const id = JSON.stringify([String(table), String(name)])
      let key = keys.get(id)
      if (!key) {
        key = {
          name: String(name),
          table: { database, table: String(table) },
          columns: [],
          references: { database: String(toSchema), table: String(toTable), columns: [] },
          onDelete: referenceAction(onDelete),
          onUpdate: referenceAction(onUpdate),
        }
        keys.set(id, key)
      }
      key.columns.push(String(column))
      key.references.columns.push(String(toColumn))
    }
    return [...keys.values()]
  }

  /**
   * The procedures, functions, triggers and events of a database. A server that
   * does not keep them where MySQL does has none to show, and the tables are
   * shown all the same.
   */
  private async describePrograms(database: string): Promise<ProgramInfo[]> {
    const read = (sql: string) =>
      this.internalQuery(sql, [database]).catch((error: DriverError): unknown[][] => {
        // The server refused the question. Anything else, such as a lost connection, is passed on.
        if (error.code?.startsWith('ER_')) return []
        throw error
      })
    const routineRows = await read(
      `SELECT r.ROUTINE_NAME, r.ROUTINE_TYPE, r.DTD_IDENTIFIER, r.ROUTINE_COMMENT,
              p.PARAMETER_NAME, p.PARAMETER_MODE, p.DTD_IDENTIFIER
       FROM information_schema.ROUTINES r
       LEFT JOIN information_schema.PARAMETERS p
         ON p.SPECIFIC_SCHEMA = r.ROUTINE_SCHEMA AND p.SPECIFIC_NAME = r.SPECIFIC_NAME
        AND p.ROUTINE_TYPE = r.ROUTINE_TYPE AND p.ORDINAL_POSITION > 0
       WHERE r.ROUTINE_SCHEMA = ? AND r.ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')
       ORDER BY r.ROUTINE_NAME, r.ROUTINE_TYPE, p.ORDINAL_POSITION`,
    )
    const triggerRows = await read(
      `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
    )
    const eventRows = await read(
      `SELECT EVENT_NAME, EVENT_TYPE, EXECUTE_AT, INTERVAL_VALUE, INTERVAL_FIELD, STATUS, EVENT_COMMENT
       FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`,
    )

    const programs: ProgramInfo[] = []
    // One row per parameter, so a routine's rows follow each other.
    const routines = new Map<string, RoutineInfo>()
    for (const [name, type, returns, comment, parameter, mode, dataType] of routineRows) {
      const kind = String(type).toUpperCase() === 'FUNCTION' ? 'function' : 'procedure'
      const key = JSON.stringify([kind, String(name)])
      let routine = routines.get(key)
      if (!routine) {
        routine = {
          kind,
          name: String(name),
          parameters: [],
          ...(kind === 'function' && returns != null ? { returns: String(returns) } : {}),
          comment: comment == null ? '' : String(comment),
        }
        routines.set(key, routine)
        programs.push(routine)
      }
      if (parameter != null) routine.parameters.push(toParameter(parameter, mode, dataType))
    }
    for (const [name, table, timing, event] of triggerRows) {
      programs.push({
        kind: 'trigger',
        name: String(name),
        table: String(table),
        timing: String(timing).toLowerCase() === 'after' ? 'after' : 'before',
        event: lowerOneOf(event, ['insert', 'update', 'delete'] as const) ?? 'insert',
      })
    }
    for (const [name, type, at, every, unit, status, comment] of eventRows) {
      programs.push({
        kind: 'event',
        name: String(name),
        schedule: eventSchedule(String(type), at, every, unit),
        enabled: String(status).toUpperCase() === 'ENABLED',
        comment: comment == null ? '' : String(comment),
      })
    }
    return programs
  }

  async setDatabase(database: string): Promise<void> {
    await this.internalQuery(`USE ${quoteIdentifier(database)}`)
    this.currentDatabase = database
  }

  async execute(sql: string, options: ExecuteOptions): Promise<StatementResult> {
    const started = performance.now()
    const elapsed = () => Math.round((performance.now() - started) * 10) / 10
    try {
      this.assertOpen()
      // What the server's read-only mode lets through, and would not stop, is not sent at all.
      const refused = this.readOnly ? readOnlyRefusal(sql) : null
      if (refused) throw new DriverError(refused, 'READ_ONLY')
      this.begin()
      await this.settle()
      const offset = Math.max(0, Math.floor(options.offset ?? 0))
      // One extra row tells us whether the result was cut short. A statement that writes its
      // rows to a file has no result to cut, and the limit would cut the file instead. A later
      // page needs the rows before it too, so the limit reaches past them.
      await this.setSelectLimit(writesFile(sql) ? null : offset + options.rowLimit + 1)
      if (this.cancelRequested) {
        throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
      }
      // The limit already ends the result one row past what is shown. Only a statement that
      // sets its own limit, or returns rows some other way, can run past that.
      const cap = Math.max(HARD_ROW_CAP, options.rowLimit + 1)
      const outcome = offset > 0 ? await this.runPage(sql, offset, options.rowLimit + 1) : await this.runStatement(sql, cap)
      const durationMs = elapsed()
      this.running = false
      // What follows are our own questions, and a kill sent for the statement must not reach them.
      await this.settle()

      if (/^\s*use\s/i.test(sql)) await this.refreshDatabase()
      const transaction = await this.transactionOpen(outcome.kind === 'rows' && isQuery(sql))

      const session = {
        database: this.currentDatabase,
        transaction,
        backslashEscapes: this.escapes,
        ...this.commitMode(),
      }

      if (outcome.kind === 'ok') return { ...outcome, durationMs, ...session }

      if (!outcome.truncated && outcome.rows.length === options.rowLimit + 1) {
        outcome.rows.pop()
        outcome.truncated = true
      }
      // A later page holds as many rows as the limit allows, even of a statement whose own LIMIT is larger.
      if (offset > 0 && outcome.rows.length > options.rowLimit) {
        outcome.rows.length = options.rowLimit
        outcome.truncated = true
      }
      const { fields, passed: _passed, ...rows } = outcome
      // Looked up after the clock stops: it is our question, not part of the statement.
      // The statement itself succeeded, so nothing that goes wrong here may turn it into a failure.
      const editing = await this.describeEditing(sql, fields, rows.columns, rows.rows).catch(() => ({
        readOnly: 'It could not be worked out whether these rows can be edited.',
      }))
      // Only a statement that just reads may be run again for another page. A procedure that
      // returns rows may also change some, and the next page would change them again.
      const paging = { ...(offset > 0 ? { offset } : {}), ...(isQuery(sql) ? { pageable: true } : {}) }
      return { ...rows, ...paging, ...editing, durationMs, ...session }
    } catch (error) {
      this.running = false
      const failure = error as MysqlError
      if (failure.fatal) this.closed = true
      const durationMs = elapsed()
      // A failure can end a transaction, as a deadlock does, or leave one open that a procedure
      // started. A stop may still be on its way, and must not land on the question either.
      if (!this.closed) await this.settle().catch(() => {})
      return {
        kind: 'error',
        message: this.said(failure, 'The statement failed.'),
        code: failure.code,
        ...(this.closed ? { connectionLost: true } : {}),
        durationMs,
        database: this.currentDatabase,
        transaction: await this.transactionOpen(isQuery(sql)),
        backslashEscapes: this.escapes,
        ...this.commitMode(),
      }
    }
  }

  async cancel(): Promise<void> {
    if (!this.running || this.closed) return
    this.cancelRequested = true
    const threadId = this.connection.threadId
    if (threadId == null) return
    const kill = this.kill(this.started, Number(threadId))
    const pending = kill.then(
      () => {},
      () => {},
    )
    this.kills.add(pending)
    void pending.then(() => this.kills.delete(pending))
    await kill
  }

  /**
   * Reads `count` rows of a statement's result from row `offset` on. Where a
   * LIMIT can be put after the query, the server passes over the rows before the
   * page and sends only the page. Otherwise, or if the server will not take the
   * statement with one, every row up to the page is read here and let go.
   * Either way no more than `count` rows are kept: a statement with a LIMIT of
   * its own is not held to the session's limit on rows.
   */
  private async runPage(sql: string, offset: number, count: number): Promise<Outcome> {
    const paged = pagedQuery(sql, offset, count)
    if (paged) {
      try {
        return await this.runStatement(paged, count)
      } catch (error) {
        if ((error as MysqlError).errno !== ER_PARSE_ERROR) throw error
      }
    }
    return this.runStatement(sql, count, offset)
  }

  async countRows(sql: string): Promise<RowCount> {
    // Counting runs the statement again. One that writes its rows to a file would write the file again.
    if (!isQuery(sql) || writesFile(sql)) {
      throw new DriverError('Only the rows of a statement that just reads can be counted, since it has to run again.')
    }
    // Read to the end, every row it returns would stay locked until the transaction ends, not just those on screen.
    if (locksRows(sql)) {
      throw new DriverError(
        'This statement locks the rows it reads, and counting them would lock every one of them until the ' +
          'transaction ends. Count them with a statement that does not lock, such as the same query without FOR UPDATE.',
      )
    }
    this.assertOpen()
    this.begin()
    try {
      await this.settle()
      await this.setSelectLimit(null)
      if (this.cancelRequested) {
        throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
      }
      let counted: number | null = null
      try {
        // The server counts, and sends back one number instead of the rows.
        const rows = await queryRows(this.connection, `SELECT COUNT(*) FROM (\n${statementBody(sql)}\n) AS counted`)
        counted = Number(rows[0]?.[0] ?? 0)
      } catch (error) {
        if (!CANNOT_NEST.has((error as MysqlError).errno ?? 0)) throw error
      }
      if (counted === null) {
        // Some queries cannot stand inside another, such as one that returns two columns of the
        // same name. Their rows are read to the end and counted here, and none of them is kept.
        const outcome = await this.runStatement(sql, 0, Number.MAX_SAFE_INTEGER)
        counted = outcome.kind === 'rows' ? outcome.passed : 0
      }
      this.running = false
      await this.settle()
      // With autocommit off, reading opens a transaction, and the tab has to show it.
      return { rows: counted, transaction: await this.transactionOpen(true) }
    } catch (error) {
      const failure = error as MysqlError
      if (failure.fatal) this.closed = true
      throw new DriverError(failure.sqlMessage || failure.message || 'The rows could not be counted.', failure.code)
    } finally {
      this.running = false
      // A stop may still be on its way, and must not land on what runs next.
      if (!this.closed) await this.settle().catch(() => {})
    }
  }

  async explain(sql: string, options: ExplainOptions): Promise<ExplainResult> {
    /** Measuring the statement would run it, and it does more than read. */
    const measuresMore = options.analyze && (!isQuery(sql) || locksRows(sql))
    // On a read-only session there is no question to ask: it is refused below.
    if (measuresMore && !options.confirmed && !this.readOnly) {
      return {
        kind: 'unconfirmed',
        reason: locksRows(sql)
          ? 'Explain Analyze runs the statement to measure it, and this one locks the rows it reads until its ' +
            'transaction ends.'
          : 'Explain Analyze runs the statement to measure it, and this one does more than read: running it may ' +
            'change data.',
      }
    }
    const started = performance.now()
    const elapsed = () => Math.round((performance.now() - started) * 10) / 10
    /** The JSON version the session had, while it is set to another one for the plan. */
    let restore = null as string | null
    try {
      this.assertOpen()
      if (measuresMore && this.readOnly) {
        throw new DriverError(
          'This connection is read-only, and Explain Analyze runs the statement to measure it. This one does more ' +
            'than read.',
          'READ_ONLY',
        )
      }
      if (!explainable(sql)) {
        throw new DriverError(
          'MySQL explains SELECT, TABLE, INSERT, REPLACE, UPDATE and DELETE statements. This statement is none of ' +
            'them, so there is no plan to show.',
          'NOT_EXPLAINABLE',
        )
      }
      this.begin()
      await this.settle()
      // A row limit would be planned as part of the statement, and would cut a measured one short.
      await this.setSelectLimit(null)
      const body = statementBody(sql)
      const answer = async (statement: string) => {
        if (this.cancelRequested) {
          throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
        }
        const said = (await queryRows(this.connection, statement))[0]?.[0]
        if (typeof said !== 'string') throw new DriverError('MySQL answered with no plan.', 'NO_PLAN')
        return said
      }
      /** Has the session write JSON in `version`, which the server has unless it is older than 8.3. */
      const useVersion = async (version: number) => {
        const [now] = (await queryRows(this.connection, 'SELECT @@SESSION.explain_json_format_version'))[0] ?? []
        if (String(now) === String(version)) return
        await queryRows(this.connection, `SET @@SESSION.explain_json_format_version = ${version}`)
        restore ??= String(now)
      }
      const version2 = await useVersion(2).then(
        () => true,
        (error: MysqlError) => {
          if (error.errno === ER_UNKNOWN_SYSTEM_VARIABLE) return false
          throw error
        },
      )
      /** The classic plan, for a statement MySQL does not run as a tree, or a server that cannot write one. */
      const classic = async () => {
        if (version2) await useVersion(1)
        return planFromJson(await answer(`EXPLAIN FORMAT=JSON ${body}`), false)
      }
      let plan: QueryPlan
      if (!options.analyze) {
        const raw = await answer(`EXPLAIN FORMAT=JSON ${body}`)
        plan = version2 && jsonHasNoTree(raw) ? await classic() : planFromJson(raw, false)
      } else if (version2) {
        const raw = await answer(`EXPLAIN ANALYZE FORMAT=JSON ${body}`)
        plan = jsonHasNoTree(raw) ? { ...(await classic()), notes: [NO_TREE] } : planFromJson(raw, true)
      } else {
        const measure = analyzeAsText(this.serverVersion)
        if (!measure) {
          throw new DriverError(
            `Explain Analyze needs MySQL 8.0.18 or later, and this server is ${this.serverVersion || 'older'}. ` +
              'Explain shows the plan without running the statement.',
            'NOT_SUPPORTED',
          )
        }
        const raw = await answer(`${measure} ${body}`)
        plan = textHasNoTree(raw) ? { ...(await classic()), notes: [NO_TREE] } : planFromTree(raw)
      }
      // MySQL answers a stopped EXPLAIN ANALYZE with what it measured until then. A kill is sent only while it runs.
      if (options.analyze && plan.measured && this.strayKill) {
        plan.notes.push('Stopped before it finished. The measures cover only what ran until then.')
      }
      if (options.analyze && !plan.measured && plan.notes.length === 0) {
        plan.notes.push('MySQL plans this statement without running it, even when asked to measure it, so these are its estimates.')
      }
      const durationMs = elapsed()
      this.running = false
      // What follows are our own statements, and a kill sent for the plan must not reach them.
      await this.settle()
      if (restore !== null) {
        await queryRows(this.connection, `SET @@SESSION.explain_json_format_version = ${Number(restore)}`)
        restore = null
      }
      const transaction = await this.transactionOpen(!options.analyze || isQuery(sql))
      return {
        kind: 'plan',
        plan,
        durationMs,
        database: this.currentDatabase,
        transaction,
        backslashEscapes: this.escapes,
      }
    } catch (error) {
      this.running = false
      const failure = error as MysqlError
      if (failure.fatal) this.closed = true
      const durationMs = elapsed()
      if (!this.closed) {
        await this.settle().catch(() => {})
        if (restore !== null) {
          await queryRows(this.connection, `SET @@SESSION.explain_json_format_version = ${Number(restore)}`).catch(() => {})
        }
      }
      return {
        kind: 'error',
        message: this.said(
          failure,
          'The plan could not be made.',
          'and MySQL does not plan a statement that would change data in a read-only session, even without running it',
        ),
        code: failure.code,
        ...(this.closed ? { connectionLost: true } : {}),
        durationMs,
        database: this.currentDatabase,
        transaction: await this.transactionOpen(!options.analyze || isQuery(sql)),
        backslashEscapes: this.escapes,
      }
    } finally {
      this.running = false
    }
  }

  /** Interrupts statement number `target` of this session, if it is still the one running. */
  private async kill(target: number, threadId: number): Promise<void> {
    // KILL QUERY has to come from another connection; this one is busy.
    const side = await openConnection({ ...this.params, database: undefined })
    try {
      // Opening that connection took a moment. If the statement ended meanwhile, a kill
      // sent now would find nothing, or whatever this session runs next.
      if (!this.running || this.started !== target || this.closed) return
      this.strayKill = true
      await queryRows(side, `KILL QUERY ${threadId}`)
    } finally {
      side.destroy()
    }
  }

  /** Marks the start of a statement that cancel() can interrupt. */
  private begin(): void {
    this.running = true
    this.started += 1
    this.cancelRequested = false
    this.statusIsCurrent = false
  }

  /**
   * Whether the session has a transaction open now. The server says so with
   * every answer except a set of rows, so after rows it is asked, with a
   * statement that does nothing. Not when it could not have changed: outside a
   * transaction, with each statement committed by itself, a query that only
   * reads cannot open one.
   */
  private async transactionOpen(onlyRead: boolean): Promise<boolean> {
    if (this.closed) return false
    const idle =
      this.status !== null && (this.status & STATUS_AUTOCOMMIT) !== 0 && (this.status & STATUS_IN_TRANSACTION) === 0
    if (!this.statusIsCurrent && !(onlyRead && idle)) {
      try {
        this.noteStatus((await runCommand(this.connection, 'DO 0')).serverStatus)
      } catch {
        // What was last known stands.
      }
    }
    return this.status !== null && (this.status & STATUS_IN_TRANSACTION) !== 0
  }

  /**
   * Keeps a kill meant for one statement from reaching another. A kill travels on
   * a connection of its own, so it can arrive after its statement has ended, and
   * some servers then hold it for whatever this connection runs next. So a kill
   * that is on its way is waited for, and a statement that does nothing is run to take it.
   */
  private async settle(): Promise<void> {
    while (this.kills.size > 0) await Promise.all(this.kills)
    if (!this.strayKill) return
    this.strayKill = false
    await queryRows(this.connection, 'DO 0').catch(() => {})
  }

  async tableQuery(table: TableRef, view?: TableView): Promise<string> {
    if (!view?.orderBy.trim()) return tableQuery(table, view)
    // Rows that sort alike come back in no set order, and it can differ from one run to the next: one page
    // could show a row the page before it showed too, and miss another. A unique key after the order settles it.
    const shape = await this.tableShape(table).catch(() => null)
    const key = shape?.keys.find((each) => each.parts.every((part) => part.column !== null && !part.nullable))
    return tableQuery(table, view, key?.parts.map((part) => part.column!) ?? [])
  }

  async changeView(view: TableView, change: ViewChange): Promise<TableView> {
    return changedView(view, change, await this.sqlMode())
  }

  async planEdits(request: EditRequest): Promise<string[]> {
    return editStatements(request, await this.sqlMode())
  }

  async rowsAsSql(request: RowsAsSql): Promise<string> {
    // Written to be run anywhere, so how this session reads a string does not come into it.
    return rowsAsSql(request)
  }

  async applyEdits(statements: string[]): Promise<SaveResult> {
    const started = performance.now()
    const elapsed = () => Math.round((performance.now() - started) * 10) / 10
    let inTransaction = false
    /**
     * True when the statements run inside a transaction the save did not open: one the session had open, or
     * would open for them because it does not commit each statement by itself. They are not committed then.
     */
    let inside = false
    /** True from the moment COMMIT is sent until the server has answered it. */
    let committing = false
    /** True once a statement has been sent, and with it whatever a trigger does when it runs. */
    let sent = false
    /** The statement being run, while one is. */
    let at: number | undefined
    const insertIds: (string | null)[] = []
    try {
      this.assertOpen()
      if (this.readOnly) {
        throw new DriverError('This connection is read-only, so nothing can be saved through it.', 'READ_ONLY')
      }
      this.begin()
      await this.settle()

      // START TRANSACTION would quietly commit a transaction this session already has open, and a COMMIT would
      // commit what the tab changed before the save. Inside one, a savepoint keeps the save whole instead.
      // A status that says nothing is taken for a transaction: nothing is committed that should not be.
      const before = (await runCommand(this.connection, 'DO 0')).serverStatus ?? 0
      inside = (before & STATUS_IN_TRANSACTION) !== 0 || (before & STATUS_AUTOCOMMIT) === 0

      // Anything else could commit on its own, such as an ALTER TABLE, and break the promise of all or nothing.
      at = statements.findIndex((sql) => !isEditStatement(sql))
      if (at >= 0) throw new DriverError('The statement is not a change to one row of a table.', 'NOT_A_CHANGE')
      at = undefined

      await runCommand(this.connection, inside ? `SAVEPOINT ${SAVEPOINT}` : 'START TRANSACTION')
      inTransaction = true
      for (const [index, sql] of statements.entries()) {
        at = index
        if (this.cancelRequested) {
          throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
        }
        sent = true
        const header = await runCommand(this.connection, sql)
        // A lenient server stores a value it had to cut or change and only warns about it.
        if (header.warningStatus) {
          const warnings = await queryRows(this.connection, 'SHOW WARNINGS LIMIT 3')
          const said = warnings.map((warning) => String(warning[2])).join(' ')
          throw new DriverError(`The server raised a warning: ${said || 'no details given.'}`, 'WARNING')
        }
        const reached = rowsReached(header)
        const adds = isInsert(sql)
        if (reached !== 1) {
          throw new DriverError(
            adds
              ? `The statement added ${reached} rows instead of one.`
              : reached === 0
                ? 'The statement matched no row. The row may have been changed or deleted since it was loaded.'
                : `The statement matched ${reached} rows instead of one.`,
            'ROW_COUNT',
          )
        }
        insertIds.push(adds ? generatedId(header) : null)
      }
      at = undefined
      // From here a kill could only land on the COMMIT. So none is sent any more, one that is
      // on its way is waited for, and a save that was stopped in time is not committed.
      this.running = false
      await this.settle()
      if (this.cancelRequested) {
        throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
      }
      if (inside) {
        await runCommand(this.connection, `RELEASE SAVEPOINT ${SAVEPOINT}`)
        inTransaction = false
        return { ok: true, durationMs: elapsed(), insertIds, uncommitted: true }
      }
      committing = true
      await runCommand(this.connection, 'COMMIT')
      committing = false
      inTransaction = false
      return { ok: true, durationMs: elapsed(), insertIds }
    } catch (error) {
      const failure = error as MysqlError
      if (failure.fatal) this.closed = true
      // The same goes for the ROLLBACK: interrupted, it would leave the transaction open.
      this.running = false
      await this.settle()
      let notUndone: string | undefined
      /** True when the transaction the save ran inside is gone, with what the tab had changed in it before. */
      let wholeTransaction = false
      if (committing && this.closed) {
        notUndone =
          'The connection failed while the changes were being committed, so it is not known whether they were ' +
          'stored. Run the statement again to see what the table holds now.'
      } else if (inTransaction && inside) {
        const back = await this.rollBackTo(sent)
        notUndone = back.notUndone
        wholeTransaction = back.wholeTransaction
      } else if (inTransaction) {
        notUndone = await this.rollBack(sent)
      }
      const said = failure.sqlMessage || failure.message || 'The save failed.'
      return {
        ok: false,
        message: wholeTransaction
          ? `${said} The server rolled back the whole transaction, and with it everything this tab had changed ` +
            'in it before the save.'
          : said,
        code: failure.code,
        statement: at,
        ...(this.closed ? { connectionLost: true } : {}),
        ...(notUndone ? { notUndone } : {}),
        durationMs: elapsed(),
        transaction: await this.transactionOpen(false),
      }
    } finally {
      this.running = false
    }
  }

  /**
   * Takes back what a save has done so far. Says so when that cannot be taken
   * for done: a table that keeps no transactions, written to by the statements
   * or by a trigger they set off, holds on to what it got. The server warns of
   * that when it rolls back. `sent` says whether any statement of the save had
   * been sent at all.
   */
  private async rollBack(sent: boolean): Promise<string | undefined> {
    try {
      const undone = await runCommand(this.connection, 'ROLLBACK')
      if (!undone.warningStatus) return undefined
      const warnings = await queryRows(this.connection, 'SHOW WARNINGS LIMIT 3')
      const said = warnings.map((warning) => String(warning[2])).join(' ')
      return `The server could not undo all of it. It said: ${said || 'nothing more.'}`
    } catch {
      // The connection is gone. The server rolls back what a connection leaves open, so the
      // changes to the table itself are undone. But nobody is left to hear its warning.
      if (!sent) return undefined
      return (
        'The connection failed before the server could say that everything was undone. It takes back what the ' +
        'statements changed in the table when a connection ends. What a trigger may have written to a table ' +
        'that keeps no transactions stays, and it is not known whether one did.'
      )
    }
  }

  /**
   * Takes back what a save inside a transaction has done so far, and only that:
   * what the tab changed in the transaction before the save stays. Says when
   * more went: the server rolls back the whole transaction after a deadlock,
   * and whatever a connection leaves open when it fails.
   */
  private async rollBackTo(sent: boolean): Promise<{ notUndone?: string; wholeTransaction: boolean }> {
    try {
      const undone = await runCommand(this.connection, `ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
      await runCommand(this.connection, `RELEASE SAVEPOINT ${SAVEPOINT}`).catch(() => {})
      if (!undone.warningStatus) return { wholeTransaction: false }
      const warnings = await queryRows(this.connection, 'SHOW WARNINGS LIMIT 3')
      const said = warnings.map((warning) => String(warning[2])).join(' ')
      return {
        notUndone: `The server could not undo all of it. It said: ${said || 'nothing more.'}`,
        wholeTransaction: false,
      }
    } catch (error) {
      if ((error as MysqlError).errno === ER_SP_DOES_NOT_EXIST) return { wholeTransaction: true }
      // The connection is gone, and the transaction with it, as `rollBack` says.
      return {
        wholeTransaction: true,
        ...(sent
          ? {
              notUndone:
                'The connection failed before the server could say that everything was undone. It takes back ' +
                'what the statements changed in the table when a connection ends. What a trigger may have ' +
                'written to a table that keeps no transactions stays, and it is not known whether one did.',
            }
          : {}),
      }
    }
  }

  async transaction(step: TransactionStep): Promise<StatementResult> {
    // SET autocommit = 1 commits the transaction that is open. Asked here, not taken from the last answer,
    // since a transaction can have been opened by something the tab never saw the end of.
    if (step === 'autocommit' && !this.closed) {
      await this.settle().catch(() => {})
      this.statusIsCurrent = false
      if (await this.transactionOpen(false)) {
        return {
          kind: 'error',
          message:
            'Turning auto-commit on would commit the transaction that is open. Commit it or roll it back ' +
            'first, then turn auto-commit on.',
          code: 'IN_TRANSACTION',
          durationMs: 0,
          database: this.currentDatabase,
          transaction: true,
          backslashEscapes: this.escapes,
          ...this.commitMode(),
        }
      }
    }
    return this.execute(TRANSACTION_STATEMENTS[step], { rowLimit: 1 })
  }

  async describeTable(table: TableRef): Promise<TableDesign> {
    const rows = await this.internalQuery(`SHOW CREATE TABLE ${quoteTable(table)}`)
    const written = rows[0]?.[1]
    // For a view the same statement answers with the view's own definition.
    if (typeof written !== 'string' || !/^CREATE\s+(?:TEMPORARY\s+)?TABLE\s/i.test(written)) {
      throw new DriverError(
        `\`${table.table}\` is a view, not a table. A view is changed by running its CREATE VIEW statement again.`,
        'NOT_A_TABLE',
      )
    }
    return parseCreateTable(written, table.database, await this.sqlMode())
  }

  async planSchemaChange(change: SchemaChange): Promise<SchemaPlan> {
    return schemaPlan(change, { mode: await this.sqlMode(), renamesColumns: renamesColumns(this.serverVersion) })
  }

  async programSource(program: ProgramRef): Promise<ProgramScript> {
    const rows = await this.internalQuery(`SHOW CREATE ${PROGRAM_WORD[program.kind]} ${quoteProgram(program)}`)
    const answer = rows[0] ?? []
    // An event's answer has its time zone between its sql_mode and its definition.
    const definition = answer[program.kind === 'event' ? 3 : 2]
    // The server lists a routine to users who may run it, and shows how it is defined only to some of them.
    if (typeof definition !== 'string') {
      throw new DriverError(
        `The server does not show this user how \`${program.name}\` is defined. It shows that to the ` +
          `${program.kind}'s definer, and to users with the SHOW_ROUTINE privilege.`,
        'NO_DEFINITION',
      )
    }
    const [[sqlMode, timeZone, user] = []] = await this.internalQuery(
      'SELECT @@SESSION.sql_mode, @@SESSION.time_zone, CURRENT_USER()',
    )
    const context: SourceContext = {
      sqlMode: { program: String(answer[1] ?? ''), session: String(sqlMode ?? '') },
      mode: await this.sqlMode(),
    }
    if (program.kind === 'event') context.timeZone = { program: String(answer[2] ?? ''), session: String(timeZone ?? '') }
    const definer = definerOf(definition)
    if (definer && definer !== String(user) && !(await this.mayNameDefiner(String(user)))) context.foreignDefiner = definer
    if (program.kind === 'trigger') {
      const [[table, timing, event, later] = []] = await this.internalQuery(
        `SELECT t.EVENT_OBJECT_TABLE, t.ACTION_TIMING, t.EVENT_MANIPULATION,
                (SELECT COUNT(*) FROM information_schema.TRIGGERS o
                 WHERE o.TRIGGER_SCHEMA = t.TRIGGER_SCHEMA AND o.EVENT_OBJECT_TABLE = t.EVENT_OBJECT_TABLE
                   AND o.ACTION_TIMING = t.ACTION_TIMING AND o.EVENT_MANIPULATION = t.EVENT_MANIPULATION
                   AND o.ACTION_ORDER > t.ACTION_ORDER)
         FROM information_schema.TRIGGERS t WHERE t.TRIGGER_SCHEMA = ? AND t.TRIGGER_NAME = ?`,
        [program.database, program.name],
      )
      const change = lowerOneOf(event, ['insert', 'update', 'delete'] as const)
      if (Number(later) > 0 && change) {
        context.triggersAfter = {
          table: String(table),
          timing: String(timing).toLowerCase() === 'after' ? 'after' : 'before',
          event: change,
        }
      }
    }
    return sourceScript(program, definition, context)
  }

  /**
   * Whether the user this session signs in as may make a program with someone
   * else as its definer. A privilege that comes through a role is not seen here.
   */
  private async mayNameDefiner(user: string): Promise<boolean> {
    const at = user.lastIndexOf('@')
    if (at < 0) return false
    const grantee = `'${user.slice(0, at)}'@'${user.slice(at + 1)}'`
    const rows = await this.internalQuery(
      `SELECT 1 FROM information_schema.USER_PRIVILEGES
       WHERE GRANTEE = ? AND PRIVILEGE_TYPE IN ('SET_ANY_DEFINER', 'SET_USER_ID', 'SUPER') LIMIT 1`,
      [grantee],
    ).catch((): unknown[][] => [])
    return rows.length > 0
  }

  async programCall(program: ProgramRef): Promise<ProgramScript> {
    if (program.kind !== 'procedure' && program.kind !== 'function') {
      throw new DriverError('Only a procedure or a function can be run. A trigger or an event runs by itself.', 'NOT_A_ROUTINE')
    }
    const rows = await this.internalQuery(
      `SELECT PARAMETER_NAME, PARAMETER_MODE, DTD_IDENTIFIER FROM information_schema.PARAMETERS
       WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = ? AND ROUTINE_TYPE = ? AND ORDINAL_POSITION > 0
       ORDER BY ORDINAL_POSITION`,
      [program.database, program.name, PROGRAM_WORD[program.kind]],
    )
    return callScript(
      program,
      rows.map(([name, mode, dataType]) => toParameter(name, mode, dataType)),
    )
  }

  async importRows(request: ImportRows): Promise<ImportOutcome> {
    if (this.readOnly) {
      return { ok: false, code: 'READ_ONLY', message: 'This connection is read-only, so rows cannot be imported.' }
    }
    if (request.rows.length === 0) return { ok: true, inserted: 0 }
    // Worked out first, so that rows which cannot be written fail before anything runs.
    const columns = await this.importColumns(request.table, request.columns)
    const keeps = await this.keepsRows(request.table)
    const mode = await this.sqlMode()
    const statements = importStatements(request.table, columns, request.rows, mode)
    this.assertOpen()
    this.begin()
    /** True once the savepoint this call's rows are taken back to has been set. */
    let marked = false
    try {
      await this.settle()
      const before = await runCommand(this.connection, 'DO 0')
      this.noteStatus(before.serverStatus)
      if (!((before.serverStatus ?? 0) & STATUS_IN_TRANSACTION)) {
        throw new DriverError(
          'Rows are imported in a transaction, so that a failed import can be taken back, and this session has none open.',
          'NO_TRANSACTION',
        )
      }
      await runCommand(this.connection, `SAVEPOINT ${IMPORT_SAVEPOINT}`)
      marked = true

      let inserted = 0
      let refused: unknown = null
      try {
        for (const statement of statements) {
          this.stopIfAsked()
          inserted += (await this.insertChecked(statement.sql)).affectedRows ?? 0
        }
      } catch (error) {
        if (this.cancelRequested || (error as MysqlError).fatal || isStop(error)) throw error
        refused = error
      }

      if (refused !== null) {
        const back = await runCommand(this.connection, `ROLLBACK TO SAVEPOINT ${IMPORT_SAVEPOINT}`)
        if (back.warningStatus) {
          // A table that keeps no transactions holds on to what the statement added before the row it
          // refused. Added again to find that row, those would be there twice.
          const failure = refused as MysqlError
          return {
            ok: false,
            message: failure.sqlMessage || failure.message || 'The table refused the rows.',
            code: failure.code,
            notUndone:
              'The table cannot take rows back, so whatever this import added before the row it refused stays in it.',
          }
        }
        // The statement says what was wrong, but not always with which row. Added again one row at a
        // time, the first that fails is the one: rows before it are in, as they were in the statement.
        let row: number | undefined
        for (const [at, values] of request.rows.entries()) {
          this.stopIfAsked()
          try {
            await this.insertChecked(importStatements(request.table, columns, [values], mode)[0].sql)
          } catch (error) {
            if (this.cancelRequested || (error as MysqlError).fatal || isStop(error)) throw error
            row = at
            refused = error
            break
          }
        }
        this.running = false
        await this.settle()
        await runCommand(this.connection, `ROLLBACK TO SAVEPOINT ${IMPORT_SAVEPOINT}`)
        const failure = refused as MysqlError
        return {
          ok: false,
          ...(row !== undefined ? { row } : {}),
          message: failure.sqlMessage || failure.message || 'The table refused the rows.',
          code: failure.code,
        }
      }

      // From here a stop could only land on the release. One that came in time still takes the rows back.
      this.running = false
      await this.settle()
      this.stopIfAsked()
      await runCommand(this.connection, `RELEASE SAVEPOINT ${IMPORT_SAVEPOINT}`)
      return { ok: true, inserted, ...(keeps ? { kept: true } : {}) }
    } catch (error) {
      this.running = false
      const failure = error as MysqlError
      if (failure.fatal) this.closed = true
      // The server takes back whatever a connection that ends had not committed.
      if (this.closed) {
        return {
          ok: false,
          message: failure.sqlMessage || failure.message || 'The connection failed.',
          code: failure.code,
          connectionLost: true,
          ...(keeps
            ? {
                notUndone:
                  'The connection failed, and the table cannot take rows back, so whatever this import added before then stays in it.',
              }
            : {}),
        }
      }
      await this.settle().catch(() => {})
      if (!marked) throw error instanceof DriverError ? error : describeError(failure, this.params)
      // A deadlock ends the whole transaction, and the savepoint with it. Then nothing is left to take back.
      const back = await runCommand(this.connection, `ROLLBACK TO SAVEPOINT ${IMPORT_SAVEPOINT}`).catch(() => null)
      const stopped = this.cancelRequested || isStop(error)
      return {
        ok: false,
        message: stopped ? 'The import was stopped.' : failure.sqlMessage || failure.message || 'The rows were not added.',
        code: stopped ? 'ER_QUERY_INTERRUPTED' : failure.code,
        // The server warns when the rollback leaves rows in a table that keeps no transactions.
        ...(back?.warningStatus
          ? {
              notUndone: `The table cannot take rows back, so whatever this import added before it ${
                stopped ? 'was stopped' : 'failed'
              } stays in it.`,
            }
          : {}),
      }
    } finally {
      this.running = false
    }
  }

  /** True when a table keeps no transactions, so that rows added to it stay whatever comes after. */
  private async keepsRows(table: TableRef): Promise<boolean> {
    const rows = await this.internalQuery(
      'SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [table.database, table.table],
    )
    const engine = rows[0]?.[0]
    return typeof engine === 'string' && NO_ROLLBACK.has(engine.toLowerCase())
  }

  async importWarnings(table: TableRef): Promise<string[]> {
    const rows = await this.internalQuery(
      'SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [table.database, table.table],
    )
    // A table that is not there yet will be made with the server's default engine.
    const there = rows.length > 0
    const engine = there ? rows[0][0] : (await this.internalQuery('SELECT @@default_storage_engine'))[0]?.[0]
    if (typeof engine !== 'string' || !NO_ROLLBACK.has(engine.toLowerCase())) return []
    return [
      `\`${table.table}\` ${there ? 'is' : 'will be'} a ${engine} table, and ${engine} cannot take rows back. If ` +
        'the import fails or is stopped part of the way, the rows added until then stay in the table.',
    ]
  }

  /** The columns rows are imported into, with their types. Rejects for a table or a column that is not there. */
  private async importColumns(table: TableRef, names: string[]): Promise<ImportColumn[]> {
    const rows = await this.internalQuery(
      'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [table.database, table.table],
    )
    if (rows.length === 0) {
      throw new DriverError(`There is no table \`${table.table}\` in \`${table.database}\`.`, 'NO_SUCH_TABLE')
    }
    // MySQL takes a column's name in any case.
    const types = new Map(rows.map(([name, type]) => [String(name).toLowerCase(), String(type)]))
    return names.map((name) => {
      const type = types.get(name.toLowerCase())
      if (type === undefined) throw new DriverError(`\`${table.table}\` has no column \`${name}\`.`, 'NO_SUCH_COLUMN')
      return { name, type }
    })
  }

  /** Runs an INSERT, and fails as the statement would have if the server warns that it changed a value. */
  private async insertChecked(sql: string): Promise<OkHeader> {
    const header = await runCommand(this.connection, sql)
    this.noteStatus(header.serverStatus)
    // A lenient server stores a value it had to cut or change, and only warns about it.
    if (header.warningStatus) {
      const warnings = await queryRows(this.connection, 'SHOW WARNINGS LIMIT 3')
      const said = warnings.map((warning) => String(warning[2])).join(' ')
      throw new DriverError(`The server raised a warning: ${said || 'no details given.'}`, 'WARNING')
    }
    return header
  }

  /** Stops what is running when cancel() came before the server was reached. */
  private stopIfAsked(): void {
    if (this.cancelRequested) {
      throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' })
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    // Left running, a statement would carry on and commit on the server with nobody there to see it.
    if (this.running) await this.cancel().catch(() => {})
    this.closed = true
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(() => {
        this.connection.destroy()
        resolve()
      }, 2_000)
      this.connection.end(() => {
        clearTimeout(giveUp)
        resolve()
      })
    })
  }

  /** How this session reads a string, asked each time because a statement may have changed it. */
  private async sqlMode(): Promise<SqlMode> {
    this.assertOpen()
    try {
      await this.settle()
      const rows = await queryRows(this.connection, 'SELECT @@SESSION.sql_mode')
      return { backslashEscapes: !String(rows[0]?.[0] ?? '').toUpperCase().includes('NO_BACKSLASH_ESCAPES') }
    } catch (error) {
      throw describeError(error as MysqlError, this.params)
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new DriverError('The connection to the server is closed.', 'CLOSED')
  }

  /** Runs one of our own queries, free of any row limit set for user statements. */
  private async internalQuery(sql: string, values: unknown[] = []): Promise<unknown[][]> {
    this.assertOpen()
    try {
      await this.settle()
      await this.setSelectLimit(null)
      return await queryRows(this.connection, sql, values)
    } catch (error) {
      throw describeError(error as MysqlError, this.params)
    }
  }

  private async setSelectLimit(limit: number | null): Promise<void> {
    if (this.selectLimit === limit) return
    await queryRows(this.connection, `SET SQL_SELECT_LIMIT = ${limit === null ? 'DEFAULT' : Number(limit)}`)
    this.selectLimit = limit
  }

  /**
   * Decides whether the rows of a result can be changed, and by which key.
   *
   * The server says where each column comes from, but it is not always the
   * whole truth: for a subquery or a view it can name an alias as if it were
   * the table. So this takes the cautious reading of everything it is told. A
   * table has to be read under its own name, every column has to exist in it,
   * and the key columns have to arrive still marked as part of a key, which
   * they are not once the server has copied the rows into a temporary table.
   */
  private async describeEditing(
    sql: string,
    fields: FieldLike[],
    columns: ResultColumn[],
    rows: CellValue[][],
  ): Promise<Pick<RowsResult, 'editing' | 'readOnly'>> {
    if (!isQuery(sql)) return { readOnly: 'Only the rows of a SELECT can be edited.' }

    const stored = columns.flatMap((column, index) => (column.source ? [index] : []))
    const table = columns[stored[0]]?.source
    if (!table) return { readOnly: 'These values are not read straight from a table.' }

    const alias = fields[stored[0]].table
    const oneTable = stored.every((index) => {
      const source = columns[index].source!
      return source.database === table.database && source.table === table.table && fields[index].table === alias
    })
    if (!oneTable) return { readOnly: 'These rows combine more than one table.' }
    if (alias !== table.table) {
      return {
        readOnly:
          `The query reads \`${table.table}\` under another name (\`${alias}\`): an alias, a view or a subquery. ` +
          'Rows can be edited when the table is read under its own name.',
      }
    }
    // Its own name is not proof either. A subquery or a WITH clause can be given the table's
    // name, and the server then passes off what that returns as the table's columns.
    if (givesNameAway(sql, table.table)) {
      return {
        readOnly:
          `The query gives the name \`${table.table}\` to a subquery or a WITH clause, so these may not be the ` +
          "table's rows as it stores them. Rows can be edited when the table is read directly.",
      }
    }

    let shape: TableShape
    try {
      shape = await this.tableShape(table)
    } catch {
      return { readOnly: `The keys of \`${table.table}\` could not be read.` }
    }
    if (!stored.every((index) => shape.columns.has(columns[index].source!.column.toLowerCase()))) {
      return { readOnly: 'These values are not read straight from a table.' }
    }
    if (shape.engine && NO_ROLLBACK.has(shape.engine.toLowerCase())) {
      return {
        readOnly:
          `\`${table.table}\` is a ${shape.engine} table, and ${shape.engine} cannot undo a change. A save that ` +
          'stopped part way would leave some of it behind, so its rows are changed with statements instead.',
      }
    }

    const find = (name: string) =>
      stored.find((index) => columns[index].source!.column.toLowerCase() === name.toLowerCase())
    // A nullable column, or an expression, cannot pick out one row.
    const usable = shape.keys.filter((key) => key.parts.every((part) => part.column !== null && !part.nullable))
    if (usable.length === 0) {
      return {
        readOnly: `\`${table.table}\` has no primary key or unique key, so one row cannot be told from another.`,
      }
    }

    let copied = false
    let cutShort = false
    for (const key of usable) {
      const found = key.parts.map((part) => find(part.column!))
      if (found.some((index) => index === undefined)) continue
      const keyColumns = found as number[]
      // Comparing against a FLOAT or DOUBLE does not reliably find the row again.
      if (keyColumns.some((index) => /^(FLOAT|DOUBLE)/.test(columns[index].dbType))) continue
      if (!keyColumns.every((index) => flagsOf(fields[index]) & FLAG_PART_OF_KEY)) {
        copied = true
        continue
      }
      // A binary key identifies a row only if all of it was loaded, for every row.
      if (rows.some((row) => keyColumns.some((index) => isCutShort(row[index])))) {
        cutShort = true
        continue
      }
      // A join can return one row of the table several times. Each copy could then be given
      // a different value, and the save would keep the last one and say nothing.
      if (repeatsKey(rows, keyColumns)) {
        return {
          readOnly:
            `Some rows of \`${table.table}\` appear more than once here, as a join can make them. ` +
            'Rows can be edited when each appears once.',
        }
      }
      const nameOf = (index: number) => columns[index].source!.column.toLowerCase()
      const editable = stored.filter(
        (index) => columns[index].kind !== 'binary' && !shape.generated.has(nameOf(index)),
      )
      return {
        editing: {
          table: { database: table.database, table: table.table },
          key: keyColumns,
          editable,
          nullable: editable.filter((index) => !(flagsOf(fields[index]) & FLAG_NOT_NULL)),
          ...this.describeAdding(table, shape, columns, stored, editable),
        },
      }
    }

    if (cutShort) {
      return {
        readOnly:
          `The key of \`${table.table}\` is a binary value longer than the ${BINARY_PREVIEW_BYTES} bytes that ` +
          'are loaded of it, so a row could not be found again.',
      }
    }
    if (copied) {
      return {
        readOnly:
          'The server gathered these rows in a temporary table before returning them, so it no longer says which ' +
          'row each one is. Grouping, window functions and some subqueries and sorts do this.',
      }
    }
    const wanted = usable[0].parts.map((part) => part.column!)
    return {
      readOnly:
        `To edit these rows, add ${nameList(wanted)} to the query. ` +
        `${wanted.length > 1 ? 'Together they identify' : 'It identifies'} a row of \`${table.table}\`.`,
    }
  }

  /**
   * Decides whether a row can be added through a result. It can as long as the
   * result can give a value to every column that has to be given one. Whether a
   * value is in fact given is left to the server at save time: a trigger may
   * fill a column in, and only the server knows.
   */
  private describeAdding(
    table: TableRef,
    shape: TableShape,
    columns: ResultColumn[],
    /** The columns of the result that are stored in the table. */
    stored: number[],
    editable: number[],
  ): Pick<ResultEditing, 'adding' | 'cannotAdd'> {
    const nameOf = (index: number) => columns[index].source!.column.toLowerCase()
    const shown = new Set(stored.map(nameOf))
    const settable = new Set(editable.map(nameOf))

    const hidden = shape.required.filter((name) => !shown.has(name.toLowerCase()))
    if (hidden.length > 0) {
      const names =
        hidden.length > 4
          ? `${hidden.slice(0, 3).map((name) => `\`${name}\``).join(', ')} and ${hidden.length - 3} other columns`
          : nameList(hidden)
      return {
        cannotAdd:
          `To add rows here, add ${names} to the query. ` +
          `A new row of \`${table.table}\` needs a value for ${hidden.length > 1 ? 'each of them' : 'it'}.`,
      }
    }
    const fixed = shape.required.filter((name) => !settable.has(name.toLowerCase()))
    if (fixed.length > 0) {
      return {
        cannotAdd:
          `A new row of \`${table.table}\` needs a value for ${nameList(fixed)}, ` +
          'and a binary value cannot be typed here.',
      }
    }

    const required = new Set(shape.required.map((name) => name.toLowerCase()))
    return {
      adding: {
        required: editable.filter((index) => required.has(nameOf(index))),
        auto: editable.filter((index) => shape.auto.has(nameOf(index))),
      },
    }
  }

  /** One round trip for everything. A row with no index name describes a column, and names the table's engine. */
  private async tableShape(table: TableRef): Promise<TableShape> {
    const rows = await queryRows(
      this.connection,
      `(SELECT INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NULLABLE, NULL
          FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0)
       UNION ALL
       (SELECT NULL, ORDINAL_POSITION, COLUMN_NAME,
               CASE WHEN GENERATION_EXPRESSION <> '' THEN 'GENERATED'
                    WHEN EXTRA LIKE '%auto_increment%' THEN 'AUTO'
                    WHEN IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL THEN 'REQUIRED'
                    ELSE '' END,
               (SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?)
          FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?)
       LIMIT 100000`,
      [table.database, table.table, table.database, table.table, table.database, table.table],
    )

    const shape: TableShape = {
      columns: new Set(),
      generated: new Set(),
      auto: new Set(),
      required: [],
      keys: [],
      engine: null,
    }
    const parts = new Map<string, { position: number; column: string | null; nullable: boolean }[]>()
    const required: { name: string; position: number }[] = []
    for (const [index, position, column, note, engine] of rows) {
      if (index === null) {
        const name = String(column).toLowerCase()
        shape.columns.add(name)
        // Every column row carries it, and says the same.
        if (typeof engine === 'string') shape.engine = engine
        if (note === 'GENERATED') shape.generated.add(name)
        else if (note === 'AUTO') shape.auto.add(name)
        else if (note === 'REQUIRED') required.push({ name: String(column), position: Number(position) })
      } else {
        const list = parts.get(String(index)) ?? []
        list.push({
          position: Number(position),
          column: column === null ? null : String(column),
          nullable: String(note).toUpperCase() === 'YES',
        })
        parts.set(String(index), list)
      }
    }
    // In the order the table has them, which is the order a person knows them in.
    shape.required = required.sort((a, b) => a.position - b.position).map(({ name }) => name)
    shape.keys = [...parts]
      .map(([name, list]) => ({ name, parts: list.sort((a, b) => a.position - b.position) }))
      // The primary key first; after it, the same order every time.
      .sort((a, b) => Number(b.name === 'PRIMARY') - Number(a.name === 'PRIMARY') || a.name.localeCompare(b.name))
    return shape
  }

  private async refreshDatabase(): Promise<void> {
    const rows = await queryRows(this.connection, 'SELECT DATABASE()')
    const name = rows[0]?.[0]
    this.currentDatabase = typeof name === 'string' ? name : null
  }

  /**
   * Streams one statement. Only the first result set is kept; a stored
   * procedure that returns several still runs to completion. Its first `skip`
   * rows are read and let go, and past `cap` rows kept the statement is interrupted.
   */
  private runStatement(sql: string, cap: number, skip = 0): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      let columns: ResultColumn[] | null = null
      let captured: FieldLike[] = []
      let capturedSet = -1
      let setIndex = 0
      const rows: CellValue[][] = []
      let passed = 0
      let ok: { affectedRows: number; insertId?: string; info?: string } | null = null
      let truncated = false
      let interruptedAtCap = false
      let settled = false

      const finish = () => {
        if (settled) return
        settled = true
        if (columns) resolve({ kind: 'rows', columns, fields: captured, rows, truncated, passed })
        else resolve({ kind: 'ok', ...(ok ?? { affectedRows: 0 }) })
      }

      const query = this.connection.query({ sql, rowsAsArray: true })

      query.on('fields', (fields: FieldLike[] | undefined) => {
        if (fields && columns === null) {
          columns = fields.map(toColumn)
          captured = fields
          capturedSet = setIndex
        }
      })

      query.on('result', (row: unknown, index?: number) => {
        if (typeof index === 'number') setIndex = index
        if (Array.isArray(row)) {
          if (setIndex !== capturedSet) return
          if (passed < skip) {
            passed += 1
            return
          }
          if (rows.length >= cap) {
            truncated = true
            if (!interruptedAtCap) {
              interruptedAtCap = true
              void this.cancel().catch(() => {})
            }
            return
          }
          rows.push(row as CellValue[])
          return
        }
        // A non-row result is the server's OK packet for a statement without a result set.
        const header = row as OkHeader
        setIndex += 1
        if (typeof header.serverStatus === 'number') {
          this.noteStatus(header.serverStatus)
          this.statusIsCurrent = true
        }
        if (ok === null) {
          ok = {
            affectedRows: header.affectedRows ?? 0,
            insertId: header.insertId ? String(header.insertId) : undefined,
            info: header.info || undefined,
          }
        }
      })

      query.on('error', (error: MysqlError) => {
        if (interruptedAtCap && error.errno === ER_QUERY_INTERRUPTED) {
          finish()
          return
        }
        if (settled) return
        settled = true
        reject(error)
      })

      query.on('end', finish)
    })
  }
}

export const mysqlDriver: Driver = {
  id: 'mysql',

  async connect(params: ConnectionParams): Promise<DriverSession> {
    const connection = await openConnection(params)
    try {
      const rows = await queryRows(connection, 'SELECT VERSION(), DATABASE(), @@SESSION.sql_mode')
      const [version, database, mode] = rows[0] ?? []
      if (params.readOnly) {
        // Every transaction the session starts is then read-only, unless a statement asks otherwise, which the
        // session does not send. A server that cannot do this does not get a session that could write instead.
        await runCommand(connection, 'SET SESSION TRANSACTION READ ONLY').catch((error: MysqlError) => {
          throw new DriverError(
            `This connection is read-only, and the server could not open a session that way. It said: ${
              error.sqlMessage || error.message
            }`,
            'READ_ONLY_UNAVAILABLE',
          )
        })
      }
      return new MysqlSession(
        connection,
        params,
        String(version ?? ''),
        typeof database === 'string' ? database : null,
        !String(mode ?? '').toUpperCase().includes('NO_BACKSLASH_ESCAPES'),
      )
    } catch (error) {
      connection.destroy()
      throw describeError(error as MysqlError, params)
    }
  },

  async checkStatements(statements: string[]): Promise<StatementCheck[]> {
    return statements.map((sql) => {
      const everyRow = changesEveryRow(sql)
      return { ...(everyRow ? { everyRow } : {}), ...(carriesPassword(sql) ? { password: true as const } : {}) }
    })
  },

  async findParameters(statements: string[], backslashEscapes: boolean): Promise<string[]> {
    return parameterNames(statements, { backslashEscapes })
  },

  async fillParameters(
    statements: string[],
    values: Record<string, ParameterValue>,
    backslashEscapes: boolean,
  ): Promise<string[]> {
    return fillBatchParameters(statements, values, { backslashEscapes })
  },
}
