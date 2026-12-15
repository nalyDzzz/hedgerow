/**
 * How plans are read. Every plan here is what a real server answered: see
 * `testdata/explain/statements.sql` for the statements and how they were captured.
 * `mysql.test.ts` asks a running server for plans as well.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PlanStep, QueryPlan } from '@shared/driver'
import { analyzeAsText, explainable, jsonHasNoTree, planFromJson, planFromTree, textHasNoTree } from './explain'

const fixtures = join(import.meta.dirname, 'testdata', 'explain')

function raw(file: string): string {
  return readFileSync(join(fixtures, file), 'utf8')
}

/** JSON version 2, from MySQL 8.4. */
const v2 = (name: string, analyze = false) => planFromJson(raw(`mysql-8.4/${name}${analyze ? '.analyze' : ''}.json`), analyze)
/** Classic JSON, from MySQL 8.0, which 8.4 gives too unless asked for version 2. */
const v1 = (name: string) => planFromJson(raw(`mysql-8.0/${name}.json`), false)
/** Tree text, from MySQL 8.0. */
const tree = (file: string) => planFromTree(raw(`mysql-8.0/${file}`))

/** Every step of a plan, depth first, in the order they are shown. */
function all(steps: PlanStep[]): PlanStep[] {
  return steps.flatMap((step) => [step, ...all(step.inputs)])
}

function find(plan: QueryPlan, operation: string | RegExp): PlanStep {
  const found = all(plan.steps).find((step) =>
    typeof operation === 'string' ? step.operation === operation : operation.test(step.operation),
  )
  if (!found) throw new Error(`No step ${operation}`)
  return found
}

/** A plan as an outline of what it shows: each step's heading, words and flags, indented under the one it feeds. */
function outline(steps: PlanStep[], depth = 0): string[] {
  return steps.flatMap((step) => [
    `${'  '.repeat(depth)}${step.heading ? `[${step.heading}] ` : ''}${step.operation}` +
      (step.flags.length > 0 ? ` {${step.flags.map((flag) => flag.kind).join(', ')}}` : ''),
    ...outline(step.inputs, depth + 1),
  ])
}

describe('a join without a usable index, and with one', () => {
  it('shows both tables read in full and joined without an index', () => {
    expect(outline(v2('join-hash').steps)).toEqual([
      'Filter: ((b.id <> a.id) and (b.full_name = a.full_name))',
      '  Inner hash join (<hash>(b.full_name)=<hash>(a.full_name)) {join-without-index}',
      '    Table scan on b {full-scan}',
      '    [Hash] Table scan on a {full-scan}',
    ])
    const scan = find(v2('join-hash'), 'Table scan on a')
    expect(scan).toMatchObject({ table: 'a', rows: 400, cost: 41.5 })
    // Under its alias, the flag still says which table.
    expect(scan.flags[0].detail).toContain('`customers`')
  })

  it('looks the second table up by the index once there is one', () => {
    expect(outline(v2('join-index').steps)).toEqual([
      'Nested loop inner join',
      '  Table scan on a {full-scan}',
      '  Index lookup on b using customers_full_name (full_name=a.full_name), with index condition: (b.id <> a.id)',
    ])
    const lookup = find(v2('join-index'), /^Index lookup on b/)
    expect(lookup).toMatchObject({ table: 'b', index: 'customers_full_name' })
    expect(lookup.rows).toBeCloseTo(7.14, 2)
    expect(lookup.details).toContainEqual({ label: 'Looked up by', value: 'full_name=a.full_name' })
    expect(lookup.details).toContainEqual({ label: 'Table', value: 'shop.customers' })
    expect(v2('join-index').steps[0].cost).toBeLessThan(v2('join-hash').steps[0].cost! / 10)
  })

  it('says the same in classic JSON, table by table', () => {
    expect(outline(v1('join-hash').steps)).toEqual([
      'Hash join',
      '  Table scan on a {full-scan}',
      '  Table scan on b {full-scan, join-without-index}',
    ])
    expect(outline(v1('join-index').steps)).toEqual([
      'Nested loop join',
      '  Table scan on a {full-scan}',
      '  Index lookup on b using customers_full_name',
    ])
    expect(v1('join-index').steps[0].cost).toBe(1041.5)
    const lookup = find(v1('join-index'), /^Index lookup on b/)
    expect(lookup).toMatchObject({ rows: 7, condition: undefined })
    expect(lookup.details).toContainEqual({ label: 'Compared with', value: 'shop.a.full_name' })
    expect(lookup.details).toContainEqual({ label: 'Condition checked in the index', value: '(`shop`.`b`.`id` <> `shop`.`a`.`id`)' })
  })
})

