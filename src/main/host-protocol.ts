/**
 * Messages between the main process and the driver host (a utility process
 * that owns every database connection).
 */
import type {
  ConnectionParams,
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
  TransactionStep,
  ViewChange,
} from '@shared/driver'

export interface HostMethods {
  test(driver: DriverId, params: ConnectionParams): { serverVersion: string }
  open(driver: DriverId, params: ConnectionParams): {
    sessionId: string
    serverVersion: string
    database: string | null
    backslashEscapes: boolean
  }
  close(sessionId: string): void
  /** Closes every session, which stops whatever each is running. */
  closeAll(): void
  /** False for a session that is gone or whose connection has failed. */
  usable(sessionId: string): boolean
  listDatabases(sessionId: string): string[]
  describeDatabase(sessionId: string, database: string): DatabaseInfo
  setDatabase(sessionId: string, database: string): void
  execute(sessionId: string, sql: string, options: ExecuteOptions): StatementResult
  countRows(sessionId: string, sql: string): RowCount
  explain(sessionId: string, sql: string, options: ExplainOptions): ExplainResult
  cancel(sessionId: string): void
  tableQuery(sessionId: string, table: TableRef, view?: TableView): string
  changeView(sessionId: string, view: TableView, change: ViewChange): TableView
  planEdits(sessionId: string, request: EditRequest): string[]
  applyEdits(sessionId: string, statements: string[]): SaveResult
  transaction(sessionId: string, step: TransactionStep): StatementResult
  rowsAsSql(sessionId: string, request: RowsAsSql): string
  describeTable(sessionId: string, table: TableRef): TableDesign
  planSchemaChange(sessionId: string, change: SchemaChange): SchemaPlan
  programSource(sessionId: string, program: ProgramRef): ProgramScript
  programCall(sessionId: string, program: ProgramRef): ProgramScript
  importRows(sessionId: string, request: ImportRows): ImportOutcome
  importWarnings(sessionId: string, table: TableRef): string[]
  // These need no session: a driver reads statements without connecting.
  checkStatements(driver: DriverId, statements: string[]): StatementCheck[]
  findParameters(driver: DriverId, statements: string[], backslashEscapes: boolean): string[]
  fillParameters(
    driver: DriverId,
    statements: string[],
    values: Record<string, ParameterValue>,
    backslashEscapes: boolean,
  ): string[]
}

export type HostMethod = keyof HostMethods

export interface HostRequest {
  id: number
  method: HostMethod
  args: unknown[]
}

export type HostResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { message: string; code?: string } }
