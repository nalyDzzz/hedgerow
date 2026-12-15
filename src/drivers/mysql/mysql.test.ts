/**
 * Runs against a real MySQL server. Skipped unless TEST_MYSQL_PORT is set:
 *
 *   docker run -d --name hedgerow-mysql-dev -e MYSQL_ROOT_PASSWORD=devpass -p 127.0.0.1:3307:3306 mysql:8.4
 *   TEST_MYSQL_PORT=3307 TEST_MYSQL_PASSWORD=devpass pnpm test
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  BinaryCell,
  CellValue,
  ColumnDefinition,
  ConnectionParams,
  DriverSession,
  EditRequest,
  ProgramKind,
  ProgramRef,
  ExplainResult,
  PlanResult,
  PlanStep,
  QueryPlan,
  ResultColumn,
  RowChange,
  RowsResult,
  SchemaChange,
  TableDefinition,
  TableView,
} from '@shared/driver'
import { schemaPlan } from './ddl'
import { mysqlDriver, tlsOptions } from './index'
import { VALUE_WORDS } from './programs'

const port = Number(process.env.TEST_MYSQL_PORT)
const params: ConnectionParams = {
  host: process.env.TEST_MYSQL_HOST ?? '127.0.0.1',
  port,
  user: process.env.TEST_MYSQL_USER ?? 'root',
  password: process.env.TEST_MYSQL_PASSWORD ?? '',
  tls: 'disabled',
}

const DB = 'hedgerow_driver_test'
const options = { rowLimit: 1000 }

function rows(result: unknown): RowsResult {
  expect(result).toMatchObject({ kind: 'rows' })
  return result as RowsResult
}

describe.skipIf(!port)('mysql driver', () => {
  let session: DriverSession

  beforeAll(async () => {
    session = await mysqlDriver.connect(params)
    await session.execute(`DROP DATABASE IF EXISTS ${DB}`, options)
    await session.execute(`CREATE DATABASE ${DB}`, options)
    await session.setDatabase(DB)
    await session.execute(
      `CREATE TABLE things (
         id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
         name VARCHAR(50) NOT NULL,
         price DECIMAL(20, 4),
         big BIGINT,
         meta JSON,
         made DATETIME,
         raw VARBINARY(8),
         notes TEXT,
         UNIQUE KEY name_unique (name)
       )`,
      options,
    )
    await session.execute(
      `INSERT INTO things (name, price, big, meta, made, raw, notes) VALUES
         ('first', 12345678901234.5678, 9007199254740993, '{"a": [1, 2], "b": null}',
          '2026-01-02 03:04:05', x'DEADBEEF', NULL)`,
      options,
    )
    await session.execute('CREATE TABLE many (n INT PRIMARY KEY)', options)
    const values = Array.from({ length: 50 }, (_, n) => `(${n})`).join(',')
    await session.execute(`INSERT INTO many VALUES ${values}`, options)
  })

  afterAll(async () => {
    await session?.execute(`DROP DATABASE IF EXISTS ${DB}`, options)
    await session?.close()
  })

  it('reports the server version and selected database', () => {
    expect(session.serverVersion).toMatch(/^\d+\./)
    expect(session.database).toBe(DB)
  })

  it('returns values exactly as stored', async () => {
    const result = rows(await session.execute('SELECT * FROM things', options))

    expect(result.columns.map((c) => [c.name, c.dbType, c.kind])).toEqual([
      ['id', 'BIGINT UNSIGNED', 'number'],
      ['name', 'VARCHAR', 'text'],
      ['price', 'DECIMAL', 'number'],
      ['big', 'BIGINT', 'number'],
      ['meta', 'JSON', 'json'],
      ['made', 'DATETIME', 'datetime'],
      ['raw', 'VARBINARY', 'binary'],
      ['notes', 'TEXT', 'text'],
    ])
    expect(result.columns[0].primaryKey).toBe(true)
    expect(result.columns[1].primaryKey).toBe(false)

    const [id, name, price, big, meta, made, raw, notes] = result.rows[0]
    expect(id).toBe(1)
    expect(name).toBe('first')
    expect(price).toBe('12345678901234.5678')
    // Beyond Number.MAX_SAFE_INTEGER, so it must arrive as text.
    expect(big).toBe('9007199254740993')
    expect(JSON.parse(meta as string)).toEqual({ a: [1, 2], b: null })
    expect(made).toBe('2026-01-02 03:04:05')
    expect(raw).toEqual<BinaryCell>({ type: 'binary', bytes: 4, preview: 'deadbeef' })
    expect(notes).toBeNull()
    expect(result.truncated).toBe(false)
  })

  it('caps rows for a statement without its own LIMIT', async () => {
    const capped = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 10 }))
    expect(capped.rows).toHaveLength(10)
    expect(capped.truncated).toBe(true)

    const exact = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 50 }))
    expect(exact.rows).toHaveLength(50)
    expect(exact.truncated).toBe(false)
  })

  it('honours an explicit LIMIT above the cap', async () => {
    const result = rows(await session.execute('SELECT n FROM many LIMIT 20', { rowLimit: 10 }))
    expect(result.rows).toHaveLength(20)
    expect(result.truncated).toBe(false)
  })

  describe('pages', () => {
    const numbers = (result: RowsResult) => result.rows.map((row) => row[0])
    const range = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => from + n)

    it('reads a later page of a result the limit cut short, and says where it starts', async () => {
      const first = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 20 }))
      expect(first).toMatchObject({ truncated: true, pageable: true })
      expect(first.offset).toBeUndefined()

      const second = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 20, offset: 20 }))
      expect(numbers(second)).toEqual(range(20, 40))
      expect(second).toMatchObject({ truncated: true, offset: 20, pageable: true })

      const last = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 20, offset: 40 }))
      expect(numbers(last)).toEqual(range(40, 50))
      expect(last.truncated).toBe(false)

      const past = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 20, offset: 60 }))
      expect(past.rows).toEqual([])
      expect(past).toMatchObject({ truncated: false, offset: 60 })
    })

    it('pages a query that cannot take a LIMIT at the end by reading past the rows before the page', async () => {
      const locked = rows(await session.execute('SELECT n FROM many ORDER BY n FOR SHARE', { rowLimit: 20, offset: 20 }))
      expect(numbers(locked)).toEqual(range(20, 40))
      expect(locked.truncated).toBe(true)
      // A LIMIT of its own ends the result where it says, whatever the row limit.
      const limited = rows(await session.execute('SELECT n FROM many ORDER BY n LIMIT 45', { rowLimit: 20, offset: 40 }))
      expect(numbers(limited)).toEqual(range(40, 45))
      expect(limited.truncated).toBe(false)
    })

    it('holds a later page to the row limit, even where the statement’s own LIMIT is larger', async () => {
      const page = rows(await session.execute('SELECT n FROM many ORDER BY n LIMIT 45', { rowLimit: 10, offset: 20 }))
      expect(numbers(page)).toEqual(range(20, 30))
      expect(page.truncated).toBe(true)
    })

    it('keeps a LIMIT inside brackets around the whole query', async () => {
      const page = rows(await session.execute('(SELECT n FROM many ORDER BY n LIMIT 25)', { rowLimit: 20, offset: 20 }))
      expect(numbers(page)).toEqual(range(20, 25))
      expect(page.truncated).toBe(false)
      expect((await session.countRows('(SELECT n FROM many ORDER BY n LIMIT 25)')).rows).toBe(25)
    })

    it('keeps the rows of a later page editable', async () => {
      const page = rows(await session.execute('SELECT * FROM many', { rowLimit: 20, offset: 20 }))
      expect(page.editing).toMatchObject({ table: { table: 'many' }, key: [0] })
    })

    it('offers pages only for a statement that just reads', async () => {
      expect(rows(await session.execute('SELECT n FROM many', options)).pageable).toBe(true)
      expect(rows(await session.execute('SHOW TABLES', options)).pageable).toBeUndefined()
    })

    it('counts the rows a query returns with no row limit', async () => {
      await session.execute('SELECT n FROM many', { rowLimit: 5 })
      expect(await session.countRows('SELECT n FROM many')).toEqual({ rows: 50, transaction: false })
      expect((await session.countRows('SELECT n FROM many WHERE n < 7;')).rows).toBe(7)
      expect((await session.countRows('SELECT n FROM many LIMIT 12')).rows).toBe(12)
      expect((await session.countRows('SELECT n FROM many -- all of them')).rows).toBe(50)
    })

    it('counts the rows of a query that cannot be counted inside another', async () => {
      // Two columns of the same name.
      expect((await session.countRows('SELECT a.n, b.n FROM many a JOIN many b ON b.n = a.n WHERE a.n < 30')).rows).toBe(30)
      // Options that may only stand in the outermost query.
      expect((await session.countRows('SELECT SQL_CALC_FOUND_ROWS n FROM many')).rows).toBe(50)
      expect((await session.countRows('SELECT HIGH_PRIORITY SQL_BUFFER_RESULT n FROM many')).rows).toBe(50)
    })

    it('says when counting opened a transaction', async () => {
      await session.execute('SET autocommit = 0', options)
      try {
        expect(await session.countRows('SELECT n FROM many')).toEqual({ rows: 50, transaction: true })
      } finally {
        await session.execute('ROLLBACK', options)
        await session.execute('SET autocommit = 1', options)
      }
    })

    it('refuses to count a statement that does more than read, and passes on a failing one', async () => {
      await expect(session.countRows('DELETE FROM many')).rejects.toThrow(/just reads/)
      await expect(session.countRows("SELECT n FROM many INTO OUTFILE '/tmp/many.txt'")).rejects.toThrow(/just reads/)
      await expect(session.countRows('WITH c AS (SELECT 1) UPDATE many SET n = n WHERE n < 0')).rejects.toThrow(/just reads/)
      await expect(session.countRows('/*!80000 CALL nothing_here */()')).rejects.toThrow(/just reads/)
      await expect(session.countRows('SELECT n FROM many ORDER BY n FOR UPDATE')).rejects.toThrow(/locks the rows/)
      await expect(session.countRows('SELECT n FROM nothing_here')).rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' })
      expect(rows(await session.execute('SELECT COUNT(*) FROM many', options)).rows).toEqual([[50]])
    })

    it('stops a count when asked, and stays usable', async () => {
      const started = Date.now()
      const pending = session.countRows('SELECT SLEEP(15)')
      setTimeout(() => void session.cancel(), 300)
      await expect(pending).rejects.toMatchObject({ code: 'ER_QUERY_INTERRUPTED' })
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(rows(await session.execute('SELECT 1 AS one', options)).rows).toEqual([[1]])
    })
  })

  describe('plans', () => {
    const byName = 'SELECT a.id, b.id FROM crowd a JOIN crowd b ON b.name = a.name AND b.id <> a.id'

    function plan(result: ExplainResult): QueryPlan {
      expect(result).toMatchObject({ kind: 'plan' })
      return (result as PlanResult).plan
    }

    function steps(of: QueryPlan): PlanStep[] {
      const all = (list: PlanStep[]): PlanStep[] => list.flatMap((step) => [step, ...all(step.inputs)])
      return all(of.steps)
    }

    function flags(of: QueryPlan): string[] {
      return steps(of).flatMap((step) => step.flags.map((flag) => flag.kind))
    }

    /** The JSON version the session writes plans in, or null on a server older than 8.3, which has only one. */
    async function jsonVersion(): Promise<string | null> {
      const result = await session.execute('SELECT @@SESSION.explain_json_format_version', options)
      return result.kind === 'rows' ? String(result.rows[0][0]) : null
    }

    async function notes(): Promise<CellValue> {
      return rows(await session.execute('SELECT COUNT(*) FROM crowd WHERE notes IS NOT NULL', options)).rows[0][0]
    }

    beforeAll(async () => {
      await session.setDatabase(DB)
      await session.execute('CREATE TABLE crowd (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL, notes TEXT)', options)
      const values = Array.from({ length: 300 }, (_, n) => `(${n}, 'name${n % 40}', NULL)`).join(',')
      await session.execute(`INSERT INTO crowd VALUES ${values}`, options)
      await session.execute('ANALYZE TABLE crowd', options)
    })

    // Tests further on count the tables of the database.
    afterAll(async () => {
      await session.execute('DROP TABLE IF EXISTS crowd', options)
    })

    it('shows a join without a usable index reading every row, and the index once there is one', async () => {
      const before = plan(await session.explain(byName, { analyze: false }))
      expect(before.measured).toBe(false)
      expect(flags(before)).toContain('join-without-index')
      expect(flags(before).filter((kind) => kind === 'full-scan')).toHaveLength(2)

      await session.execute('CREATE INDEX crowd_name ON crowd (name)', options)
      try {
        const after = plan(await session.explain(byName, { analyze: false }))
        expect(flags(after)).not.toContain('join-without-index')
        expect(steps(after).some((step) => step.index === 'crowd_name')).toBe(true)
      } finally {
        await session.execute('DROP INDEX crowd_name ON crowd', options)
      }
    })

    it('measures a statement that reads, without the row limit, and leaves the session as it was', async () => {
      const version = await jsonVersion()
      // A row limit of a few rows, as the last statement leaves the session with.
      await session.execute('SELECT id FROM crowd', { rowLimit: 5 })
      const measured = plan(await session.explain(byName, { analyze: true }))
      expect(measured.measured).toBe(true)
      const pairs = rows(
        await session.execute('SELECT COUNT(*) FROM crowd a JOIN crowd b ON b.name = a.name AND b.id <> a.id', options),
      ).rows[0][0]
      expect(measured.steps[0].measured?.rows).toBe(Number(pairs))
      expect(measured.steps[0].operation).not.toMatch(/^Limit/)
      expect(steps(measured).every((step) => step.measured !== undefined || step.inputs.length > 0)).toBe(true)
      expect(await jsonVersion()).toBe(version)
    })

    it('asks before measuring a statement that does more than read, and runs nothing', async () => {
      expect(await session.explain('UPDATE crowd SET notes = 1', { analyze: true })).toMatchObject({
        kind: 'unconfirmed',
        reason: expect.stringMatching(/may change data/),
      })
      expect(await session.explain('SELECT * FROM crowd FOR UPDATE', { analyze: true })).toMatchObject({
        kind: 'unconfirmed',
        reason: expect.stringMatching(/locks the rows/),
      })
      expect(await session.explain('SELECT @n := id FROM crowd', { analyze: true })).toMatchObject({ kind: 'unconfirmed' })
      expect(await notes()).toBe(0)
      // A plan alone runs nothing, so it needs no yes.
      expect(plan(await session.explain('UPDATE crowd SET notes = 1', { analyze: false })).measured).toBe(false)
    })

    it('gives the classic plan of a single-table UPDATE or DELETE, which MySQL does not run as a tree', async () => {
      const version = await jsonVersion()
      const planned = plan(await session.explain("UPDATE crowd SET notes = 'x' WHERE name = 'name1'", { analyze: false }))
      expect(planned.steps[0].operation).toBe('Update crowd')
      expect(flags(planned)).toContain('full-scan')
      expect(planned.notes).toEqual([])

      const confirmed = plan(
        await session.explain("DELETE FROM crowd WHERE name = 'name1'", { analyze: true, confirmed: true }),
      )
      expect(confirmed.measured).toBe(false)
      expect(confirmed.steps[0].operation).toBe('Delete from crowd')
      expect(confirmed.notes[0]).toMatch(/single-table UPDATE or DELETE/)
      expect(rows(await session.execute("SELECT COUNT(*) FROM crowd WHERE name = 'name1'", options)).rows).toEqual([[8]])
      expect(await jsonVersion()).toBe(version)
    })

    it('says why there is no plan', async () => {
      expect(await session.explain('SHOW TABLES', { analyze: false })).toMatchObject({
        kind: 'error',
        code: 'NOT_EXPLAINABLE',
      })
      expect(await session.explain('SELECT * FROM no_such_table', { analyze: true })).toMatchObject({
        kind: 'error',
        code: 'ER_NO_SUCH_TABLE',
        database: DB,
        transaction: false,
      })
    })

    it('can be stopped while it measures, and shows what it measured until then', async () => {
      const version = await jsonVersion()
      const started = Date.now()
      // Fifteen seconds of work, a twentieth of a second for each row, unless it is stopped.
      const pending = session.explain('SELECT COUNT(*) FROM crowd WHERE SLEEP(0.05) = 0', { analyze: true })
      setTimeout(() => void session.cancel(), 400)
      const stopped = plan(await pending)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(stopped.notes).toEqual(['Stopped before it finished. The measures cover only what ran until then.'])
      const scanned = steps(stopped).find((step) => step.inputs.length === 0)
      expect(scanned?.measured?.rows).toBeGreaterThan(0)
      expect(scanned?.measured?.rows).toBeLessThan(300)
      expect(await session.explain('SELECT 1', { analyze: false })).toMatchObject({ kind: 'plan' })
      expect(await jsonVersion()).toBe(version)
      expect(plan(await session.explain('SELECT 1', { analyze: true })).measured).toBe(true)
    })
  })

  it('reports affected rows for statements without a result set', async () => {
    const result = await session.execute("UPDATE things SET notes = 'x' WHERE id = 1", options)
    expect(result).toMatchObject({ kind: 'ok', affectedRows: 1 })
  })

  it('counts rows changed, not rows matched', async () => {
    const result = await session.execute("UPDATE things SET name = name WHERE id = 1", options)
    expect(result).toMatchObject({ kind: 'ok', affectedRows: 0 })
    expect(result.kind === 'ok' && result.info).toMatch(/Rows matched: 1\s+Changed: 0/)
  })

  it('returns SQL errors as results instead of throwing', async () => {
    const result = await session.execute('SELEC nonsense', options)
    expect(result).toMatchObject({ kind: 'error', code: 'ER_PARSE_ERROR' })

    const missing = await session.execute('SELECT * FROM does_not_exist', options)
    expect(missing).toMatchObject({ kind: 'error', code: 'ER_NO_SUCH_TABLE' })
  })

  it('describes tables, columns and keys', async () => {
    const { tables } = await session.describeDatabase(DB)
    expect(tables.map((t) => t.name)).toEqual(['many', 'things'])

    const things = tables.find((t) => t.name === 'things')!
    expect(things.type).toBe('table')
    expect(things.columns.find((c) => c.name === 'id')).toMatchObject({
      dataType: 'bigint unsigned',
      nullable: false,
      key: 'primary',
    })
    expect(things.columns.find((c) => c.name === 'name')?.key).toBe('unique')
    expect(things.columns.find((c) => c.name === 'meta')).toMatchObject({ dataType: 'json', nullable: true })
  })

  it('is not limited by a previous row cap when describing', async () => {
    await session.execute('SELECT n FROM many', { rowLimit: 1 })
    expect((await session.listDatabases()).length).toBeGreaterThan(1)
    expect((await session.describeDatabase(DB)).tables).toHaveLength(2)
  })

  describe('foreign keys', () => {
    const KEYS = 'hedgerow_driver_keys'
    const ELSEWHERE = 'hedgerow_driver_keys_elsewhere'

    async function run(sql: string) {
      const result = await session.execute(sql, options)
      expect(result, sql).not.toMatchObject({ kind: 'error' })
    }

    beforeAll(async () => {
      for (const name of [ELSEWHERE, KEYS]) await run(`DROP DATABASE IF EXISTS ${name}`)
      await run(`CREATE DATABASE ${KEYS}`)
      await run(`CREATE DATABASE ${ELSEWHERE}`)
      await run(`CREATE TABLE ${KEYS}.customers (id INT UNSIGNED PRIMARY KEY)`)
      await run(
        `CREATE TABLE ${KEYS}.warehouses (region CHAR(2), code SMALLINT, PRIMARY KEY (region, code))`,
      )
      // Two columns that make one key, written in another order than the table has them.
      await run(
        `CREATE TABLE ${KEYS}.\`stock items\` (
           id INT PRIMARY KEY,
           code SMALLINT,
           region CHAR(2),
           customer_id INT UNSIGNED,
           parent_id INT,
           CONSTRAINT stock_warehouse FOREIGN KEY (region, code) REFERENCES warehouses (region, code)
             ON DELETE CASCADE ON UPDATE SET NULL,
           CONSTRAINT stock_customer FOREIGN KEY (customer_id) REFERENCES customers (id),
           CONSTRAINT stock_parent FOREIGN KEY (parent_id) REFERENCES \`stock items\` (id)
         )`,
      )
      // A table of another database that points at this one, and one of this one that points there.
      await run(
        `CREATE TABLE ${ELSEWHERE}.invoices (
           id INT PRIMARY KEY,
           customer_id INT UNSIGNED,
           CONSTRAINT invoice_customer FOREIGN KEY (customer_id) REFERENCES ${KEYS}.customers (id)
         )`,
      )
      await run(`CREATE TABLE ${ELSEWHERE}.lonely (id INT PRIMARY KEY)`)
      await run(`CREATE TABLE ${KEYS}.notes (id INT PRIMARY KEY, invoice_id INT,
                  CONSTRAINT note_invoice FOREIGN KEY (invoice_id) REFERENCES ${ELSEWHERE}.invoices (id))`)
    })

    afterAll(async () => {
      for (const name of [ELSEWHERE, KEYS]) await session.execute(`DROP DATABASE IF EXISTS ${name}`, options)
      await session.setDatabase(DB)
    })

    it('lists each key its tables hold once, with its columns in order', async () => {
      const { foreignKeys } = await session.describeDatabase(KEYS)
      const here = (table: string) => ({ database: KEYS, table })
      expect(foreignKeys).toEqual([
        {
          name: 'note_invoice',
          table: here('notes'),
          columns: ['invoice_id'],
          references: { database: ELSEWHERE, table: 'invoices', columns: ['id'] },
          onDelete: 'NO ACTION',
          onUpdate: 'NO ACTION',
        },
        {
          name: 'stock_customer',
          table: here('stock items'),
          columns: ['customer_id'],
          references: { ...here('customers'), columns: ['id'] },
          onDelete: 'NO ACTION',
          onUpdate: 'NO ACTION',
        },
        {
          name: 'stock_parent',
          table: here('stock items'),
          columns: ['parent_id'],
          references: { ...here('stock items'), columns: ['id'] },
          onDelete: 'NO ACTION',
          onUpdate: 'NO ACTION',
        },
        {
          name: 'stock_warehouse',
          table: here('stock items'),
          columns: ['region', 'code'],
          references: { ...here('warehouses'), columns: ['region', 'code'] },
          onDelete: 'CASCADE',
          onUpdate: 'SET NULL',
        },
      ])
    })

    it('lists the keys there are now, and none for a database without any', async () => {
      await run(`DROP TABLE ${KEYS}.notes`)
      expect((await session.describeDatabase(KEYS)).foreignKeys.map((key) => key.name)).toEqual([
        'stock_customer',
        'stock_parent',
        'stock_warehouse',
      ])
      expect((await session.describeDatabase(ELSEWHERE)).foreignKeys).toEqual([
        {
          name: 'invoice_customer',
          table: { database: ELSEWHERE, table: 'invoices' },
          columns: ['customer_id'],
          references: { database: KEYS, table: 'customers', columns: ['id'] },
          onDelete: 'NO ACTION',
          onUpdate: 'NO ACTION',
        },
      ])
      expect((await session.describeDatabase(DB)).foreignKeys).toEqual([])
    })
  })

  it('tracks the selected database across USE', async () => {
    const result = await session.execute('USE information_schema', options)
    expect(result.database).toBe('information_schema')
    await session.setDatabase(DB)
    expect(session.database).toBe(DB)
  })

  it('says whether a statement leaves a transaction open', async () => {
    const other = await mysqlDriver.connect({ ...params, database: DB })
    const open = async (sql: string) => (await other.execute(sql, options)).transaction

    expect(await open('SELECT n FROM many LIMIT 1')).toBe(false)
    expect(await open('START TRANSACTION')).toBe(true)
    expect(await open('SELECT n FROM many LIMIT 1')).toBe(true)
    // A statement the server refuses does not end it.
    expect(await open('SELEC nonsense')).toBe(true)
    expect(await open('COMMIT')).toBe(false)
    expect(await open('SELECT n FROM many LIMIT 1')).toBe(false)

    // With autocommit off, reading a table opens one without being asked to.
    expect(await open('SET autocommit = 0')).toBe(false)
    expect(await open('SELECT n FROM many LIMIT 1')).toBe(true)
    expect(await open('ROLLBACK')).toBe(false)
    await other.close()
  })

  it('says whether the session commits each statement by itself', async () => {
    const other = await mysqlDriver.connect({ ...params, database: DB })
    const commits = async (sql: string) => (await other.execute(sql, options)).autocommit

    expect(await commits('SELECT n FROM many LIMIT 1')).toBe(true)
    expect(await commits('SET autocommit = 0')).toBe(false)
    expect(await commits('SELECT n FROM many LIMIT 1')).toBe(false)
    expect(await commits('SELEC nonsense')).toBe(false)
    // Turning it back on commits what is open, as MySQL does.
    expect(await other.execute('SET autocommit = 1', options)).toMatchObject({ autocommit: true, transaction: false })
    await other.close()
  })

  it('commits, rolls back, and turns auto-commit off and on when asked', async () => {
    const other = await mysqlDriver.connect({ ...params, database: DB })
    const total = async () => Number(rows(await session.execute('SELECT SUM(n) FROM many', options)).rows[0][0])
    const before = await total()
    const added = 1000 * Number(rows(await session.execute('SELECT COUNT(*) FROM many', options)).rows[0][0])

    expect(await other.transaction('manual')).toMatchObject({ kind: 'ok', autocommit: false, transaction: false })
    await other.execute('UPDATE many SET n = n + 1000', options)
    // Turning auto-commit on now would commit the update.
    expect(await other.transaction('autocommit')).toMatchObject({
      kind: 'error',
      code: 'IN_TRANSACTION',
      transaction: true,
      autocommit: false,
    })
    expect(await total()).toBe(before)
    expect(await other.transaction('rollback')).toMatchObject({ kind: 'ok', transaction: false, autocommit: false })
    expect(await total()).toBe(before)

    await other.execute('UPDATE many SET n = n + 1000', options)
    expect(await other.transaction('commit')).toMatchObject({ kind: 'ok', transaction: false, autocommit: false })
    expect(await total()).toBe(before + added)
    await other.execute('UPDATE many SET n = n - 1000', options)
    await other.transaction('commit')
    expect(await total()).toBe(before)

    expect(await other.transaction('autocommit')).toMatchObject({ kind: 'ok', autocommit: true, transaction: false })
    await other.close()
  })

  it('says how the session reads a backslash in a string, and follows a change of it', async () => {
    const other = await mysqlDriver.connect({ ...params, database: DB })
    const reads = async (sql: string) => (await other.execute(sql, options)).backslashEscapes

    expect(other.backslashEscapes).toBe(true)
    expect(await reads('SELECT 1')).toBe(true)
    expect(await reads("SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')")).toBe(false)
    expect(other.backslashEscapes).toBe(false)
    // Statements that change nothing leave it as it is, whether they return rows, fail, or do neither.
    expect(await reads('SELECT n FROM many LIMIT 1')).toBe(false)
    expect(await reads('SELEC nonsense')).toBe(false)
    expect(await reads('DO 0')).toBe(false)
    expect(await reads("SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')")).toBe(true)
    await other.close()

    // A session that starts out that way says so from the start.
    await session.execute("SET GLOBAL sql_mode = CONCAT(@@GLOBAL.sql_mode, ',NO_BACKSLASH_ESCAPES')", options)
    try {
      const plain = await mysqlDriver.connect({ ...params, database: DB })
      expect(plain.backslashEscapes).toBe(false)
      await plain.close()
    } finally {
      await session.execute("SET GLOBAL sql_mode = REPLACE(@@GLOBAL.sql_mode, ',NO_BACKSLASH_ESCAPES', '')", options)
    }
  })

  it('interrupts a running statement and stays usable', async () => {
    const started = Date.now()
    const pending = session.execute('SELECT SLEEP(15)', options)
    setTimeout(() => void session.cancel(), 300)
    await pending
    expect(Date.now() - started).toBeLessThan(5_000)

    const after = rows(await session.execute('SELECT 1 AS one', options))
    expect(after.rows).toEqual([[1]])
  })

  describe('stopping statements', () => {
    /** How many KILL statements the server has been sent, by anyone. */
    async function kills() {
      const status = rows(await session.execute("SHOW GLOBAL STATUS LIKE 'Com_kill'", options))
      return Number(status.rows[0][1])
    }

    beforeAll(async () => {
      await session.setDatabase(DB)
      // More rows than a result may hold, by a few.
      await session.execute('SET SESSION cte_max_recursion_depth = 200000', options)
      await session.execute('CREATE TABLE plenty (n INT PRIMARY KEY)', options)
      await session.execute(
        `INSERT INTO plenty
         WITH RECURSIVE counted (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counted WHERE n < 100050)
         SELECT n FROM counted`,
        options,
      )
    })

    it('does not interrupt a statement that the largest row limit already ended', async () => {
      const before = await kills()
      const result = rows(await session.execute('SELECT n FROM plenty', { rowLimit: 100_000 }))
      expect(result.rows).toHaveLength(100_000)
      expect(result.truncated).toBe(true)
      expect(await kills()).toBe(before)
      // A kill sent for it used to arrive after it had ended, and stop the key lookup that follows.
      expect(result.editing).toMatchObject({ key: [0] })
    })

    it('interrupts a statement that returns more rows than a result may hold', async () => {
      const result = rows(await session.execute('SELECT n FROM plenty LIMIT 200000', options))
      expect(result.rows).toHaveLength(100_000)
      expect(result.truncated).toBe(true)
      expect(result.editing).toMatchObject({ key: [0] })
      expect(rows(await session.execute('SELECT 1 AS one', options)).rows).toEqual([[1]])
    })

    it('does not let a stop that comes too late reach the next statement', async () => {
      // The stop is asked for while the first statement runs, which ends before the kill can be sent.
      const first = session.execute('SELECT 1 AS one', options)
      const stop = session.cancel()
      await first
      const started = Date.now()
      const next = rows(await session.execute('SELECT SLEEP(0.6)', options))
      await stop
      // An interrupted SLEEP returns 1, and at once.
      expect(next.rows).toEqual([[0]])
      expect(Date.now() - started).toBeGreaterThanOrEqual(550)
    })

    it('stops the statement a session is running when the session is closed', async () => {
      await session.execute('CREATE TABLE slow (n INT PRIMARY KEY, v INT NOT NULL DEFAULT 0)', options)
      const values = Array.from({ length: 40 }, (_, n) => `(${n}, 0)`).join(',')
      await session.execute(`INSERT INTO slow VALUES ${values}`, options)

      const other = await mysqlDriver.connect({ ...params, database: DB })
      // Ten seconds of work, unless it is stopped.
      const pending = other.execute('UPDATE slow SET v = v + 1 WHERE SLEEP(0.25) = 0', options)
      await new Promise((resolve) => setTimeout(resolve, 400))
      const started = Date.now()
      await other.close()
      const result = await pending
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(result).toMatchObject({ kind: 'error', code: 'ER_QUERY_INTERRUPTED' })

      // Nothing is left running that could still change the rows. A lock it held would make this wait.
      const untouched = rows(await session.execute('SELECT COUNT(*) FROM slow WHERE v = 0 FOR UPDATE NOWAIT', options))
      expect(untouched.rows).toEqual([[40]])
    })

    it('says when it was the connection that failed, so that a new one can be opened', async () => {
      const other = await mysqlDriver.connect({ ...params, database: DB })
      const id = rows(await other.execute('SELECT CONNECTION_ID()', options)).rows[0][0]
      await session.execute(`KILL ${Number(id)}`, options)
      await new Promise((resolve) => setTimeout(resolve, 200))

      const result = await other.execute('SELECT 1', options)
      expect(result).toMatchObject({ kind: 'error', connectionLost: true })
      const saved = await other.applyEdits(['UPDATE `x`.`y` SET `a` = 1 WHERE `b` = 2'])
      expect(saved).toMatchObject({ ok: false, connectionLost: true })

      // A statement that the server refuses says nothing of the kind.
      expect(await session.execute('SELEC nonsense', options)).not.toHaveProperty('connectionLost')
    })
  })

  it('explains a refused connection in plain words', async () => {
    await expect(mysqlDriver.connect({ ...params, port: 1 })).rejects.toThrow(/Nothing is listening at/)
  })

  describe('a read-only session', () => {
    let readOnly: DriverSession
    const name = async () => rows(await session.execute('SELECT name FROM things WHERE id = 1', options)).rows[0][0]
    const said = async (sql: string) => {
      const result = await readOnly.execute(sql, options)
      expect(result, sql).toMatchObject({ kind: 'error' })
      return result as { message: string; code?: string }
    }
    const serverRefuses = async (sql: string) => {
      expect(await said(sql), sql).toMatchObject({
        code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION',
        message: expect.stringMatching(/^This connection is read-only, so the server refused the statement\./),
      })
    }

    beforeAll(async () => {
      await session.execute('CREATE PROCEDURE rename_first() UPDATE things SET name = UPPER(name) WHERE id = 1', options)
      readOnly = await mysqlDriver.connect({ ...params, database: DB, readOnly: true })
    })

    afterAll(async () => {
      await readOnly?.close()
      await session.execute('DROP PROCEDURE IF EXISTS rename_first', options)
    })

    it('reads, and keeps settings of its own', async () => {
      expect(rows(await readOnly.execute('SELECT n FROM many ORDER BY n LIMIT 2', options)).rows).toEqual([[0], [1]])
      expect(await readOnly.execute('SET @x = 1', options)).toMatchObject({ kind: 'ok' })
      expect(rows(await readOnly.execute('SELECT @@SESSION.transaction_read_only', options)).rows).toEqual([[1]])
    })

    it('has the server refuse what writes, saying the connection is read-only', async () => {
      await serverRefuses("UPDATE things SET name = 'changed' WHERE id = 1")
      await serverRefuses('DELETE FROM many')
      await serverRefuses('CREATE TABLE more (id INT)')
      await serverRefuses('CREATE TEMPORARY TABLE scratch (id INT)')
      await serverRefuses('DROP TABLE many')
      await serverRefuses('CALL rename_first()')
      // Inside a transaction of its own, too.
      expect(await readOnly.execute('START TRANSACTION', options)).toMatchObject({ kind: 'ok', transaction: true })
      await serverRefuses("UPDATE things SET name = 'changed' WHERE id = 1")
      expect(await readOnly.execute('ROLLBACK', options)).toMatchObject({ kind: 'ok', transaction: false })
      expect(await name()).toBe('first')
      expect((await session.describeDatabase(DB)).tables.map((table) => table.name)).not.toContain('more')
    })

    it('sends nothing that would turn read-only off, or act on the server', async () => {
      for (const sql of [
        'START TRANSACTION READ WRITE',
        'SET SESSION TRANSACTION READ WRITE',
        'SET TRANSACTION READ WRITE',
        'SET @@SESSION.transaction_read_only = 0',
        "PREPARE lift FROM 'SET SESSION TRANSACTION READ WRITE'",
        'SET GLOBAL max_connections = 500',
        'FLUSH TABLES',
      ]) {
        expect(await said(sql), sql).toMatchObject({
          code: 'READ_ONLY',
          message: expect.stringMatching(/^This connection is read-only, and /),
        })
      }
      expect(rows(await readOnly.execute('SELECT @@SESSION.transaction_read_only', options)).rows).toEqual([[1]])
      await serverRefuses("UPDATE things SET name = 'changed' WHERE id = 1")
      expect(rows(await session.execute('SELECT @@GLOBAL.max_connections', options)).rows[0][0]).not.toBe(500)
    })

    it('sends nothing that would turn read-only off with a name in double quotes, once ANSI_QUOTES is on', async () => {
      const mode = rows(await readOnly.execute('SELECT @@SESSION.sql_mode', options)).rows[0][0]
      await readOnly.execute("SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')", options)
      try {
        for (const sql of ['SET SESSION "transaction_read_only" = 0', 'SET @@session."transaction_read_only" = 0']) {
          expect(await said(sql), sql).toMatchObject({ code: 'READ_ONLY', message: expect.stringMatching(/turn that off/) })
        }
        expect(rows(await readOnly.execute('SELECT @@SESSION.transaction_read_only', options)).rows).toEqual([[1]])
        await serverRefuses("UPDATE things SET name = 'changed' WHERE id = 1")
      } finally {
        await readOnly.execute(`SET SESSION sql_mode = '${mode}'`, options)
      }
    })

    it('measures a query, and refuses to measure or plan a statement that writes', async () => {
      expect(await readOnly.explain('SELECT * FROM many WHERE n > 40', { analyze: true })).toMatchObject({
        kind: 'plan',
        plan: { measured: true },
      })
      // No question first: the answer could only be no.
      expect(await readOnly.explain('DELETE FROM many', { analyze: true })).toMatchObject({
        kind: 'error',
        code: 'READ_ONLY',
      })
      expect(await readOnly.explain('DELETE FROM many', { analyze: true, confirmed: true })).toMatchObject({
        kind: 'error',
        code: 'READ_ONLY',
      })
      // MySQL will not even plan one in a read-only session.
      expect(await readOnly.explain("UPDATE things SET name = 'x' WHERE id = 1", { analyze: false })).toMatchObject({
        kind: 'error',
        message: expect.stringMatching(/^This connection is read-only, and MySQL does not plan a statement/),
      })
      expect(rows(await session.execute('SELECT COUNT(*) FROM many', options)).rows).toEqual([[50]])
    })

    it('refuses CSV rows before sending an insert, even in an open transaction', async () => {
      await readOnly.execute('START TRANSACTION', options)
      try {
        const outcome = await readOnly.importRows({
          table: { database: DB, table: 'many' },
          columns: ['n'],
          rows: [['123']],
        })
        expect(outcome).toMatchObject({ ok: false, code: 'READ_ONLY' })
        expect(rows(await readOnly.execute('SELECT n FROM many WHERE n = 123', options)).rows).toEqual([])
      } finally {
        await readOnly.execute('ROLLBACK', options)
      }
    })

    it('saves nothing from the grid', async () => {
      const outcome = await readOnly.applyEdits([`UPDATE \`${DB}\`.\`things\` SET \`name\` = 'saved' WHERE \`id\` = 1`])
      expect(outcome).toMatchObject({ ok: false, code: 'READ_ONLY' })
      expect(await name()).toBe('first')
    })

    it('leaves a session that can write as it was', async () => {
      expect(rows(await session.execute('SELECT @@SESSION.transaction_read_only', options)).rows).toEqual([[0]])
    })
  })

  describe('encryption', () => {
    it('verifies who the server is only when asked to, and then in full', () => {
      expect(tlsOptions({ tls: 'disabled' })).toBeUndefined()
      expect(tlsOptions({ tls: 'required' })).toEqual({ rejectUnauthorized: false })
      // Checking the signature without the name would accept a certificate made out to anyone.
      expect(tlsOptions({ tls: 'verify' })).toMatchObject({ rejectUnauthorized: true, verifyIdentity: true })
      expect(tlsOptions({ tls: 'verify', ca: 'PEM' })).toMatchObject({ ca: 'PEM' })
    })

    it('encrypts the connection when that is all that is asked', async () => {
      const encrypted = await mysqlDriver.connect({ ...params, tls: 'required' })
      const cipher = rows(await encrypted.execute("SHOW SESSION STATUS LIKE 'Ssl_cipher'", options))
      await encrypted.close()
      expect(cipher.rows[0][1]).toMatch(/\w/)
    })

    it('refuses a server whose certificate no trusted authority signed', async () => {
      // The test server signs its own. Nothing public vouches for it.
      await expect(mysqlDriver.connect({ ...params, tls: 'verify' })).rejects.toThrow(
        /not signed by an authority this connection trusts/,
      )
    })
  })

  it('rejects a wrong password with the server message', async () => {
    await expect(mysqlDriver.connect({ ...params, password: 'definitely-wrong' })).rejects.toThrow(
      /Access denied/,
    )
  })

  describe('editing rows', () => {
    const TABLE = `\`${DB}\`.\`people\``

    /** Runs a statement that has to succeed. */
    async function run(sql: string) {
      const result = await session.execute(sql, options)
      expect(result, sql).not.toMatchObject({ kind: 'error' })
      return result
    }

    async function select(sql: string): Promise<RowsResult> {
      return rows(await session.execute(sql, options))
    }

    /** The request the app would send for changes to the rows of `result`. */
    function request(result: RowsResult, changes: RowChange[]): EditRequest {
      expect(result.readOnly).toBeUndefined()
      return { columns: result.columns, editing: result.editing!, changes }
    }

    /** `bio` of one person, straight from the table. */
    async function bio(id: number) {
      return (await select(`SELECT bio FROM people WHERE id = ${id}`)).rows[0]?.[0]
    }

    beforeAll(async () => {
      await session.setDatabase(DB)
      await run(
        `CREATE TABLE people (
           id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
           email VARCHAR(100) NOT NULL,
           nick VARCHAR(20),
           bio TEXT,
           balance DECIMAL(20, 4) NOT NULL DEFAULT 0,
           big BIGINT,
           prefs JSON,
           seen DATETIME,
           photo VARBINARY(8),
           initials VARCHAR(4) AS (LEFT(email, 2)) STORED,
           UNIQUE KEY people_email (email),
           UNIQUE KEY people_nick (nick)
         )`,
      )
      await run(
        `INSERT INTO people (email, nick, bio, balance, big, prefs, seen, photo) VALUES
           ('ada@example.com', 'ada', NULL, 10.5, 9007199254740993, '{"a": 1}', '2026-01-02 03:04:05', x'DEADBEEF'),
           ('bob@example.com', NULL, '', 0, NULL, NULL, NULL, NULL),
           ('cy@example.com', 'cy', 'third', 3, 3, NULL, NULL, NULL)`,
      )
      await run('CREATE TABLE order_lines (order_id INT, line_no INT, note VARCHAR(20), PRIMARY KEY (order_id, line_no))')
      await run("INSERT INTO order_lines VALUES (7, 1, 'a'), (7, 2, 'b')")
      await run('CREATE TABLE heap (a INT, b VARCHAR(10))')
      await run("INSERT INTO heap VALUES (1, 'x')")
      await run('CREATE TABLE tokens (id BINARY(4) PRIMARY KEY, label VARCHAR(10))')
      await run("INSERT INTO tokens VALUES (x'00010203', 'old')")
      await run('CREATE VIEW people_view AS SELECT id, email FROM people')
      await run('CREATE TABLE digests (digest VARBINARY(64) PRIMARY KEY, label VARCHAR(10))')
      await run("INSERT INTO digests VALUES (REPEAT(x'AB', 40), 'long'), (x'01', 'short')")
      await run('CREATE TABLE files (digest VARBINARY(64) PRIMARY KEY, code INT NOT NULL, UNIQUE KEY files_code (code))')
      await run("INSERT INTO files VALUES (REPEAT(x'CD', 40), 1)")
    })

    it('offers editing for rows read from one table with its primary key', async () => {
      const result = await select('SELECT * FROM people')
      expect(result.columns[1].source).toEqual({ database: DB, table: 'people', column: 'email' })
      expect(result.editing).toEqual({
        table: { database: DB, table: 'people' },
        key: [0],
        // Not the binary column, whose value is only loaded in part, nor the generated one.
        editable: [0, 1, 2, 3, 4, 5, 6, 7],
        nullable: [2, 3, 5, 6, 7],
        // `email` has no default and refuses NULL. `balance` refuses NULL too, but has a default.
        adding: { required: [1], auto: [0] },
      })
    })

    it('keeps the stored name of a column the query renamed, and leaves expressions read-only', async () => {
      const result = await select('SELECT id, email AS mail, UPPER(email) AS loud FROM people')
      expect(result.columns[1].source?.column).toBe('email')
      expect(result.columns[2].source).toBeUndefined()
      expect(result.editing).toMatchObject({ key: [0], editable: [0, 1] })
    })

    it('falls back to a unique key that cannot be NULL', async () => {
      const byEmail = await select('SELECT bio, email FROM people')
      expect(byEmail.editing).toMatchObject({ key: [1] })

      // `nick` is unique too, but two rows may both have none.
      const byNick = await select('SELECT nick, bio FROM people')
      expect(byNick.editing).toBeUndefined()
      expect(byNick.readOnly).toMatch(/add `id` to the query/)
    })

    it('needs every column of a key made of several', async () => {
      expect((await select('SELECT * FROM order_lines')).editing).toMatchObject({ key: [0, 1] })
      const partial = await select('SELECT order_id, note FROM order_lines')
      expect(partial.editing).toBeUndefined()
      expect(partial.readOnly).toMatch(/add `order_id` and `line_no` to the query/)
    })

    it('says why other results are read-only', async () => {
      const reason = async (sql: string) => {
        const result = await select(sql)
        expect(result.editing, sql).toBeUndefined()
        return result.readOnly
      }
      expect(await reason('SELECT 1 AS one')).toMatch(/not read straight from a table/)
      expect(await reason('SHOW TABLES')).toMatch(/Only the rows of a SELECT/)
      expect(await reason('SELECT * FROM heap')).toMatch(/`heap` has no primary key or unique key/)
      expect(await reason('SELECT * FROM people_view')).toMatch(/`people_view` has no primary key or unique key/)
      expect(await reason('SELECT p.* FROM people p')).toMatch(/reads `people` under another name \(`p`\)/)
      expect(
        await reason('SELECT p.id, p.email, l.note FROM people p JOIN order_lines l ON l.order_id = p.id'),
      ).toMatch(/more than one table/)
      expect(await reason('SELECT a.id, b.email FROM people a JOIN people b ON b.id = a.id + 1')).toMatch(
        /more than one table/,
      )
      expect(await reason('SELECT id, ROW_NUMBER() OVER (ORDER BY email) AS n FROM people')).toMatch(
        /temporary table/,
      )
    })

    it('is not fooled by a subquery that takes the name of a table', async () => {
      // Each row here pairs the id of one person with the email of another.
      const mixed = await select(
        `SELECT * FROM (SELECT a.id, b.email FROM people a JOIN people b ON b.id = a.id + 1 LIMIT 5) people`,
      )
      expect(mixed.editing).toBeUndefined()

      // These rows are order lines, whatever the query calls them.
      const renamed = await select('SELECT * FROM (SELECT people.order_id, people.note FROM order_lines people) people')
      expect(renamed.editing).toBeUndefined()
    })

    it('is not fooled by a subquery or a WITH clause that takes the name of its own table', async () => {
      await run(
        'CREATE TABLE staff (id INT PRIMARY KEY, name VARCHAR(30) NOT NULL, boss INT NOT NULL, KEY staff_boss (boss))',
      )
      await run("INSERT INTO staff VALUES (1, 'ada', 3), (2, 'bob', 1), (3, 'cy', 2)")

      // Each of these shows a person's boss as their id, and the server reports it as the table's
      // `id`. Saved by that, a change typed into ada's row would be written to cy's.
      for (const sql of [
        'WITH staff AS (SELECT boss AS id, name, id AS boss FROM staff) SELECT * FROM staff',
        'WITH staff (id, name, boss) AS (SELECT boss, name, id FROM staff) SELECT * FROM staff',
        'SELECT * FROM (SELECT boss AS id, name, id AS boss FROM staff) AS staff',
        'SELECT * FROM (SELECT boss AS id, name, id AS boss FROM staff) `staff`',
      ]) {
        const result = await select(sql)
        expect(result.rows, sql).toContainEqual([3, 'ada', 1])
        expect(result.editing, sql).toBeUndefined()
        expect(result.readOnly, sql).toMatch(/gives the name `staff` to a subquery or a WITH clause/)
      }

      // Read directly, the rows can be edited, also when the table is named again in a condition.
      for (const sql of [
        'SELECT staff.* FROM staff WHERE staff.id > 0',
        'SELECT * FROM staff WHERE boss IN (SELECT id FROM staff)',
        `SELECT * FROM \`${DB}\`.\`staff\` AS staff`,
      ]) {
        expect((await select(sql)).editing, sql).toMatchObject({ table: { database: DB, table: 'staff' }, key: [0] })
      }
    })

    it('still offers editing when a join only filters the rows', async () => {
      const result = await select(
        'SELECT people.* FROM people JOIN order_lines l ON l.order_id = people.id + 6 WHERE l.line_no = 1',
      )
      expect(result.editing).toMatchObject({ table: { database: DB, table: 'people' }, key: [0] })
    })

    it('stays read-only when a join returns a row of the table more than once', async () => {
      // Person 1 has two order lines, so she appears twice. Typing a different name into each
      // copy would otherwise save both, and the second would silently replace the first.
      const result = await select('SELECT people.* FROM people JOIN order_lines l ON l.order_id = people.id + 6')
      expect(result.rows.map((row) => row[0])).toEqual([1, 1])
      expect(result.editing).toBeUndefined()
      expect(result.readOnly).toMatch(/rows of `people` appear more than once/)
    })

    it('does not offer a binary key that was only loaded in part', async () => {
      // Every save would fail: the row could not be named in a statement.
      const result = await select('SELECT * FROM digests')
      expect(result.editing).toBeUndefined()
      expect(result.readOnly).toMatch(/binary value longer than the 32 bytes/)

      // While every key on screen was loaded whole, the rows can be found again.
      expect((await select("SELECT * FROM digests WHERE label = 'short'")).editing).toMatchObject({ key: [0] })

      // And another key of the table will do instead.
      expect((await select('SELECT * FROM files')).editing).toMatchObject({ key: [1] })
    })

    it('leaves a table read-only when its engine cannot undo a change', async () => {
      await run('CREATE TABLE ledger (id INT PRIMARY KEY, name VARCHAR(5) NOT NULL) ENGINE = MyISAM')
      await run("INSERT INTO ledger VALUES (1, 'a')")
      const result = await select('SELECT * FROM ledger')
      expect(result.editing).toBeUndefined()
      expect(result.readOnly).toMatch(/`ledger` is a MyISAM table, and MyISAM cannot undo a change/)
    })

    it('writes the statement that opens a table', async () => {
      expect(await session.tableQuery({ database: DB, table: 'we`ird' })).toBe(`SELECT * FROM \`${DB}\`.\`we\`\`ird\``)
    })

    it('plans one statement per changed row and runs nothing', async () => {
      const result = await select('SELECT * FROM people ORDER BY id')
      const statements = await session.planEdits(
        request(result, [
          {
            kind: 'update',
            key: [1],
            set: [
              { column: 2, value: null },
              { column: 3, value: '' },
              { column: 5, value: '9007199254740995' },
            ],
          },
          { kind: 'delete', key: [3] },
        ]),
      )
      expect(statements).toEqual([
        `UPDATE ${TABLE} SET \`nick\` = NULL, \`bio\` = '', \`big\` = 9007199254740995 WHERE \`id\` = 1`,
        `DELETE FROM ${TABLE} WHERE \`id\` = 3`,
      ])
      expect((await select('SELECT id, nick, big FROM people ORDER BY id')).rows).toEqual([
        [1, 'ada', '9007199254740993'],
        [2, null, null],
        [3, 'cy', 3],
      ])
    })

    it('refuses to plan a change that cannot be written', async () => {
      const result = await select('SELECT * FROM people')
      const change = (column: number, value: string | null): RowChange[] => [
        { kind: 'update', key: [1], set: [{ column, value }] },
      ]
      await expect(session.planEdits(request(result, change(4, 'plenty')))).rejects.toThrow(/is not a number/)
      await expect(session.planEdits(request(result, change(1, null)))).rejects.toThrow(/does not accept NULL/)
      await expect(session.planEdits(request(result, change(9, 'zz')))).rejects.toThrow(/cannot be changed/)
    })

    it('stores exactly what was typed', async () => {
      const typed = {
        email: "o'brien@example.com",
        nick: '',
        bio: 'C:\\temp\\new\n\t"quoted" and \'single\' \u00e9\u{1F994} 100%_',
        balance: '12345678901234.5678',
        big: '-9007199254740993',
        prefs: '{"path": "C:\\\\x", "say": "\\"hi\\""}',
        seen: '2026-11-20 23:59:58',
      }
      const result = await select('SELECT * FROM people ORDER BY id')
      const statements = await session.planEdits(
        request(result, [
          {
            kind: 'update',
            key: [2],
            set: Object.values(typed).map((value, index) => ({ column: index + 1, value })),
          },
        ]),
      )
      expect(await session.applyEdits(statements)).toMatchObject({ ok: true })

      const [stored] = (await select('SELECT email, nick, bio, balance, big, prefs, seen FROM people WHERE id = 2'))
        .rows
      expect(stored.slice(0, 5)).toEqual([typed.email, typed.nick, typed.bio, typed.balance, typed.big])
      expect(JSON.parse(stored[5] as string)).toEqual({ path: 'C:\\x', say: '"hi"' })
      expect(stored[6]).toBe(typed.seen)
    })

    it('tells NULL from an empty string both ways', async () => {
      const result = await select('SELECT id, nick, bio FROM people ORDER BY id')
      const save = async (nick: string | null, text: string | null) => {
        const statements = await session.planEdits(
          request(result, [
            {
              kind: 'update',
              key: [3],
              set: [
                { column: 1, value: nick },
                { column: 2, value: text },
              ],
            },
          ]),
        )
        expect(await session.applyEdits(statements)).toMatchObject({ ok: true })
        return (await select('SELECT nick, bio FROM people WHERE id = 3')).rows[0]
      }
      expect(await save(null, '')).toEqual([null, ''])
      expect(await save('cy', null)).toEqual(['cy', null])
    })

    it('stores a backslash as typed when the session does not treat it as an escape', async () => {
      await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
      try {
        const result = await select('SELECT id, bio FROM people ORDER BY id')
        const text = "C:\\temp\\'s"
        const statements = await session.planEdits(
          request(result, [{ kind: 'update', key: [3], set: [{ column: 1, value: text }] }]),
        )
        expect(statements).toEqual([`UPDATE ${TABLE} SET \`bio\` = 'C:\\temp\\''s' WHERE \`id\` = 3`])
        expect(await session.applyEdits(statements)).toMatchObject({ ok: true })
        expect(await bio(3)).toBe(text)
      } finally {
        await run('SET SESSION sql_mode = DEFAULT')
      }
    })

    it('finds a row by a key made of several columns, and by a binary key', async () => {
      const lines = await select('SELECT * FROM order_lines ORDER BY line_no')
      const lineStatements = await session.planEdits(
        request(lines, [{ kind: 'update', key: [7, 2], set: [{ column: 2, value: 'second' }] }]),
      )
      expect(lineStatements[0]).toMatch(/WHERE `order_id` = 7 AND `line_no` = 2$/)
      expect(await session.applyEdits(lineStatements)).toMatchObject({ ok: true })
      expect((await select('SELECT note FROM order_lines ORDER BY line_no')).rows).toEqual([['a'], ['second']])

      const tokens = await select('SELECT * FROM tokens')
      expect(tokens.editing).toMatchObject({ key: [0], editable: [1] })
      const tokenStatements = await session.planEdits(
        request(tokens, [{ kind: 'update', key: [tokens.rows[0][0]], set: [{ column: 1, value: 'new' }] }]),
      )
      expect(tokenStatements[0]).toMatch(/WHERE `id` = X'00010203'$/)
      expect(await session.applyEdits(tokenStatements)).toMatchObject({ ok: true })
      expect((await select('SELECT label FROM tokens')).rows).toEqual([['new']])
    })

    it('deletes exactly the row that was marked', async () => {
      await run("INSERT INTO people (id, email) VALUES (50, 'gone@example.com'), (51, 'kept@example.com')")
      const result = await select('SELECT * FROM people WHERE id >= 50 ORDER BY id')
      const statements = await session.planEdits(request(result, [{ kind: 'delete', key: [50] }]))
      expect(await session.applyEdits(statements)).toMatchObject({ ok: true })
      expect((await select('SELECT id FROM people WHERE id >= 50')).rows).toEqual([[51]])
    })

    it('saves nothing when a statement matches no row', async () => {
      await run("UPDATE people SET bio = 'before' WHERE id = 1")
      const outcome = await session.applyEdits([
        `UPDATE ${TABLE} SET \`bio\` = 'after' WHERE \`id\` = 1`,
        `UPDATE ${TABLE} SET \`bio\` = 'after' WHERE \`id\` = 999`,
      ])
      expect(outcome).toMatchObject({ ok: false, statement: 1, code: 'ROW_COUNT' })
      expect(outcome.ok === false && outcome.message).toMatch(/matched no row/)
      expect(await bio(1)).toBe('before')
    })

    it('saves nothing when a statement reaches more than one row', async () => {
      const outcome = await session.applyEdits([`UPDATE ${TABLE} SET \`bio\` = 'both' WHERE \`id\` IN (1, 3)`])
      expect(outcome).toMatchObject({ ok: false, statement: 0, code: 'ROW_COUNT' })
      expect(outcome.ok === false && outcome.message).toMatch(/matched 2 rows instead of one/)
      expect(await bio(1)).toBe('before')
    })

    it('saves nothing when the server refuses a statement', async () => {
      const outcome = await session.applyEdits([
        `UPDATE ${TABLE} SET \`bio\` = 'after' WHERE \`id\` = 1`,
        `UPDATE ${TABLE} SET \`email\` = 'ada@example.com' WHERE \`id\` = 3`,
      ])
      expect(outcome).toMatchObject({ ok: false, statement: 1, code: 'ER_DUP_ENTRY' })
      expect(await bio(1)).toBe('before')
    })

    it('saves nothing when the server only warns that it changed a value', async () => {
      await run("SET SESSION sql_mode = ''")
      try {
        const outcome = await session.applyEdits([
          `UPDATE ${TABLE} SET \`bio\` = 'after' WHERE \`id\` = 1`,
          `UPDATE ${TABLE} SET \`nick\` = 'much too long for twenty characters' WHERE \`id\` = 1`,
        ])
        expect(outcome).toMatchObject({ ok: false, statement: 1, code: 'WARNING' })
        expect(outcome.ok === false && outcome.message).toMatch(/Data truncated for column 'nick'/)
        expect((await select('SELECT bio, nick FROM people WHERE id = 1')).rows).toEqual([['before', 'ada']])
      } finally {
        await run('SET SESSION sql_mode = DEFAULT')
      }
    })

    it('says so when the server could not undo everything a stopped save had done', async () => {
      // The table itself can be rolled back. The journal its trigger writes to cannot.
      await run('CREATE TABLE journal (note VARCHAR(40)) ENGINE = MyISAM')
      await run('CREATE TABLE guarded (id INT PRIMARY KEY, name VARCHAR(5) NOT NULL)')
      await run("INSERT INTO guarded VALUES (1, 'a'), (2, 'b')")
      await run(
        `CREATE TRIGGER guarded_journal AFTER UPDATE ON guarded
         FOR EACH ROW INSERT INTO journal VALUES (CONCAT('changed ', NEW.id))`,
      )
      const result = await select('SELECT * FROM guarded')
      const statements = await session.planEdits(
        request(result, [
          { kind: 'update', key: [1], set: [{ column: 1, value: 'fine' }] },
          { kind: 'update', key: [2], set: [{ column: 1, value: 'far too long' }] },
        ]),
      )
      const saved = await session.applyEdits(statements)
      expect(saved).toMatchObject({ ok: false, code: 'ER_DATA_TOO_LONG', statement: 1 })
      expect(saved.ok === false && saved.notUndone).toMatch(/could not undo all of it/)
      expect((await select('SELECT name FROM guarded ORDER BY id')).rows).toEqual([['a'], ['b']])
      expect((await select('SELECT note FROM journal')).rows).toEqual([['changed 1']])

      // A save that is undone whole says nothing of the kind.
      const whole = await session.applyEdits([`UPDATE ${TABLE} SET \`email\` = NULL WHERE \`id\` = 1`])
      expect(whole).toMatchObject({ ok: false })
      expect(whole).not.toHaveProperty('notUndone')
    })

    it('says what is not known when the connection is lost before a save could be undone', async () => {
      const guarded = `\`${DB}\`.\`guarded\``
      const other = await mysqlDriver.connect({ ...params, database: DB })
      const id = rows(await other.execute('SELECT CONNECTION_ID()', options)).rows[0][0]
      // The first statement runs, and its trigger writes to the journal. The second waits long enough to be cut off.
      const pending = other.applyEdits([
        `UPDATE ${guarded} SET \`name\` = 'gone' WHERE \`id\` = 1`,
        `UPDATE ${guarded} SET \`name\` = 'late' WHERE \`id\` = 2 AND SLEEP(5) = 0`,
      ])
      await new Promise((resolve) => setTimeout(resolve, 400))
      await session.execute(`KILL ${Number(id)}`, options)
      const saved = await pending
      expect(saved).toMatchObject({ ok: false, connectionLost: true, statement: 1 })
      // Nobody heard whether the server could undo everything, and here it could not.
      expect(saved.ok === false && saved.notUndone).toMatch(/before the server could say that everything was undone/)
      expect((await select('SELECT name FROM guarded ORDER BY id')).rows).toEqual([['a'], ['b']])
      expect((await select('SELECT note FROM journal')).rows).toEqual([['changed 1'], ['changed 1']])

      // Lost before any statement was sent, there is nothing that could remain.
      const idle = await mysqlDriver.connect({ ...params, database: DB })
      const idleId = rows(await idle.execute('SELECT CONNECTION_ID()', options)).rows[0][0]
      await session.execute(`KILL ${Number(idleId)}`, options)
      await new Promise((resolve) => setTimeout(resolve, 200))
      const nothing = await idle.applyEdits([`UPDATE ${guarded} SET \`name\` = 'x' WHERE \`id\` = 1`])
      expect(nothing).toMatchObject({ ok: false, connectionLost: true })
      expect(nothing).not.toHaveProperty('notUndone')
    })

    it('counts a row that already holds the new value as that one row', async () => {
      const outcome = await session.applyEdits([`UPDATE ${TABLE} SET \`bio\` = 'before' WHERE \`id\` = 1`])
      expect(outcome).toMatchObject({ ok: true })
    })

    it('runs nothing but changes to a row', async () => {
      const outcome = await session.applyEdits([
        `UPDATE ${TABLE} SET \`bio\` = 'after' WHERE \`id\` = 1`,
        // Would commit on its own, and so could not be rolled back with the rest.
        'ALTER TABLE heap ADD COLUMN c INT',
      ])
      expect(outcome).toMatchObject({ ok: false, statement: 1, code: 'NOT_A_CHANGE' })
      expect(await bio(1)).toBe('before')
      expect((await select('SELECT * FROM heap')).columns).toHaveLength(2)
    })

    describe('inside a transaction the session has open', () => {
      const save = (id: number, value: string) =>
        session.applyEdits([`UPDATE ${TABLE} SET \`bio\` = '${value}' WHERE \`id\` = ${id}`])
      const open = async () => (await session.execute('SELECT 1', options)).transaction

      it('goes into it without committing, and leaves it open', async () => {
        const was = await bio(3)
        await run('START TRANSACTION')
        await run("UPDATE people SET bio = 'uncommitted' WHERE id = 1")
        expect(await save(3, 'saved')).toMatchObject({ ok: true, uncommitted: true })
        expect(await open()).toBe(true)
        expect(await bio(3)).toBe('saved')
        // Had the save committed, both changes would now be stored.
        await run('ROLLBACK')
        expect([await bio(1), await bio(3)]).toEqual(['before', was])
      })

      it('takes back only its own statements when one of them fails', async () => {
        const was = await bio(3)
        await run('START TRANSACTION')
        await run("UPDATE people SET bio = 'kept' WHERE id = 1")
        const outcome = await session.applyEdits([
          `UPDATE ${TABLE} SET \`bio\` = 'gone' WHERE \`id\` = 3`,
          `UPDATE ${TABLE} SET \`bio\` = 'nobody' WHERE \`id\` = 999`,
        ])
        expect(outcome).toMatchObject({ ok: false, statement: 1, code: 'ROW_COUNT', transaction: true })
        expect(outcome).not.toHaveProperty('notUndone')
        expect(outcome).toMatchObject({ message: expect.not.stringMatching(/whole transaction/) })
        expect([await bio(1), await bio(3)]).toEqual(['kept', was])
        expect(await open()).toBe(true)
        await run('ROLLBACK')
        expect(await bio(1)).toBe('before')
      })

      it('says so when the server rolled back the whole transaction', async () => {
        const other = await mysqlDriver.connect({ ...params, database: DB })
        await other.execute('START TRANSACTION', options)
        await other.execute("UPDATE people SET bio = 'other' WHERE id = 3", options)
        // More written, so that the server picks the save's transaction to roll back when they deadlock.
        await other.execute('UPDATE many SET n = n + 1000', options)
        await run('START TRANSACTION')
        await run("UPDATE people SET bio = 'mine' WHERE id = 1")
        const pending = save(3, 'waits')
        await new Promise((resolve) => setTimeout(resolve, 300))
        await other.execute("UPDATE people SET bio = 'other' WHERE id = 1", options)
        const outcome = await pending
        await other.execute('ROLLBACK', options)
        await other.close()
        expect(outcome).toMatchObject({ ok: false, code: 'ER_LOCK_DEADLOCK', transaction: false })
        expect(outcome).toMatchObject({ message: expect.stringMatching(/rolled back the whole transaction/) })
        expect(await open()).toBe(false)
        expect(await bio(1)).toBe('before')
      })

      it('goes into the transaction that autocommit being off opens, until it is committed', async () => {
        const was = await bio(3)
        await run('SET autocommit = 0')
        try {
          expect(await save(3, 'manual')).toMatchObject({ ok: true, uncommitted: true })
          await run('ROLLBACK')
          expect(await bio(3)).toBe(was)
          expect(await save(3, 'manual')).toMatchObject({ ok: true, uncommitted: true })
          await run('COMMIT')
        } finally {
          await run('SET autocommit = 1')
        }
        expect(await bio(3)).toBe('manual')
        // With autocommit on again, and nothing open, a save commits as it always has.
        expect(typeof was).toBe('string')
        const restored = await save(3, was as string)
        expect(restored).toMatchObject({ ok: true })
        expect(restored).not.toHaveProperty('uncommitted')
        expect(await open()).toBe(false)
      })
    })

    describe('adding rows', () => {
      const add = (set: [column: number, value: string | null][]): RowChange => ({
        kind: 'insert',
        set: set.map(([column, value]) => ({ column, value })),
      })

      it('lets a row be added only where every column that needs a value can be given one', async () => {
        const reason = async (sql: string) => {
          const result = await select(sql)
          expect(result.editing, sql).toBeDefined()
          expect(result.editing!.adding, sql).toBeUndefined()
          return result.editing!.cannotAdd
        }
        // `email` is not on screen, so no new row could ever be saved.
        expect(await reason('SELECT id, nick FROM people')).toBe(
          'To add rows here, add `email` to the query. A new row of `people` needs a value for it.',
        )
        // An expression over the column is not the column.
        expect(await reason('SELECT id, UPPER(email) AS email FROM people')).toMatch(/add `email` to the query/)
        // A column that is left out but accepts NULL, or has a default, is no obstacle.
        expect((await select('SELECT order_id, line_no FROM order_lines')).editing?.adding).toBeDefined()

        // Named in the order the table has them, not the order of their names.
        await run(
          `CREATE TABLE wide (id INT PRIMARY KEY AUTO_INCREMENT, zed INT NOT NULL, b INT NOT NULL, a INT NOT NULL,
             d INT NOT NULL, e INT NOT NULL, note VARCHAR(10))`,
        )
        expect(await reason('SELECT id, note, zed, b FROM wide')).toBe(
          'To add rows here, add `a`, `d` and `e` to the query. A new row of `wide` needs a value for each of them.',
        )
        expect(await reason('SELECT id, note FROM wide')).toBe(
          'To add rows here, add `zed`, `b`, `a` and 2 other columns to the query. ' +
            'A new row of `wide` needs a value for each of them.',
        )
        // A binary value cannot be typed, so a table that needs one cannot be added to.
        expect(await reason('SELECT * FROM tokens')).toBe(
          'A new row of `tokens` needs a value for `id`, and a binary value cannot be typed here.',
        )
      })

      it('marks the columns a new row is expected to fill, and the ones the database numbers', async () => {
        // The key here is `email`, the only key the result holds whole.
        const byEmail = await select('SELECT email, balance, bio FROM people')
        expect(byEmail.editing).toMatchObject({ key: [0], adding: { required: [0], auto: [] } })

        // No default and NOT NULL, but part of a key the database does not number: still for the person to give.
        const lines = await select('SELECT * FROM order_lines')
        expect(lines.editing).toMatchObject({ adding: { required: [0, 1], auto: [] } })
      })

      it('plans an INSERT that names only what was given, and runs nothing', async () => {
        const result = await select('SELECT * FROM people ORDER BY id')
        const count = (await select('SELECT COUNT(*) FROM people')).rows[0][0]
        const statements = await session.planEdits(
          request(result, [
            add([
              [1, "new'o@example.com"],
              [2, null],
              [3, ''],
              [5, '9007199254740995'],
            ]),
            add([]),
          ]),
        )
        expect(statements).toEqual([
          `INSERT INTO ${TABLE} (\`email\`, \`nick\`, \`bio\`, \`big\`) VALUES ('new''o@example.com', NULL, '', 9007199254740995)`,
          `INSERT INTO ${TABLE} () VALUES ()`,
        ])
        expect((await select('SELECT COUNT(*) FROM people')).rows[0][0]).toBe(count)
      })

      it('stores a new row exactly as typed, leaves the rest to the table, and says which id it got', async () => {
        const typed = {
          email: "o'neil@example.com",
          bio: 'C:\\temp\\new\n\t"quoted" and \'single\' \u00e9\u{1F994} 100%_',
          big: '-9007199254740993',
          prefs: '{"path": "C:\\\\x", "n": 12345678901234567890}',
          seen: '2026-11-24 23:59:58',
        }
        const result = await select('SELECT * FROM people ORDER BY id')
        const statements = await session.planEdits(
          request(result, [
            add([
              [1, typed.email],
              [3, typed.bio],
              [5, typed.big],
              [6, typed.prefs],
              [7, typed.seen],
            ]),
          ]),
        )
        const outcome = await session.applyEdits(statements)
        expect(outcome).toMatchObject({ ok: true })
        const [id] = (outcome.ok && outcome.insertIds) || []
        expect(id).toMatch(/^\d+$/)

        const [stored] = (
          await select(`SELECT email, nick, bio, balance, big, prefs, seen, initials FROM people WHERE id = ${id}`)
        ).rows
        expect(stored[0]).toBe(typed.email)
        // Not given, so the table decided: NULL where it allows it, its default where it has one.
        expect(stored[1]).toBeNull()
        expect(stored[2]).toBe(typed.bio)
        expect(stored[3]).toBe('0.0000')
        expect(stored[4]).toBe(typed.big)
        expect(stored[5]).toContain('12345678901234567890')
        expect(stored[6]).toBe(typed.seen)
        expect(stored[7]).toBe("o'")
      })

      it('adds rows in the same transaction as other changes, after them', async () => {
        await run("INSERT INTO people (id, email) VALUES (60, 'swap@example.com'), (61, 'stay@example.com')")
        const result = await select('SELECT * FROM people WHERE id >= 60 ORDER BY id')
        // The new row takes the address the deleted one had, which only works in this order.
        const statements = await session.planEdits(
          request(result, [
            { kind: 'delete', key: [60] },
            { kind: 'update', key: [61], set: [{ column: 3, value: 'kept' }] },
            add([[1, 'swap@example.com']]),
          ]),
        )
        const outcome = await session.applyEdits(statements)
        expect(outcome).toMatchObject({ ok: true })
        expect(outcome.ok && outcome.insertIds).toEqual([null, null, expect.stringMatching(/^\d+$/)])
        const after = await select("SELECT id, bio FROM people WHERE email IN ('swap@example.com', 'stay@example.com') ORDER BY id")
        expect(after.rows).toEqual([
          [61, 'kept'],
          [Number((outcome.ok && outcome.insertIds?.[2]) || 0), null],
        ])
      })

      it('says no id when the row was given its own key', async () => {
        const lines = await select('SELECT * FROM order_lines')
        const statements = await session.planEdits(
          request(lines, [
            add([
              [0, '8'],
              [1, '1'],
              [2, 'typed key'],
            ]),
          ]),
        )
        expect(statements).toEqual([
          `INSERT INTO \`${DB}\`.\`order_lines\` (\`order_id\`, \`line_no\`, \`note\`) VALUES (8, 1, 'typed key')`,
        ])
        expect(await session.applyEdits(statements)).toMatchObject({ ok: true, insertIds: [null] })
        expect((await select('SELECT note FROM order_lines WHERE order_id = 8')).rows).toEqual([['typed key']])
      })

      it('saves nothing when a new row is refused, whatever came before it', async () => {
        await run("UPDATE people SET bio = 'before' WHERE id = 1")
        const result = await select('SELECT * FROM people ORDER BY id')
        const count = (await select('SELECT COUNT(*) FROM people')).rows[0][0]

        // The address is taken.
        const duplicate = await session.applyEdits(
          await session.planEdits(
            request(result, [
              { kind: 'update', key: [1], set: [{ column: 3, value: 'after' }] },
              add([[1, 'fresh@example.com']]),
              add([[1, 'ada@example.com']]),
            ]),
          ),
        )
        expect(duplicate).toMatchObject({ ok: false, statement: 2, code: 'ER_DUP_ENTRY' })

        // `email` has no default, and nothing gave it a value.
        const missing = await session.applyEdits(
          await session.planEdits(
            request(result, [{ kind: 'update', key: [1], set: [{ column: 3, value: 'after' }] }, add([[2, 'nobody']])]),
          ),
        )
        expect(missing).toMatchObject({ ok: false, statement: 1, code: 'ER_NO_DEFAULT_FOR_FIELD' })

        expect(await bio(1)).toBe('before')
        expect((await select('SELECT COUNT(*) FROM people')).rows[0][0]).toBe(count)
      })

      it('saves nothing when a lenient server would make up a value for a new row', async () => {
        const result = await select('SELECT * FROM people ORDER BY id')
        const count = (await select('SELECT COUNT(*) FROM people')).rows[0][0]
        const statements = await session.planEdits(request(result, [add([[2, 'lenient']])]))
        await run("SET SESSION sql_mode = ''")
        try {
          // Without strict mode the server stores an empty address and only warns.
          const outcome = await session.applyEdits(statements)
          expect(outcome).toMatchObject({ ok: false, statement: 0, code: 'WARNING' })
          expect(outcome.ok === false && outcome.message).toMatch(/'email' doesn't have a default value/)
        } finally {
          await run('SET SESSION sql_mode = DEFAULT')
        }
        expect((await select('SELECT COUNT(*) FROM people')).rows[0][0]).toBe(count)
      })

      it('lets a trigger give the value a new row left out', async () => {
        await run('CREATE TABLE stamped (id INT PRIMARY KEY AUTO_INCREMENT, code VARCHAR(20) NOT NULL, note VARCHAR(20))')
        await run("CREATE TRIGGER stamped_code BEFORE INSERT ON stamped FOR EACH ROW SET NEW.code = CONCAT('S-', COALESCE(NEW.note, ''))")
        const result = await select('SELECT * FROM stamped')
        // `code` is marked as expected, but leaving it out is the server's call, not ours.
        expect(result.editing).toMatchObject({ adding: { required: [1], auto: [0] } })
        const outcome = await session.applyEdits(await session.planEdits(request(result, [add([[2, 'x']])])))
        expect(outcome).toMatchObject({ ok: true })
        expect((await select('SELECT code, note FROM stamped')).rows).toEqual([['S-x', 'x']])
      })

      it('counts an INSERT that adds more or fewer rows than one as a failure', async () => {
        const count = (await select('SELECT COUNT(*) FROM order_lines')).rows[0][0]
        const two = await session.applyEdits([
          `INSERT INTO \`${DB}\`.\`order_lines\` (\`order_id\`, \`line_no\`) VALUES (9, 1), (9, 2)`,
        ])
        expect(two).toMatchObject({ ok: false, statement: 0, code: 'ROW_COUNT' })
        expect(two.ok === false && two.message).toBe('The statement added 2 rows instead of one.')
        const none = await session.applyEdits([
          `INSERT INTO \`${DB}\`.\`order_lines\` (\`order_id\`, \`line_no\`) SELECT 9, 1 FROM DUAL WHERE FALSE`,
        ])
        expect(none).toMatchObject({ ok: false, statement: 0, code: 'ROW_COUNT' })
        expect((await select('SELECT COUNT(*) FROM order_lines')).rows[0][0]).toBe(count)
      })

      it('offers adding to a table that has no rows yet', async () => {
        await run('CREATE TABLE fresh (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(10) NOT NULL DEFAULT \'new\')')
        const empty = await select('SELECT * FROM fresh')
        expect(empty.rows).toEqual([])
        expect(empty.editing).toMatchObject({ key: [0], adding: { required: [], auto: [0] } })
        const outcome = await session.applyEdits(await session.planEdits(request(empty, [add([])])))
        expect(outcome).toMatchObject({ ok: true, insertIds: ['1'] })
        expect((await select('SELECT * FROM fresh')).rows).toEqual([[1, 'new']])
      })
    })

    describe('a table opened with a filter and an order', () => {
      const stock = { database: DB, table: 'stock' }
      const all: TableView = { where: '', orderBy: '' }

      /** The rows a view keeps, read the way the app reads them. */
      async function open(view: TableView): Promise<RowsResult> {
        return select(await session.tableQuery(stock, view))
      }

      /** The view after a click on a cell: only the rows with this value, or only the others. */
      async function filtered(column: ResultColumn, value: CellValue, exclude = false, from = all) {
        return session.changeView(from, { kind: 'filter', column, value, exclude })
      }

      const ids = (result: RowsResult) => result.rows.map((row) => row[0])

      beforeAll(async () => {
        await run(
          `CREATE TABLE stock (
             id INT PRIMARY KEY AUTO_INCREMENT,
             sku VARCHAR(20) NOT NULL,
             bin CHAR(2),
             qty INT,
             big BIGINT UNSIGNED,
             cost DECIMAL(10, 2),
             weight FLOAT,
             meta JSON,
             seen DATETIME,
             note TEXT
           )`,
        )
        await run(
          `INSERT INTO stock (sku, bin, qty, big, cost, weight, meta, seen, note) VALUES
             ('bolt', 'A1', 5, 9007199254740993, 9.50, 1.1, '{"tags": ["m6", "steel"], "n": 1}', '2026-01-02 03:04:05', 'plain'),
             ('nut', 'A1', 12, 9007199254740992, 0.10, 0.2, '{"n": 1, "tags": ["m6", "steel"]}', '2026-01-02 03:04:06', 'it''s'),
             ('washer', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
             ('screw', 'B2', 5, 1, 9.5, 3, '[]', NULL, 'C:\\\\temp\\\\x'),
             ('rivet', 'b2', 0, 2, 12.00, 4, '{"tags": []}', '2026-01-02 03:04:05', '100%_done')`,
        )
      })

      it('says for each column whether it can hold NULL', async () => {
        const result = await open(all)
        expect(result.columns.map((column) => [column.name, column.nullable]).slice(0, 4)).toEqual([
          ['id', false],
          ['sku', false],
          ['bin', true],
          ['qty', true],
        ])
      })

      it('reads only the rows a view keeps, in its order, and they can still be edited', async () => {
        const view = { where: "bin = 'A1' OR qty = 0", orderBy: 'qty DESC, id' }
        expect(await session.tableQuery(stock, view)).toBe(
          `SELECT * FROM \`${DB}\`.\`stock\`\nWHERE bin = 'A1' OR qty = 0\nORDER BY qty DESC, id`,
        )
        const result = await open(view)
        expect(result.rows.map((row) => row[1])).toEqual(['nut', 'bolt', 'rivet'])
        expect(result.readOnly).toBeUndefined()
        expect(result.editing).toMatchObject({ table: stock, key: [0], adding: { required: [1], auto: [0] } })

        // And a change made there is planned against the table itself.
        const statements = await session.planEdits(
          request(result, [{ kind: 'update', key: [result.rows[0][0]], set: [{ column: 3, value: '13' }] }]),
        )
        expect(statements).toEqual([`UPDATE \`${DB}\`.\`stock\` SET \`qty\` = 13 WHERE \`id\` = 2`])
      })

      it('finds the rows that hold a value picked from a cell, whatever its type', async () => {
        const table = await open({ where: '', orderBy: 'id' })
        const column = (name: string) => table.columns.findIndex((item) => item.name === name)
        /** The ids of the rows that hold what row `row` holds in `name`. */
        const sameAs = async (row: number, name: string) => {
          const index = column(name)
          return ids(await open({ ...(await filtered(table.columns[index], table.rows[row][index])), orderBy: 'id' }))
        }

        expect(await sameAs(0, 'sku')).toEqual([1])
        expect(await sameAs(0, 'qty')).toEqual([1, 4])
        // One apart, and both beyond what a double can tell apart.
        expect(await sameAs(0, 'big')).toEqual([1])
        expect(await sameAs(1, 'big')).toEqual([2])
        // 9.50 and 9.5 are the same amount.
        expect(await sameAs(0, 'cost')).toEqual([1, 4])
        expect(await sameAs(0, 'seen')).toEqual([1, 5])
        // The same document, whatever order its keys were written in.
        expect(await sameAs(0, 'meta')).toEqual([1, 2])
        expect(await sameAs(3, 'meta')).toEqual([4])
        // Quotes, backslashes and the wildcards of LIKE are all just text.
        expect(await sameAs(1, 'note')).toEqual([2])
        expect(await sameAs(3, 'note')).toEqual([4])
        expect(await sameAs(4, 'note')).toEqual([5])
        // The column's own collation decides what counts as the same text.
        expect(await sameAs(3, 'bin')).toEqual([4, 5])
      })

      it('finds text with a backslash when the session does not treat it as an escape', async () => {
        const table = await open({ where: '', orderBy: 'id' })
        const note = table.columns.findIndex((item) => item.name === 'note')
        await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
        try {
          const view = await filtered(table.columns[note], table.rows[3][note])
          expect(view.where).toBe("`note` = 'C:\\temp\\x'")
          expect(ids(await open(view))).toEqual([4])
        } finally {
          await run('SET SESSION sql_mode = DEFAULT')
        }
      })

      it('keeps the rows that hold NULL when a value is excluded', async () => {
        const table = await open({ where: '', orderBy: 'id' })
        const bin = table.columns[2]
        const view = await filtered(bin, 'A1', true)
        expect(view.where).toBe("(`bin` <> 'A1' OR `bin` IS NULL)")
        expect(ids(await open({ ...view, orderBy: 'id' }))).toEqual([3, 4, 5])
        // A column that cannot hold NULL needs no such care.
        expect((await filtered(table.columns[1], 'bolt', true)).where).toBe("`sku` <> 'bolt'")
      })

      it('asks for NULL, and for anything but NULL', async () => {
        const qty = (await open(all)).columns[3]
        expect(ids(await open(await filtered(qty, null)))).toEqual([3])
        expect(ids(await open({ ...(await filtered(qty, null, true)), orderBy: 'id' }))).toEqual([1, 2, 4, 5])
      })

      it('adds to the filter that is there without changing what it meant', async () => {
        const qty = (await open(all)).columns[3]
        const view = await filtered(qty, 5, false, { where: "bin = 'A1' OR bin = 'B2'", orderBy: 'id DESC' })
        expect(view).toEqual({ where: "(bin = 'A1' OR bin = 'B2') AND `qty` = 5", orderBy: 'id DESC' })
        // Without the brackets the nut would be here too.
        expect(ids(await open(view))).toEqual([4, 1])

        // A comment at the end of what is there stays at the end, after the bracket has closed.
        const noted = await filtered(qty, 5, false, { where: "bin = 'A1' OR bin = 'B2' -- two bins", orderBy: 'id DESC' })
        expect(noted.where).toBe("(bin = 'A1' OR bin = 'B2') AND `qty` = 5 -- two bins")
        expect(ids(await open(noted))).toEqual([4, 1])
      })

      it('will not look for a row by an approximate number', async () => {
        const table = await open(all)
        const weight = table.columns.findIndex((item) => item.name === 'weight')
        await expect(filtered(table.columns[weight], table.rows[0][weight])).rejects.toThrow(/approximate numbers \(FLOAT\)/)
      })

      it('orders by one column either way, and stops', async () => {
        const qty = (await open(all)).columns[3]
        const sorted = (direction: 'asc' | 'desc' | null, from = all) =>
          session.changeView(from, { kind: 'sort', column: qty, direction })

        const up = await sorted('asc')
        expect(up).toEqual({ where: '', orderBy: '`qty`' })
        expect((await open(up)).rows.map((row) => row[3])).toEqual([null, 0, 5, 5, 12])
        const down = await sorted('desc', { where: 'qty IS NOT NULL', orderBy: '`qty`' })
        expect(down).toEqual({ where: 'qty IS NOT NULL', orderBy: '`qty` DESC' })
        expect((await open(down)).rows.map((row) => row[3])).toEqual([12, 5, 5, 0])
        expect(await sorted(null, down)).toEqual({ where: 'qty IS NOT NULL', orderBy: '' })
      })

      it('orders rows that sort alike by the primary key, so a page cannot show one twice', async () => {
        expect(await session.tableQuery(stock, { where: '', orderBy: '`qty` DESC' })).toBe(
          `SELECT * FROM \`${DB}\`.\`stock\`\nORDER BY \`qty\` DESC, \`id\``,
        )
        expect((await open({ where: '', orderBy: '`bin`' })).rows.map((row) => row[0])).toEqual([3, 1, 2, 4, 5])
      })

      it('keeps a comment in the filter from swallowing the order', async () => {
        const result = await open({ where: 'qty > 0 -- in stock', orderBy: 'qty DESC, id' })
        expect(result.rows.map((row) => row[1])).toEqual(['nut', 'bolt', 'screw'])
      })

      it('leaves a condition that makes no sense for the server to refuse', async () => {
        const result = await session.execute(await session.tableQuery(stock, { where: 'colour = 1', orderBy: '' }), options)
        expect(result).toMatchObject({ kind: 'error', code: 'ER_BAD_FIELD_ERROR' })
      })
    })

    it('stays usable for ordinary statements after a save', async () => {
      expect(await session.applyEdits([`UPDATE ${TABLE} SET \`bio\` = 'last' WHERE \`id\` = 1`])).toMatchObject({
        ok: true,
      })
      const capped = rows(await session.execute('SELECT n FROM many ORDER BY n', { rowLimit: 10 }))
      expect(capped.rows).toHaveLength(10)
      expect(capped.truncated).toBe(true)
      expect(await bio(1)).toBe('last')
    })
  })

  describe('rows written out as SQL', () => {
    async function run(sql: string) {
      const result = await session.execute(sql, options)
      expect(result, sql).not.toMatchObject({ kind: 'error' })
      return result
    }

    async function select(sql: string): Promise<RowsResult> {
      return rows(await session.execute(sql, options))
    }

    beforeAll(async () => {
      await session.setDatabase(DB)
      await run(
        `CREATE TABLE copied (
           id INT PRIMARY KEY,
           label VARCHAR(40),
           amount DECIMAL(20, 4),
           big BIGINT,
           doc JSON,
           at DATETIME(3),
           raw VARBINARY(8),
           ratio DOUBLE
         )`,
      )
      await run(
        `INSERT INTO copied VALUES
           (1, 'it''s a \\\\ back\\nslash', 12345678901234.5678, 9007199254740993, '{"n": 1.50, "s": "x"}', '2026-01-02 03:04:05.678', x'DEADBEEF', 0.1),
           (2, '', 0.0001, -1, '{"say": "\\\\"hi\\\\" \\\\\\\\ \\\\u00e9"}', NULL, x'', NULL),
           (3, NULL, NULL, NULL, NULL, NULL, NULL, 2.5)`,
      )
    })

    /** Every row of `copied`, in order. */
    async function everything() {
      return select('SELECT * FROM copied ORDER BY id')
    }

    it('writes INSERT statements that put the same rows back, however the session reads a backslash', async () => {
      const before = await everything()
      expect(before.rows[0][1]).toContain('\\')
      const statements = await Promise.all(
        before.rows.map((row) => session.rowsAsSql({ kind: 'insert', columns: before.columns, rows: [row] })),
      )
      await run('DELETE FROM copied')
      for (const statement of statements) await run(statement)
      expect((await everything()).rows).toEqual(before.rows)

      // The same statements, run where a backslash is an ordinary character.
      await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
      try {
        await run('DELETE FROM copied')
        for (const statement of statements) await run(statement)
      } finally {
        await run("SET SESSION sql_mode = REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', '')")
      }
      expect((await everything()).rows).toEqual(before.rows)
    })

    it('writes a WHERE clause that finds the rows it was written from, and no others', async () => {
      const all = await everything()
      const exact = all.columns.map((column, index) => ({ column, index })).filter(({ column }) => column.name !== 'ratio')
      const pick = (row: CellValue[]) => exact.map(({ index }) => row[index])
      for (const chosen of [[all.rows[0]], [all.rows[1], all.rows[2]], all.rows]) {
        const where = await session.rowsAsSql({ kind: 'where', columns: exact.map(({ column }) => column), rows: chosen.map(pick) })
        expect((await select(`SELECT * FROM copied ${where} ORDER BY id`)).rows, where).toEqual(chosen)
      }
      // One column, as a list of its values.
      const [idColumn] = all.columns
      const where = await session.rowsAsSql({ kind: 'where', columns: [idColumn], rows: [[3], [1]] })
      expect(where).toBe('WHERE `id` IN (3, 1)')
      expect((await select(`SELECT id FROM copied ${where} ORDER BY id`)).rows).toEqual([[1], [3]])
    })

    it('writes a WHERE clause that can be added to a query that joins tables', async () => {
      const query = 'SELECT a.id, b.id FROM copied a JOIN copied b ON b.id = a.id'
      const joined = await select(query)
      const tables = [...new Set(joined.columns.flatMap((column) => (column.table ? [column.table] : [])))]
      // Only the first table's column is chosen, and both are called `id`.
      const where = await session.rowsAsSql({ kind: 'where', columns: [joined.columns[0]], rows: [[3], [1]], tables })
      expect(where).toBe('WHERE `a`.`id` IN (3, 1)')
      expect((await select(`${query} ${where} ORDER BY a.id`)).rows).toEqual([
        [1, 1],
        [3, 3],
      ])
    })
  })

  describe('changing tables', () => {
    const SHAPES = 'hedgerow_driver_shapes'
    /** What MySQL 8.4 answers to SHOW CREATE TABLE for a table with a bit of everything in it. Also a statement that makes one. */
    const KITCHEN_SINK = readFileSync(join(import.meta.dirname, 'testdata/kitchen-sink.sql'), 'utf8')

    async function run(sql: string) {
      const result = await session.execute(sql, options)
      expect(result, sql).not.toMatchObject({ kind: 'error' })
      return result
    }

    /** Runs the statements a change comes to, and gives back what was said of it. */
    async function carryOut(change: SchemaChange) {
      const plan = await session.planSchemaChange(change)
      for (const statement of plan.statements) await run(statement)
      return plan
    }

    const ref = (table: string) => ({ database: SHAPES, table })
    const describe_ = async (table: string) => (await session.describeTable(ref(table))).definition
    const shown = async (table: string) =>
      String(rows(await session.execute(`SHOW CREATE TABLE \`${SHAPES}\`.\`${table}\``, options)).rows[0][1])

    function column(name: string, type: string, more: Partial<ColumnDefinition> = {}): ColumnDefinition {
      return { name, type, nullable: true, default: null, autoIncrement: false, comment: '', extra: '', ...more }
    }

    /** A table as the driver describes it once it exists: everything in it is what it was. */
    function existing(table: TableDefinition): TableDefinition {
      return {
        ...table,
        columns: table.columns.map((each) => ({ ...each, was: each.name })),
        indexes: table.indexes.map((each) => ({ ...each, was: each.kind === 'primary' ? 'PRIMARY' : each.name })),
        foreignKeys: table.foreignKeys.map((each) => ({ ...each, was: each.name })),
      }
    }

    beforeAll(async () => {
      await run(`DROP DATABASE IF EXISTS ${SHAPES}`)
      await run(`CREATE DATABASE ${SHAPES} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
      await session.setDatabase(SHAPES)
      await run('CREATE TABLE kitchen_parent (id INT UNSIGNED PRIMARY KEY, code CHAR(3) NOT NULL, UNIQUE KEY parent_code (code))')
      await run(KITCHEN_SINK)
    })

    afterAll(async () => {
      await session.execute(`DROP DATABASE IF EXISTS ${SHAPES}`, options)
      await session.setDatabase(DB)
    })

    it('describes a table completely enough to write every column again', async () => {
      const before = await shown('kitchen_sink')
      const { definition, notes } = await session.describeTable(ref('kitchen_sink'))
      expect(definition.columns).toHaveLength(20)
      expect(definition.indexes).toHaveLength(10)
      expect(definition.foreignKeys.map((key) => [key.name, key.references])).toEqual([
        ['sink_code_fk', { database: SHAPES, table: 'kitchen_parent', columns: ['code'] }],
        ['sink_parent_fk', { database: SHAPES, table: 'kitchen_parent', columns: ['id'] }],
      ])
      expect(notes).toEqual(['This table has 2 check constraints. They are kept as they are.'])

      // MySQL has to be told the whole of a column to change any of it. So every column gets
      // another comment, and then its own back. If anything about one was not written back,
      // the table would not say what it said before.
      const marked = structuredClone(definition)
      for (const each of marked.columns) each.comment = `${each.comment} (seen)`
      const there = await carryOut({ kind: 'alter', table: ref('kitchen_sink'), before: definition, after: marked })
      expect(there.statements).toHaveLength(1)
      expect(there.warnings).toEqual([])
      expect((await describe_('kitchen_sink')).columns.map((each) => each.comment)).toEqual(
        marked.columns.map((each) => each.comment),
      )

      const back = await carryOut({ kind: 'alter', table: ref('kitchen_sink'), before: marked, after: definition })
      expect(back.statements).toHaveLength(1)
      expect(await shown('kitchen_sink')).toBe(before)
      expect(await describe_('kitchen_sink')).toEqual(definition)
    })

    it('makes the table it was asked for', async () => {
      const wanted: TableDefinition = {
        name: 'returns',
        comment: "what came back, and why it's here",
        columns: [
          column('id', 'int unsigned', { nullable: false, autoIncrement: true }),
          column('parent_id', 'int unsigned', { nullable: false }),
          column('reason', 'varchar(60)', { nullable: false, default: "'none \\\\ given'", comment: 'in the customer\'s words' }),
          column('amount', 'decimal(10,2)', { default: "'0.00'" }),
          column('at', 'timestamp', { default: 'CURRENT_TIMESTAMP', extra: 'ON UPDATE CURRENT_TIMESTAMP' }),
        ],
        indexes: [
          // In the order the server lists them: the primary key, the unique ones, the rest.
          { name: '', kind: 'primary', parts: [{ column: 'id' }], extra: '' },
          { name: 'returns_reason', kind: 'unique', parts: [{ column: 'reason', length: 20 }, { column: 'amount', descending: true }], extra: '' },
          { name: 'returns_parent', kind: 'index', parts: [{ column: 'parent_id' }], extra: '' },
        ],
        foreignKeys: [
          {
            name: 'returns_parent_fk',
            columns: ['parent_id'],
            references: { database: SHAPES, table: 'kitchen_parent', columns: ['id'] },
            onDelete: 'CASCADE',
            onUpdate: 'NO ACTION',
          },
        ],
      }
      const plan = await carryOut({ kind: 'create', database: SHAPES, table: wanted })
      expect(plan.statements).toHaveLength(1)
      expect(await describe_('returns')).toEqual(existing(wanted))
    })

    it('changes a table in one statement and leaves its rows alone', async () => {
      await run(
        `CREATE TABLE stock (
           id INT UNSIGNED NOT NULL AUTO_INCREMENT,
           sku VARCHAR(20) NOT NULL COMMENT 'as printed',
           qty INT NOT NULL DEFAULT 0,
           bin CHAR(4),
           note TEXT,
           parent_id INT UNSIGNED,
           PRIMARY KEY (id),
           UNIQUE KEY stock_sku (sku),
           KEY stock_bin (bin),
           KEY stock_parent (parent_id)
         ) COMMENT='before'`,
      )
      await run("INSERT INTO stock (sku, qty, bin, note) VALUES ('A-1', 5, 'B001', 'first'), ('A-2', 0, NULL, NULL)")
      const before = await describe_('stock')

      const after = structuredClone(before)
      const [id, sku, qty, bin, note, parent] = after.columns
      sku.name = 'code'
      sku.type = 'varchar(40)'
      qty.type = 'bigint'
      note.name = 'remark'
      after.columns = [id, parent, { ...column('added_at', 'datetime', { nullable: false, default: 'CURRENT_TIMESTAMP' }) }, sku, note, qty]
      after.columns.push(column('weight', 'decimal(8,3)', { comment: 'in kilograms' }))
      void bin
      after.indexes = [
        after.indexes[0],
        { ...after.indexes[1], name: 'stock_code', parts: [{ column: 'code' }] },
        after.indexes[3],
        { name: 'stock_qty', kind: 'index', parts: [{ column: 'qty', descending: true }, { column: 'code', length: 5 }], extra: '' },
      ]
      after.foreignKeys = [
        {
          name: 'stock_parent_fk',
          columns: ['parent_id'],
          references: { database: SHAPES, table: 'kitchen_parent', columns: ['id'] },
          onDelete: 'SET NULL',
          onUpdate: 'CASCADE',
        },
      ]
      after.comment = 'after'
      after.name = 'stock_items'

      const plan = await carryOut({ kind: 'alter', table: ref('stock'), before, after })
      expect(plan.statements).toHaveLength(1)
      expect(plan.statements[0].split('\n').map((line) => line.trim().replace(/,$/, ''))).toEqual([
        `ALTER TABLE \`${SHAPES}\`.\`stock\``,
        // The index on `bin` goes with its only column, so it is not named.
        'DROP COLUMN `bin`',
        'RENAME COLUMN `note` TO `remark`',
        'MODIFY COLUMN `parent_id` int unsigned AFTER `id`',
        'ADD COLUMN `added_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP AFTER `parent_id`',
        "CHANGE COLUMN `sku` `code` varchar(40) NOT NULL COMMENT 'as printed'",
        'MODIFY COLUMN `qty` bigint NOT NULL DEFAULT \'0\' AFTER `remark`',
        'ADD COLUMN `weight` decimal(8,3) COMMENT \'in kilograms\'',
        'RENAME INDEX `stock_sku` TO `stock_code`',
        'ADD INDEX `stock_qty` (`qty` DESC, `code`(5))',
        `ADD CONSTRAINT \`stock_parent_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`${SHAPES}\`.\`kitchen_parent\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE`,
        "COMMENT = 'after'",
        `RENAME TO \`${SHAPES}\`.\`stock_items\``,
      ])
      expect(plan.warnings).toEqual([
        'Dropping `bin` deletes every value it holds.',
        'Views and stored code that name `stock` are not changed, and fail until they name `stock_items`.',
      ])

      expect(await describe_('stock_items')).toEqual(existing(after))
      const kept = rows(await session.execute('SELECT id, code, qty, remark FROM stock_items ORDER BY id', options))
      expect(kept.rows).toEqual([
        [1, 'A-1', 5, 'first'],
        [2, 'A-2', 0, null],
      ])
    })

    it('replaces a foreign key in two statements, which MySQL needs', async () => {
      const before = await describe_('stock_items')
      const after = structuredClone(before)
      after.foreignKeys[0].onDelete = 'CASCADE'
      const plan = await carryOut({ kind: 'alter', table: ref('stock_items'), before, after })
      expect(plan.statements).toHaveLength(2)
      expect(plan.warnings).toEqual([expect.stringContaining('MySQL cannot replace a foreign key in one statement')])
      expect((await describe_('stock_items')).foreignKeys).toEqual(after.foreignKeys)

      // In one statement it is refused, which is why there are two.
      const [drop, add] = plan.statements.map((statement) => statement.split('\n')[1].trim())
      const together = await session.execute(`ALTER TABLE stock_items ${drop}, ${add}`, options)
      expect(together).toMatchObject({ kind: 'error', code: 'ER_FK_DUP_NAME' })
    })

    it('puts columns in the order asked for, whatever that order is', async () => {
      const names = ['a', 'b', 'c', 'd', 'e', 'f']
      await run(`CREATE TABLE shuffled (${names.map((name) => `${name} INT`).join(', ')})`)
      // A fixed sequence that looks random, so a failure can be run again.
      let seed = 11
      const next = (below: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % below
      for (let round = 0; round < 12; round++) {
        const before = await describe_('shuffled')
        const wanted = structuredClone(before.columns).filter(() => next(6) > 0)
        for (let at = wanted.length - 1; at > 0; at--) {
          const other = next(at + 1)
          ;[wanted[at], wanted[other]] = [wanted[other], wanted[at]]
        }
        if (next(2) === 0) wanted.splice(next(wanted.length + 1), 0, column(`n${round}`, 'int'))
        if (wanted.length > 1 && next(3) === 0) wanted[next(wanted.length)].name += 'x'
        if (wanted.length === 0) continue
        await carryOut({ kind: 'alter', table: ref('shuffled'), before, after: { ...before, columns: wanted } })
        expect((await describe_('shuffled')).columns.map((each) => each.name), `round ${round}`).toEqual(
          wanted.map((each) => each.name),
        )
      }
    })

    it('keeps a default that holds a backslash, however the session reads one', async () => {
      await run("CREATE TABLE paths (id INT PRIMARY KEY, folder VARCHAR(40) NOT NULL DEFAULT 'C:\\\\temp' COMMENT 'a \\\\ in it')")
      const stored = async () => {
        await run('DELETE FROM paths')
        await run('INSERT INTO paths (id) VALUES (1)')
        return rows(await session.execute('SELECT folder FROM paths', options)).rows[0][0]
      }
      expect(await stored()).toBe('C:\\temp')

      await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
      try {
        const before = await describe_('paths')
        // Written for this session, which takes a backslash as it stands.
        expect(before.columns[1].default).toBe("'C:\\temp'")
        expect(before.columns[1].comment).toBe('a \\ in it')
        const after = structuredClone(before)
        after.columns[1].type = 'varchar(60)'
        await carryOut({ kind: 'alter', table: ref('paths'), before, after })
        expect(await stored()).toBe('C:\\temp')
        expect((await describe_('paths')).columns[1]).toEqual({ ...before.columns[1], type: 'varchar(60)' })
      } finally {
        await run("SET SESSION sql_mode = REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', '')")
      }
      expect((await describe_('paths')).columns[1].default).toBe("'C:\\\\temp'")
    })

    it('renames, empties and drops a table, and drops a view', async () => {
      await run('CREATE TABLE scrap (id INT PRIMARY KEY AUTO_INCREMENT, note VARCHAR(10))')
      await run("INSERT INTO scrap (note) VALUES ('a'), ('b')")
      await run('CREATE VIEW scrap_notes AS SELECT note FROM scrap')
      const count = async (table: string) => rows(await session.execute(`SELECT COUNT(*) FROM ${table}`, options)).rows[0][0]

      await carryOut({ kind: 'rename', table: ref('scrap'), to: 'scrap heap' })
      expect(await count('`scrap heap`')).toBe(2)
      await carryOut({ kind: 'truncate', table: ref('scrap heap') })
      expect(await count('`scrap heap`')).toBe(0)

      await carryOut({ kind: 'drop', table: ref('scrap_notes'), view: true })
      await carryOut({ kind: 'drop', table: ref('scrap heap'), view: false })
      const left = (await session.describeDatabase(SHAPES)).tables
      expect(left.map((table) => table.name)).not.toEqual(expect.arrayContaining(['scrap heap', 'scrap_notes']))
    })

    // Either way of renaming, since which one is written depends on how old the server is.
    it.each([
      ['RENAME COLUMN', true],
      ['CHANGE COLUMN', false],
    ])('renames columns in a chain, a swap and a ring with %s, and each keeps its values', async (_clause, renamesColumns) => {
      await run('DROP TABLE IF EXISTS ring')
      await run('CREATE TABLE ring (a INT, b INT, c INT, d INT, KEY by_b (b))')
      await run('INSERT INTO ring VALUES (1, 2, 3, 4)')

      /** Gives columns other names in one statement, and reads the row back under them. */
      const rename = async (names: Record<string, string>, more?: (after: TableDefinition) => void) => {
        const before = await describe_('ring')
        const after = structuredClone(before)
        for (const each of after.columns) each.name = names[each.name] ?? each.name
        for (const each of after.indexes) {
          for (const part of each.parts) if ('column' in part) part.column = names[part.column] ?? part.column
        }
        more?.(after)
        const plan = schemaPlan(
          { kind: 'alter', table: ref('ring'), before, after },
          { mode: { backslashEscapes: true }, renamesColumns },
        )
        expect(plan.statements).toHaveLength(1)
        await run(plan.statements[0])
        const row = rows(await session.execute('SELECT * FROM ring', options))
        return Object.fromEntries(row.columns.map((each, at) => [each.name, row.rows[0][at]]))
      }
      /** The column the index is on, which began as `b` and holds 2. */
      const indexed = async () => (await describe_('ring')).indexes[0].parts

      // A chain: `a` takes the name `b` has, in the statement that gives `b` another.
      expect(await rename({ a: 'b', b: 'e' })).toEqual({ b: 1, e: 2, c: 3, d: 4 })
      expect(await indexed()).toEqual([{ column: 'e' }])
      // A swap.
      expect(await rename({ b: 'e', e: 'b' })).toEqual({ e: 1, b: 2, c: 3, d: 4 })
      expect(await indexed()).toEqual([{ column: 'b' }])
      // A ring of three.
      expect(await rename({ e: 'b', b: 'c', c: 'e' })).toEqual({ b: 1, c: 2, e: 3, d: 4 })
      expect(await indexed()).toEqual([{ column: 'c' }])
      // And a swap in which one column also changes its type, with another moved to the front.
      const mixed = await rename({ b: 'c', c: 'b' }, (after) => {
        after.columns[0].type = 'bigint'
        after.columns.unshift(after.columns.pop()!)
      })
      expect(mixed).toEqual({ d: 4, c: 1, b: 2, e: 3 })
      expect(Object.keys(mixed)).toEqual(['d', 'c', 'b', 'e'])
      expect((await describe_('ring')).columns.map((each) => [each.name, each.type])).toEqual([
        ['d', 'int'],
        ['c', 'bigint'],
        ['b', 'int'],
        ['e', 'int'],
      ])
      expect(await indexed()).toEqual([{ column: 'b' }])
    })

    it('does not take a view for a table', async () => {
      await run('CREATE VIEW parent_codes AS SELECT code FROM kitchen_parent')
      await expect(session.describeTable(ref('parent_codes'))).rejects.toThrow(/is a view, not a table/)
      await expect(session.describeTable(ref('no_such_table'))).rejects.toThrow(/doesn't exist/)
    })

    it('refuses a change that cannot be written, in words for a person', async () => {
      const before = await describe_('kitchen_parent')
      const after = structuredClone(before)
      after.columns[1].type = ''
      await expect(session.planSchemaChange({ kind: 'alter', table: ref('kitchen_parent'), before, after })).rejects.toThrow(
        '`code` has no type.',
      )
    })
  })

  describe('stored programs', () => {
    const PROGRAMS = 'hedgerow_driver_programs'
    /** What the sample shop holds besides its tables, as written for the mysql client. */
    const SCRIPT = readFileSync(join(import.meta.dirname, 'testdata/programs.sql'), 'utf8')
    const DEFINITIONS = SCRIPT.split(/^DELIMITER .*$/m)[1]
      .split(/;;\s*$/m)
      .map((each) => each.trim())
      .filter(Boolean)

    async function run(sql: string, on: DriverSession = session) {
      const result = await on.execute(sql, options)
      expect(result, sql).not.toMatchObject({ kind: 'error' })
      return result
    }
    const ref = (kind: ProgramKind, name: string): ProgramRef => ({ database: PROGRAMS, kind, name })
    /** The definition the server gives, which is what making one again has to bring back. */
    async function shown(program: ProgramRef) {
      const answer = rows(await run(`SHOW CREATE ${program.kind} \`${PROGRAMS}\`.\`${program.name}\``)).rows[0]
      return { sqlMode: answer[1], definition: answer[program.kind === 'event' ? 3 : 2] }
    }

    beforeAll(async () => {
      await run(`DROP DATABASE IF EXISTS ${PROGRAMS}`)
      await run(`CREATE DATABASE ${PROGRAMS}`)
      await session.setDatabase(PROGRAMS)
      await run('CREATE TABLE products (id INT UNSIGNED PRIMARY KEY, price DECIMAL(10, 2) NOT NULL)')
      await run('CREATE TABLE orders (id BIGINT UNSIGNED PRIMARY KEY, customer_id INT UNSIGNED, status VARCHAR(20), total DECIMAL(12, 2), placed_at DATETIME)')
      await run("INSERT INTO orders VALUES (1, 7, 'paid', 12.50, '2026-01-02 03:04:05'), (2, 7, 'pending', 3.00, '2026-02-01 00:00:00')")
      for (const definition of DEFINITIONS) await run(definition)
    })

    afterAll(async () => {
      await session.execute(`DROP DATABASE IF EXISTS ${PROGRAMS}`, options)
      await session.setDatabase(DB)
    })

    it('lists them with what the tree shows of each, by name', async () => {
      const { tables, programs } = await session.describeDatabase(PROGRAMS)
      expect(tables.map((table) => table.name)).toEqual(['orders', 'products'])
      expect(programs).toEqual([
        {
          kind: 'procedure',
          name: 'customer_orders',
          parameters: [
            { name: 'p_customer_id', mode: 'in', dataType: 'int unsigned' },
            { name: 'p_status', mode: 'in', dataType: 'varchar(20)' },
          ],
          comment: 'Orders of one customer, newest first. A NULL status means every order.',
        },
        {
          kind: 'function',
          name: 'order_total',
          parameters: [{ name: 'p_order_id', mode: 'in', dataType: 'bigint unsigned' }],
          returns: 'decimal(12,2)',
          comment: 'What the items of an order add up to.',
        },
        {
          kind: 'procedure',
          name: 'refund_order',
          parameters: [
            { name: 'p_order_id', mode: 'in', dataType: 'bigint unsigned' },
            { name: 'p_refunded', mode: 'out', dataType: 'decimal(12,2)' },
          ],
          comment: 'Marks an order refunded, and gives back what it came to.',
        },
        { kind: 'trigger', name: 'products_price_check', table: 'products', timing: 'before', event: 'update' },
        {
          kind: 'event',
          name: 'deactivate_idle_customers',
          schedule: 'every 1 day',
          enabled: false,
          comment: 'Switched off. Marks customers with no order in a year as inactive.',
        },
      ])
    })

    it.each([
      ['procedure', 'customer_orders'],
      ['function', 'order_total'],
      ['trigger', 'products_price_check'],
      ['event', 'deactivate_idle_customers'],
    ] as const)('writes statements that make the %s %s again as it was, from any database', async (kind, name) => {
      const program = ref(kind, name)
      const before = await shown(program)
      const script = await session.programSource(program)
      expect(script.statements).toHaveLength(2)
      expect(script.statements[0]).toBe(`DROP ${kind.toUpperCase()} IF EXISTS \`${PROGRAMS}\`.\`${name}\``)
      expect(script.statements[1]).toContain(`${kind.toUpperCase()} \`${PROGRAMS}\`.\`${name}\``)
      // Nothing else to know when it was made by this user, under this session's sql_mode.
      expect(script.notes).toHaveLength(2)
      expect(script.notes[1]).toMatch(/If the CREATE fails/)

      // From another database, which has a table of the same name as the trigger's.
      await session.setDatabase(DB)
      await run('CREATE TABLE IF NOT EXISTS products (id INT PRIMARY KEY, price DECIMAL(10, 2))')
      try {
        for (const statement of script.statements) await run(statement)
      } finally {
        await run('DROP TABLE products')
        await session.setDatabase(PROGRAMS)
      }
      expect(await shown(program)).toEqual(before)
      // And nothing was made in the database the session was on.
      const { programs } = await session.describeDatabase(DB)
      expect(programs.filter((each) => each.name === name)).toEqual([])
    })

    it('says what making one again would not keep: its sql_mode, and its place among triggers', async () => {
      await run('SET @mode_before = @@SESSION.sql_mode')
      await run("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',ANSI_QUOTES')")
      await run('CREATE PROCEDURE quoted_names() SELECT "id" FROM products')
      await run('SET SESSION sql_mode = @mode_before')
      const quoted = await session.programSource(ref('procedure', 'quoted_names'))
      expect(quoted.notes.join(' ')).toMatch(/another sql_mode .*\nSET SESSION sql_mode = '[A-Z_,]*ANSI_QUOTES[A-Z_,]*';/)

      await run('CREATE TRIGGER products_price_round BEFORE UPDATE ON products FOR EACH ROW SET NEW.price = ROUND(NEW.price, 1)')
      const first = await session.programSource(ref('trigger', 'products_price_check'))
      expect(first.notes.join(' ')).toMatch(/Another trigger runs before an update of `products` after this one/)
      const last = await session.programSource(ref('trigger', 'products_price_round'))
      expect(last.notes).toHaveLength(2)
      await run(`DROP TRIGGER products_price_round`)
      await run(`DROP PROCEDURE quoted_names`)
    })

    it('says when making one again needs a privilege this user lacks, because someone else defined it', async () => {
      const user = 'hedgerow_programs_test'
      await run(`DROP USER IF EXISTS '${user}'@'%'`)
      await run(`CREATE USER '${user}'@'%' IDENTIFIED BY 'not-a-secret'`)
      await run(`GRANT ALL ON \`${PROGRAMS}\`.* TO '${user}'@'%'`)
      const other = await mysqlDriver.connect({ ...params, user, password: 'not-a-secret', database: PROGRAMS })
      try {
        // Allowed to run it and to drop it, but not to read how somebody else wrote it.
        await expect(other.programSource(ref('procedure', 'customer_orders'))).rejects.toThrow(
          /does not show this user how `customer_orders` is defined/,
        )
        await run(`GRANT SHOW_ROUTINE ON *.* TO '${user}'@'%'`)
        const script = await other.programSource(ref('procedure', 'customer_orders'))
        expect(script.notes.join(' ')).toMatch(/Its definer is .*SET_ANY_DEFINER/)
        // Made by this user, there is nothing to say.
        await run('CREATE PROCEDURE mine() SELECT 1', other)
        expect((await other.programSource(ref('procedure', 'mine'))).notes).toHaveLength(2)
        await run('DROP PROCEDURE mine', other)
      } finally {
        await other.close()
        await run(`DROP USER '${user}'@'%'`)
      }
    })

    it('passes on the server’s words for one that is not there', async () => {
      await expect(session.programSource(ref('procedure', 'no_such_thing'))).rejects.toThrow(/does not exist/)
    })

    it('writes a call that fails until values are put in, and then runs', async () => {
      const call = await session.programCall(ref('procedure', 'customer_orders'))
      expect(call.statements).toEqual([
        `CALL \`${PROGRAMS}\`.\`customer_orders\`(\n  p_customer_id /* int unsigned */,\n  p_status /* varchar(20) */\n)`,
      ])
      expect(await session.execute(call.statements[0], options)).toMatchObject({ kind: 'error', code: 'ER_BAD_FIELD_ERROR' })
      const filled = call.statements[0].replace('p_customer_id', '7').replace('p_status', "'paid'")
      expect(rows(await run(filled)).rows.map((row) => row[0])).toEqual([1])

      const refund = await session.programCall(ref('procedure', 'refund_order'))
      expect(refund.statements).toEqual([
        `CALL \`${PROGRAMS}\`.\`refund_order\`(\n  p_order_id /* bigint unsigned */,\n  @p_refunded /* OUT decimal(12,2) */\n)`,
        'SELECT @p_refunded',
      ])
      await run(refund.statements[0].replace('p_order_id', '1'))
      expect(rows(await run(refund.statements[1])).rows).toEqual([['12.50']])

      const total = await session.programCall(ref('function', 'order_total'))
      expect(total.statements).toEqual([
        `SELECT \`${PROGRAMS}\`.\`order_total\`(p_order_id /* bigint unsigned */) AS \`order_total\``,
      ])
      // The function reads a table this database does not have, and the server says so: it ran.
      expect(await session.execute(total.statements[0].replace('p_order_id', '1'), options)).toMatchObject({
        kind: 'error',
        code: 'ER_NO_SUCH_TABLE',
      })

      await expect(session.programCall(ref('trigger', 'products_price_check'))).rejects.toThrow(/runs by itself/)
    })

    it('writes a call that fails even for a parameter named like a value', async () => {
      await run(`CREATE PROCEDURE \`${PROGRAMS}\`.nulls(IN \`NULL\` INT, IN \`current_date\` DATE) SELECT \`NULL\`, \`current_date\``)
      try {
        const call = await session.programCall(ref('procedure', 'nulls'))
        expect(call.statements).toEqual([
          `CALL \`${PROGRAMS}\`.\`nulls\`(\n  \`NULL\` /* int */,\n  \`current_date\` /* date */\n)`,
        ])
        expect(await session.execute(call.statements[0], options)).toMatchObject({ kind: 'error', code: 'ER_BAD_FIELD_ERROR' })
      } finally {
        await run(`DROP PROCEDURE \`${PROGRAMS}\`.nulls`)
      }
    })

    it('knows every word this server reads as a value when it stands alone', async () => {
      const keywords = rows(await run('SELECT WORD FROM information_schema.KEYWORDS')).rows.map((row) => String(row[0]))
      const values: string[] = []
      for (const word of keywords) {
        if ((await session.execute(`SELECT ${word}`, options)).kind !== 'error') values.push(word)
      }
      expect(values.sort()).toEqual([...VALUE_WORDS].sort())
    })

    it('drops each kind, and the tree no longer shows it', async () => {
      for (const [kind, name] of [
        ['procedure', 'customer_orders'],
        ['function', 'order_total'],
        ['trigger', 'products_price_check'],
        ['event', 'deactivate_idle_customers'],
      ] as const) {
        const plan = await session.planSchemaChange({ kind: 'dropProgram', program: ref(kind, name) })
        expect(plan.statements).toEqual([`DROP ${kind.toUpperCase()} \`${PROGRAMS}\`.\`${name}\``])
        expect(plan.warnings[0]).toMatch(/cannot be undone/)
        for (const statement of plan.statements) await run(statement)
      }
      const { programs } = await session.describeDatabase(PROGRAMS)
      expect(programs.map((program) => program.name)).toEqual(['refund_order'])
    })
  })

  describe('importing rows from a file', () => {
    const TABLE = `\`${DB}\`.\`imported\``
    const target = { database: DB, table: 'imported' }
    let importer: DriverSession

    beforeAll(async () => {
      importer = await mysqlDriver.connect({ ...params, database: DB })
      await session.execute(
        `CREATE TABLE imported (
           id INT PRIMARY KEY,
           name VARCHAR(20) NOT NULL,
           price DECIMAL(30, 10),
           raw VARBINARY(8),
           doc JSON,
           flag BIT(8),
           made DATE,
           note VARCHAR(20) DEFAULT 'none'
         )`,
        options,
      )
    })

    afterAll(async () => {
      await importer.close()
    })

    const begin = () => importer.execute('START TRANSACTION', options)
    const stored = async () =>
      rows(await session.execute(`SELECT id, name, price, raw, doc, flag, made, note FROM ${TABLE} ORDER BY id`, options)).rows
    const clear = () => session.execute(`DELETE FROM ${TABLE}`, options)

    it("adds rows in the session's transaction, each value read as its column's kind", async () => {
      await begin()
      const outcome = await importer.importRows({
        table: target,
        columns: ['id', 'name', 'price', 'raw', 'doc', 'flag', 'made'],
        rows: [
          ['1', 'Zoë, "naïve"\nline ☕', '12345678901234567890.1234567890', '0xbeef', '{"a": [1, 2.50]}', '5', '2026-01-02'],
          ['2', '', null, null, null, null, null],
        ],
      })
      expect(outcome).toEqual({ ok: true, inserted: 2 })
      // Nobody else sees them until the transaction commits.
      expect(await stored()).toEqual([])
      await importer.execute('COMMIT', options)
      expect(await stored()).toEqual([
        [
          1,
          'Zoë, "naïve"\nline ☕',
          '12345678901234567890.1234567890',
          { type: 'binary', bytes: 2, preview: 'beef' },
          '{"a": [1, 2.5]}',
          5,
          '2026-01-02',
          'none',
        ],
        [2, '', null, null, null, null, null, 'none'],
      ])
      await clear()
    })

    it('takes back every row of a call when the table refuses one, and says which', async () => {
      await begin()
      expect(await importer.importRows({ table: target, columns: ['id', 'name'], rows: [['10', 'earlier']] })).toEqual({
        ok: true,
        inserted: 1,
      })
      const outcome = await importer.importRows({
        table: target,
        columns: ['id', 'name'],
        rows: [['11', 'a'], ['12', 'b'], ['11', 'again'], ['13', 'c']],
      })
      expect(outcome).toMatchObject({ ok: false, row: 2, code: 'ER_DUP_ENTRY', message: expect.stringMatching(/Duplicate entry '11'/) })
      // The earlier call's row is still in the transaction. None of the refused call's are.
      expect(rows(await importer.execute(`SELECT id FROM ${TABLE} ORDER BY id`, options)).rows).toEqual([[10]])

      const unreadable = await importer.importRows({
        table: target,
        columns: ['id', 'name', 'price'],
        rows: [['14', 'ok', '1.5'], ['15', 'ok', 'twelve']],
      })
      expect(unreadable).toMatchObject({ ok: false, row: 1, message: expect.stringMatching(/twelve/) })
      await importer.execute('ROLLBACK', options)
      expect(await stored()).toEqual([])
    })

    it('takes a value the server had to change for a refusal, in a session that only warns', async () => {
      await importer.execute("SET SESSION sql_mode = ''", options)
      try {
        await begin()
        const outcome = await importer.importRows({
          table: target,
          columns: ['id', 'name'],
          rows: [['20', 'fits'], ['21', 'x'.repeat(30)]],
        })
        expect(outcome).toMatchObject({ ok: false, row: 1, code: 'WARNING', message: expect.stringMatching(/name/) })
        expect(rows(await importer.execute(`SELECT COUNT(*) FROM ${TABLE}`, options)).rows).toEqual([[0]])
        await importer.execute('ROLLBACK', options)
      } finally {
        await importer.execute('SET SESSION sql_mode = DEFAULT', options)
      }
    })

    it('refuses to start outside a transaction, or for a column the table does not have', async () => {
      await expect(importer.importRows({ table: target, columns: ['id', 'name'], rows: [['30', 'x']] })).rejects.toMatchObject({
        code: 'NO_TRANSACTION',
      })
      await begin()
      await expect(importer.importRows({ table: target, columns: ['id', 'nope'], rows: [['30', 'x']] })).rejects.toMatchObject({
        code: 'NO_SUCH_COLUMN',
      })
      await importer.execute('ROLLBACK', options)
      expect(await stored()).toEqual([])
    })

    it('takes back the rows of a call that is stopped', async () => {
      await session.execute('CREATE TABLE slow_import (n INT PRIMARY KEY, v INT)', options)
      // A fifth of a second for each row, unless it is stopped.
      await session.execute(
        'CREATE TRIGGER slow_import_each BEFORE INSERT ON slow_import FOR EACH ROW SET NEW.v = SLEEP(0.2)',
        options,
      )
      await begin()
      const pending = importer.importRows({
        table: { database: DB, table: 'slow_import' },
        columns: ['n'],
        rows: Array.from({ length: 40 }, (_, n) => [String(n)]),
      })
      await new Promise((resolve) => setTimeout(resolve, 500))
      const started = Date.now()
      await importer.cancel()
      expect(await pending).toEqual({ ok: false, message: 'The import was stopped.', code: 'ER_QUERY_INTERRUPTED' })
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(rows(await importer.execute('SELECT COUNT(*) FROM slow_import', options)).rows).toEqual([[0]])
      await importer.execute('ROLLBACK', options)
    })

    it('says when the table cannot take rows back', async () => {
      await session.execute('CREATE TABLE kept_rows (n INT) ENGINE = MyISAM', options)
      expect(await importer.importWarnings({ database: DB, table: 'kept_rows' })).toEqual([
        '`kept_rows` is a MyISAM table, and MyISAM cannot take rows back. If the import fails or is stopped part of the way, the rows added until then stay in the table.',
      ])
      expect(await importer.importWarnings(target)).toEqual([])
      expect(await importer.importWarnings({ database: DB, table: 'not_there' })).toEqual([])
      // A table still to be made gets the engine the server makes tables with.
      await importer.execute('SET SESSION default_storage_engine = MyISAM', options)
      expect(await importer.importWarnings({ database: DB, table: 'not_there' })).toEqual([
        '`not_there` will be a MyISAM table, and MyISAM cannot take rows back. If the import fails or is stopped part of the way, the rows added until then stay in the table.',
      ])
      await importer.execute('SET SESSION default_storage_engine = InnoDB', options)
    })

    it('does not add rows twice to a table that cannot take them back', async () => {
      await session.execute('CREATE TABLE kept_keys (n INT PRIMARY KEY) ENGINE = MyISAM', options)
      await begin()
      const outcome = await importer.importRows({
        table: { database: DB, table: 'kept_keys' },
        columns: ['n'],
        rows: [['1'], ['2'], ['1'], ['3']],
      })
      expect(outcome).toMatchObject({ ok: false, code: 'ER_DUP_ENTRY', notUndone: expect.stringMatching(/stays in it/) })
      expect(outcome).not.toHaveProperty('row')
      await importer.execute('ROLLBACK', options)
      expect(rows(await session.execute('SELECT n FROM kept_keys ORDER BY n', options)).rows).toEqual([[1], [2]])
    })

    it('says which rows stay in a table that cannot take them back, when they went in and when it was stopped', async () => {
      await session.execute('CREATE TABLE slow_kept (n INT PRIMARY KEY, v INT) ENGINE = MyISAM', options)
      await session.execute('CREATE TRIGGER slow_kept_each BEFORE INSERT ON slow_kept FOR EACH ROW SET NEW.v = SLEEP(0.2)', options)
      const table = { database: DB, table: 'slow_kept' }
      await begin()
      // Rows that went in stay, whatever comes after.
      expect(await importer.importRows({ table, columns: ['n'], rows: [['100']] })).toEqual({ ok: true, inserted: 1, kept: true })
      const pending = importer.importRows({ table, columns: ['n'], rows: Array.from({ length: 40 }, (_, n) => [String(n)]) })
      await new Promise((resolve) => setTimeout(resolve, 500))
      await importer.cancel()
      expect(await pending).toEqual({
        ok: false,
        message: 'The import was stopped.',
        code: 'ER_QUERY_INTERRUPTED',
        notUndone: 'The table cannot take rows back, so whatever this import added before it was stopped stays in it.',
      })
      await importer.execute('ROLLBACK', options)
      const [[count]] = rows(await session.execute('SELECT COUNT(*) FROM slow_kept', options)).rows
      expect(count).toBeGreaterThan(1)
    })
  })
})