describe('JSON version 2', () => {
  it('gives each step its measures when the statement was run', () => {
    const plan = v2('join-index', true)
    expect(plan.measured).toBe(true)
    expect(plan.steps[0].measured).toMatchObject({ loops: 1, rows: 2464 })
    const lookup = find(plan, /^Index lookup on b/)
    expect(lookup.measured).toMatchObject({ loops: 400, rows: 6.16 })
    expect(lookup.measured!.lastRowMs).toBeGreaterThan(0)
    expect(lookup.measured!.firstRowMs).toBeLessThanOrEqual(lookup.measured!.lastRowMs)
  })

  it('marks a step that never ran', () => {
    const plan = v2('cte', true)
    expect(find(plan, /^Single-row index lookup on c/).measured).toEqual({ loops: 0, rows: 0, firstRowMs: 0, lastRowMs: 0 })
    expect(find(plan, 'Materialize CTE big').measured?.loops).toBe(1)
  })

  it('leaves a plan unmeasured that MySQL made without running the statement', () => {
    const plan = v2('insert', true)
    expect(plan.measured).toBe(false)
    expect(all(plan.steps).every((step) => step.measured === undefined)).toBe(true)
    expect(outline(plan.steps)).toEqual(['Insert into products', '  Rows fetched before execution'])
  })

  it('puts a subquery under the step that runs it, with its heading', () => {
    expect(outline(v2('select-subquery', true).steps)).toEqual([
      'Covering index scan on c using customers_email {index-scan}',
      '  [Select #2 (subquery in projection; dependent)] Aggregate: count(0)',
      '    Covering index lookup on o using orders_customer (customer_id=c.id)',
    ])
  })

  it('flags a sort, a temporary table and a scan of a whole index', () => {
    expect(outline(v2('sort-limit').steps)).toEqual([
      'Limit: 10 row(s)',
      '  Sort: orders.total DESC, limit input to 10 row(s) per chunk {sort}',
      '    Table scan on orders {full-scan}',
    ])
    expect(outline(v2('group').steps)).toEqual([
      'Table scan on <temporary>',
      '  Aggregate using temporary table {temporary}',
      '    Table scan on orders {full-scan}',
    ])
    expect(outline(v2('covering').steps)).toEqual(['Covering index scan on orders using orders_customer {index-scan}'])
  })

  it('does not flag reading rows the statement gathered itself', () => {
    const union = v2('union')
    expect(union.steps[0]).toMatchObject({ operation: 'Table scan on <union temporary>', flags: [] })
    expect(find(v2('view', true), 'Table scan on customer_totals').flags).toEqual([])
    expect(find(v2('cte', true), 'Table scan on big').flags).toEqual([])
  })

  it('keeps what else MySQL says about a step, once', () => {
    const scan = find(v2('scan-filter', true), 'Table scan on orders')
    const labels = scan.details.map((detail) => detail.label)
    expect(labels).toContain('Columns read')
    expect(labels).not.toContain('Estimated rows')
    expect(labels).not.toContain('Actual loops')
    expect(new Set(labels).size).toBe(labels.length)
    expect(find(v2('scan-filter', true), /^Filter/).condition).toBe("(orders.`status` = 'paid')")
  })

  it('knows the answer for a statement that has no tree', () => {
    expect(jsonHasNoTree(raw('mysql-8.4/update.json'))).toBe(true)
    expect(jsonHasNoTree(raw('mysql-8.4/join-hash.json'))).toBe(false)
    expect(jsonHasNoTree('not json')).toBe(false)
  })
})

describe('classic JSON', () => {
  it('describes a single-table UPDATE, which no tree describes', () => {
    expect(outline(v1('update').steps)).toEqual(['Update orders', '  Index scan on orders using PRIMARY {full-scan}'])
    expect(find(v1('update'), /^Index scan/).condition).toBe("(`shop`.`orders`.`status` = 'refunded')")
  })

  it('reads the parts of a union, a view and a semijoin', () => {
    expect(outline(v1('union').steps)).toEqual([
      'Union with deduplication',
      '  [Select #1] Table scan on customers {full-scan}',
      '  [Select #2] Table scan on orders {full-scan}',
    ])
    expect(outline(v1('view').steps)).toEqual([
      'Table scan on customer_totals',
      '  Materialize',
      '    Group {temporary}',
      '      Nested loop join',
      '        Covering index scan on c using customers_email {index-scan}',
      '        Index lookup on o using orders_customer',
    ])
    expect(outline(v1('semijoin').steps)).toEqual([
      'Nested loop join',
      '  Table scan on customers {full-scan}',
      '  Single-row index lookup on <subquery2> using <auto_distinct_key>',
      '    Materialize',
      '      Table scan on orders {full-scan}',
    ])
  })

  it('flags a sort, including one for a window', () => {
    expect(outline(v1('sort-limit').steps)).toEqual(['Sort {sort}', '  Table scan on orders {full-scan}'])
    expect(outline(v1('window').steps)).toEqual(['Window functions {sort}', '  Table scan on orders {full-scan}'])
    expect(v1('window').steps[0].details).toContainEqual({ label: '<unnamed window>', value: 'rank' })
  })

  it('puts a subquery under the table it belongs to', () => {
    expect(outline(v1('select-subquery').steps)).toEqual([
      'Covering index scan on c using customers_email {index-scan}',
      '  [Select #2 (subquery in projection; dependent)] Covering index lookup on o using orders_customer',
    ])
  })

  it('says what MySQL said when there is nothing to read', () => {
    expect(outline(v1('no-table').steps)).toEqual(['No tables used'])
    expect(outline(v1('impossible').steps)).toEqual(['Impossible WHERE'])
    // The table a row goes into is not read.
    expect(outline(v1('insert').steps)).toEqual(['Insert into products'])
  })
})

