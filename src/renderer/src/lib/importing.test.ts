import { describe, expect, it } from 'vitest'
import type { ImportOutcome, ImportRows, StatementResult } from '@shared/driver'
import { IMPORT_BATCH, ImportRun, type ImportApi, type ImportJob } from './importing'

/** What a session was asked to do, in order, with stand-in answers. */
function fakeApi(answers: { importRows?: (request: ImportRows, call: number) => ImportOutcome; fails?: Record<string, string> } = {}) {
  const calls: string[] = []
  let imports = 0
  let usable = true
  const ok: StatementResult = { kind: 'ok', affectedRows: 0, durationMs: 1, database: 'shop', transaction: false }
  const api: ImportApi = {
    sessions: {
      open: async () => {
        calls.push('open')
        return { sessionId: `s${calls.length}`, serverVersion: '8.4', database: 'shop', backslashEscapes: true }
      },
      close: async (sessionId) => void calls.push(`close ${sessionId}`),
      usable: async () => usable,
      cancel: async () => void calls.push('cancel'),
      execute: async (_, sql) => {
        calls.push(sql)
        const failure = answers.fails?.[sql]
        if (failure === 'lost') {
          usable = false
          return { kind: 'error', message: 'Lost.', connectionLost: true, durationMs: 1, database: null, transaction: false }
        }
        if (failure) return { kind: 'error', message: failure, durationMs: 1, database: null, transaction: false }
        return ok
      },
      importRows: async (_, request) => {
        calls.push(`import ${request.rows.length}`)
        const outcome = answers.importRows?.(request, imports++) ?? { ok: true, inserted: request.rows.length }
        if (!outcome.ok && outcome.connectionLost) usable = false
        return outcome
      },
      planSchemaChange: async () => ({ statements: ['DROP TABLE `shop`.`people`'], warnings: [] }),
    },
  }
  return { api, calls }
}

function job(more: Partial<ImportJob> = {}): ImportJob {
  const rows = Array.from({ length: 3 }, (_, at) => [String(at), `name ${at}`])
  return {
    connectionId: 'c1',
    table: { database: 'shop', table: 'people' },
    create: null,
    columns: ['id', 'name'],
    rows,
    lines: rows.map((_, at) => at + 2),
    ...more,
  }
}