describe('tree text', () => {
  it('reads the same tree as JSON version 2 does', () => {
    for (const name of ['join-hash', 'join-index', 'cte', 'view']) {
      expect(outline(tree(`${name}.analyze.txt`).steps)).toEqual(outline(v2(name, true).steps))
    }
    expect(outline(tree('join-hash.tree.txt').steps)).toEqual(outline(v2('join-hash').steps))
  })

  it('reads the estimates and the measures at the end of each line', () => {
    const plan = tree('join-index.analyze.txt')
    expect(plan.measured).toBe(true)
    expect(plan.rawFormat).toBe('text')
    expect(find(plan, /^Index lookup on b/)).toMatchObject({
      table: 'b',
      index: 'customers_full_name',
      rows: 7.14,
      cost: 1.79,
      measured: { firstRowMs: 0.00286, lastRowMs: 0.00483, rows: 6.16, loops: 400 },
    })
    // A cost written as a range, from the first row to the last, is the cost of the last.
    expect(find(tree('cte.analyze.txt'), 'Table scan on big').cost).toBe(544)
    // A time too small for decimals is written with an exponent.
    expect(find(tree('select-subquery.analyze.txt'), /^Covering index lookup on o/).measured?.firstRowMs).toBe(881e-6)
    expect(find(tree('cte.analyze.txt'), /^Single-row index lookup on c/).measured?.loops).toBe(0)
  })

  it('leaves a step without measures when MySQL gives none', () => {
    const windowed = tree('window.analyze.txt').steps[0]
    expect(windowed.cost).toBeUndefined()
    expect(windowed.measured?.loops).toBe(1)
    expect(tree('join-hash.tree.txt').measured).toBe(false)
  })

  it('keeps a subquery that runs on its own as a step of its own', () => {
    expect(outline(tree('select-subquery.analyze.txt').steps)).toEqual([
      'Covering index scan on c using customers_email {index-scan}',
      '[Select #2 (subquery in projection; dependent)] Aggregate: count(0)',
      '  Covering index lookup on o using orders_customer (customer_id=c.id)',
    ])
  })

  it('names a temporary table in full', () => {
    expect(tree('union.analyze.txt').steps[0]).toMatchObject({ table: '<union temporary>', flags: [] })
  })

  it('knows the answer for a statement that has no tree', () => {
    expect(textHasNoTree(raw('mysql-8.0/update.tree.txt'))).toBe(true)
    expect(textHasNoTree(raw('mysql-8.4/update.tree.txt'))).toBe(true)
    expect(textHasNoTree(raw('mysql-8.0/join-hash.tree.txt'))).toBe(false)
  })
})

describe('which statements can be explained', () => {
  it('takes statements that read or change rows', () => {
    for (const sql of [
      'SELECT 1',
      '  select * from t',
      '(SELECT 1) UNION (SELECT 2)',
      'WITH a AS (SELECT 1) SELECT * FROM a',
      'TABLE orders',
      'INSERT INTO t VALUES (1)',
      'REPLACE INTO t VALUES (1)',
      'UPDATE t SET a = 1',
      'DELETE FROM t',
      '-- why\n/* this */ # and\nSELECT 1',
    ]) {
      expect(explainable(sql), sql).toBe(true)
    }
  })

  it('refuses the rest', () => {
    for (const sql of ['SHOW TABLES', 'CREATE TABLE t (a int)', 'SET @a = 1', 'CALL p()', 'EXPLAIN SELECT 1', 'selected']) {
      expect(explainable(sql), sql).toBe(false)
    }
  })

  it('measures as text only on a server that can', () => {
    expect(analyzeAsText('8.0.17')).toBeNull()
    expect(analyzeAsText('8.0.18')).toBe('EXPLAIN ANALYZE')
    expect(analyzeAsText('8.0.31-log')).toBe('EXPLAIN ANALYZE')
    expect(analyzeAsText('8.0.45')).toBe('EXPLAIN ANALYZE FORMAT=TREE')
    expect(analyzeAsText('8.4.13')).toBe('EXPLAIN ANALYZE FORMAT=TREE')
    expect(analyzeAsText('5.7.44')).toBeNull()
    expect(analyzeAsText('5.5.5-10.11.6-MariaDB')).toBeNull()
    expect(analyzeAsText('')).toBeNull()
  })
})