describe('an import', () => {
  it('adds the rows in batches, in one transaction, on a session of its own', async () => {
    const { api, calls } = fakeApi()
    const rows = Array.from({ length: IMPORT_BATCH + 5 }, (_, at) => [String(at), 'x'])
    const seen: number[] = []
    const result = await new ImportRun(api, job({ rows, lines: rows.map((_, at) => at + 2) }), (n) => seen.push(n)).run()
    expect(result).toEqual({ ok: true, inserted: IMPORT_BATCH + 5 })
    expect(seen).toEqual([IMPORT_BATCH, IMPORT_BATCH + 5])
    expect(calls).toEqual(['open', 'START TRANSACTION', `import ${IMPORT_BATCH}`, 'import 5', 'COMMIT', 'close s1'])
  })

  it('makes a new table first', async () => {
    const { api, calls } = fakeApi()
    const result = await new ImportRun(api, job({ create: ['CREATE TABLE `shop`.`people` (…)'] })).run()
    expect(result).toEqual({ ok: true, inserted: 3 })
    expect(calls.slice(0, 3)).toEqual(['open', 'CREATE TABLE `shop`.`people` (…)', 'START TRANSACTION'])
  })

  it('takes everything back when the table refuses a row, and says on which line of the file it is', async () => {
    const { api, calls } = fakeApi({
      importRows: (_, call) =>
        call === 0 ? { ok: true, inserted: 3 } : { ok: false, row: 1, message: "Duplicate entry '1'", code: 'ER_DUP_ENTRY' },
    })
    const rows = Array.from({ length: IMPORT_BATCH + 3 }, (_, at) => [String(at), 'x'])
    const result = await new ImportRun(api, job({ rows, lines: rows.map((_, at) => at * 2 + 2) })).run()
    expect(result).toEqual({ ok: false, stopped: false, message: "Duplicate entry '1'", line: (IMPORT_BATCH + 1) * 2 + 2 })
    expect(calls.slice(-2)).toEqual(['ROLLBACK', 'close s1'])
    expect(calls).not.toContain('COMMIT')
  })

  it('drops a table it made when the rows do not all go in', async () => {
    const { api, calls } = fakeApi({ importRows: () => ({ ok: false, message: 'Data too long', row: 0 }) })
    const result = await new ImportRun(api, job({ create: ['CREATE TABLE x'] })).run()
    expect(result).toMatchObject({ ok: false, message: 'Data too long', line: 2 })
    expect(result).not.toHaveProperty('notUndone')
    expect(calls.slice(-3)).toEqual(['ROLLBACK', 'DROP TABLE `shop`.`people`', 'close s1'])
  })

  it('does not drop a table it could not make', async () => {
    const { api, calls } = fakeApi({ fails: { 'CREATE TABLE x': 'Table exists' } })
    expect(await new ImportRun(api, job({ create: ['CREATE TABLE x'] })).run()).toEqual({
      ok: false,
      stopped: false,
      message: 'Table exists',
    })
    expect(calls).not.toContain('DROP TABLE `shop`.`people`')
  })

  it('stops, takes back the rows and drops the new table', async () => {
    let run: ImportRun | null = null
    const { api, calls } = fakeApi({
      importRows: (request, call) => {
        if (call === 0) void run!.stop()
        return { ok: true, inserted: request.rows.length }
      },
    })
    const rows = Array.from({ length: IMPORT_BATCH * 3 }, (_, at) => [String(at), 'x'])
    run = new ImportRun(api, job({ create: ['CREATE TABLE x'], rows, lines: rows.map((_, at) => at) }))
    expect(await run.run()).toEqual({ ok: false, stopped: true, message: '' })
    expect(calls).toEqual([
      'open',
      'CREATE TABLE x',
      'START TRANSACTION',
      `import ${IMPORT_BATCH}`,
      'cancel',
      'ROLLBACK',
      'DROP TABLE `shop`.`people`',
      'close s1',
    ])
  })

  it('takes a stop that reached the driver for a stop', async () => {
    const { api } = fakeApi({ importRows: () => ({ ok: false, message: 'The import was stopped.', code: 'ER_QUERY_INTERRUPTED' }) })
    expect(await new ImportRun(api, job()).run()).toEqual({ ok: false, stopped: true, message: '' })
  })

  it('drops a table it made on another session when the connection failed', async () => {
    const { api, calls } = fakeApi({ importRows: () => ({ ok: false, message: 'Lost.', connectionLost: true }) })
    const result = await new ImportRun(api, job({ create: ['CREATE TABLE x'] })).run()
    expect(result).toMatchObject({ ok: false, message: 'Lost.' })
    expect(calls).not.toContain('ROLLBACK')
    expect(calls.slice(-4)).toEqual(['open', 'DROP TABLE `shop`.`people`', 'close s5', 'close s1'])
  })

  it('says when a table it made could not be dropped again', async () => {
    const { api } = fakeApi({
      importRows: () => ({ ok: false, message: 'Refused', row: 0 }),
      fails: { 'DROP TABLE `shop`.`people`': 'Lock wait timeout' },
    })
    expect(await new ImportRun(api, job({ create: ['CREATE TABLE x'] })).run()).toMatchObject({
      ok: false,
      message: 'Refused',
      notUndone: 'The new table `people` was made, and could not be dropped again: Lock wait timeout',
    })
  })

  it('says when it is not known whether the rows were committed', async () => {
    const { api } = fakeApi({ fails: { COMMIT: 'lost' } })
    expect(await new ImportRun(api, job()).run()).toMatchObject({
      ok: false,
      notUndone: expect.stringMatching(/not known whether they were stored/),
    })
  })

  it('passes on what a table that keeps no transactions could not take back', async () => {
    const { api } = fakeApi({ importRows: () => ({ ok: false, message: 'Duplicate', notUndone: 'Some stay.' }) })
    expect(await new ImportRun(api, job()).run()).toEqual({ ok: false, stopped: false, message: 'Duplicate', notUndone: 'Some stay.' })
  })

  it('says the rows of earlier batches stay in such a table when it is stopped', async () => {
    let run: ImportRun | null = null
    const { api } = fakeApi({
      importRows: (request, call) => {
        if (call === 1) void run!.stop()
        return { ok: true, inserted: request.rows.length, kept: true }
      },
    })
    const rows = Array.from({ length: IMPORT_BATCH * 3 }, (_, at) => [String(at), 'x'])
    run = new ImportRun(api, job({ rows, lines: rows.map((_, at) => at) }))
    expect(await run.run()).toEqual({
      ok: false,
      stopped: true,
      message: '',
      notUndone: 'The table cannot take rows back, so the 2,000 rows added before the import was stopped stay in it.',
    })
  })

  it('says the rows of earlier batches stay in such a table, besides what the last batch left', async () => {
    const { api } = fakeApi({
      importRows: (request, call) =>
        call === 0
          ? { ok: true, inserted: request.rows.length, kept: true }
          : { ok: false, message: 'Duplicate', notUndone: 'Some of these stay.' },
    })
    const rows = Array.from({ length: IMPORT_BATCH + 3 }, (_, at) => [String(at), 'x'])
    expect(await new ImportRun(api, job({ rows, lines: rows.map((_, at) => at) })).run()).toEqual({
      ok: false,
      stopped: false,
      message: 'Duplicate',
      notUndone:
        'The table cannot take rows back, so the 1,000 rows added before the import failed stay in it, and some of the rows after them may too.',
    })
  })

  it('says nothing stays once the new table it made is dropped', async () => {
    const { api, calls } = fakeApi({
      importRows: (request, call) =>
        call === 0
          ? { ok: true, inserted: request.rows.length, kept: true }
          : { ok: false, message: 'Duplicate', notUndone: 'Some of these stay.' },
    })
    const rows = Array.from({ length: IMPORT_BATCH + 3 }, (_, at) => [String(at), 'x'])
    const result = await new ImportRun(api, job({ create: ['CREATE TABLE x'], rows, lines: rows.map((_, at) => at) })).run()
    expect(result).toEqual({ ok: false, stopped: false, message: 'Duplicate' })
    expect(calls).toContain('DROP TABLE `shop`.`people`')
  })
})
