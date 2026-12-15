/**
 * Reads the plans MySQL gives into the plan every driver shares, so that the app
 * does not depend on how MySQL writes one.
 *
 * MySQL writes a plan three ways, and which a server can give depends on its version:
 *
 * - JSON version 2 (`explain_json_format_version = 2`, from 8.3): the tree of steps the server
 *   runs, the same tree that `EXPLAIN ANALYZE` measures. Used wherever the server has it.
 * - Tree text (`FORMAT=TREE` from 8.0.16, `EXPLAIN ANALYZE` from 8.0.18): the same tree,
 *   written as indented text. Used to measure a statement on a server without version 2.
 * - JSON version 1, the classic one, which every version since 5.6 has: one entry per table, in
 *   the order they are joined. Used to plan a statement on a server without version 2, and for a
 *   single-table UPDATE or DELETE, which MySQL does not run as a tree and so cannot describe as one.
 */
import type { PlanFlag, PlanMeasure, PlanStep, QueryPlan } from '@shared/driver'

type Json = Record<string, unknown>

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function json(value: unknown): Json | undefined {
  return isJson(value) ? value : undefined
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** A number MySQL wrote as a number, or as text as version 1 does: `"252.00"`. */
function num(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

/** A value as text to show, or nothing when there is nothing to show. */
function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (Array.isArray(value)) {
    const parts = value.map(text).filter((part): part is string => part !== undefined)
    return parts.length > 0 ? parts.join(', ') : undefined
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'object') return JSON.stringify(value)
  const said = String(value)
  return said === '' ? undefined : said
}

/** What MySQL says in place of a tree for a statement it does not run as one: a single-table UPDATE or DELETE. */
const NOT_A_TREE = '<not executable by iterator executor>'

/** True when a plan in JSON version 2 is only the remark that the statement has no tree. */
export function jsonHasNoTree(raw: string): boolean {
  try {
    return json(JSON.parse(raw))?.operation === NOT_A_TREE
  } catch {
    return false
  }
}

/** The same for a plan in tree text. */
export function textHasNoTree(raw: string): boolean {
  return raw.trim().replace(/^->\s*/, '') === NOT_A_TREE
}

/** Space and comments before the first word of a statement. */
const LEADING_SPACE_AND_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/
const EXPLAINABLE = /^(?:\(|(?:select|table|with|insert|replace|update|delete)\b)/i

/** True for a statement MySQL can explain: one that reads rows or changes them. */
export function explainable(sql: string): boolean {
  const start = LEADING_SPACE_AND_COMMENTS.exec(sql)?.[0].length ?? 0
  return EXPLAINABLE.test(sql.slice(start))
}

/**
 * The statement that measures another as tree text on a server that has no JSON version 2,
 * or null when the server cannot measure one at all. MySQL measures from 8.0.18. From 8.0.32 a
 * session can make JSON its default format, which EXPLAIN ANALYZE then refuses, so the format is
 * named there; servers before that may not take the name.
 */
export function analyzeAsText(serverVersion: string): string | null {
  if (/mariadb/i.test(serverVersion)) return null
  const numbers = /(\d+)\.(\d+)\.(\d+)/.exec(serverVersion)
  if (!numbers) return null
  const [major, minor, patch] = numbers.slice(1).map(Number)
  const from = (a: number, b: number, c: number) => major > a || (major === a && (minor > b || (minor === b && patch >= c)))
  if (!from(8, 0, 18)) return null
  return from(8, 0, 32) ? 'EXPLAIN ANALYZE FORMAT=TREE' : 'EXPLAIN ANALYZE'
}

function quoted(name: string): string {
  return `\`${name}\``
}

function fullScan(table: string): PlanFlag {
  return {
    kind: 'full-scan',
    label: 'Full table scan',
    detail:
      `Reads every row of ${quoted(table)}. With an index on the columns it is filtered or joined on, ` +
      'MySQL could read only the rows it needs.',
  }
}

function indexScan(index: string | undefined, table: string): PlanFlag {
  // InnoDB keeps a table's rows in its primary key, so reading all of that is reading the table.
  if (index === 'PRIMARY') return fullScan(table)
  return {
    kind: 'index-scan',
    label: 'Full index scan',
    detail: `Reads all of ${index ? `the index ${quoted(index)}` : 'an index'} on ${quoted(table)}, rather than looking up only the entries it needs.`,
  }
}

const JOIN_WITHOUT_INDEX: PlanFlag = {
  kind: 'join-without-index',
  label: 'Join without an index',
  detail:
    'No index fits the join, so MySQL reads the rows of one side into memory and compares every row of the ' +
    'other side with them. An index on the columns of the join lets it look up the matching rows instead.',
}

const FILESORT: PlanFlag = {
  kind: 'sort',
  label: 'Filesort',
  detail:
    'Sorts the rows after reading them, because no index gives them in this order. A sort larger than the ' +
    'sort buffer is done on disk.',
}

const TEMPORARY: PlanFlag = {
  kind: 'temporary',
  label: 'Temporary table',
  detail:
    'Gathers the rows in a temporary table before going on, as grouping or removing duplicates without a ' +
    'suitable index needs. A large one is written to disk.',
}

/** A scan of a whole table, and its name: a temporary one is named in angle brackets, as in `<union temporary>`. */
const TABLE_SCAN = /^Table scan on (<[^>]*>|\S+)/

/** What may make a step of a tree slow, read from the words MySQL describes it with. */
function treeFlags(operation: string, inputs: number, table?: string): PlanFlag[] {
  const flags: PlanFlag[] = []
  const scan = TABLE_SCAN.exec(operation)
  // A scan of a temporary table, or of rows a step under it gathered, reads what the statement made itself.
  if (scan && inputs === 0 && !scan[1].startsWith('<')) flags.push(fullScan(table ?? scan[1]))
  const whole = /^(?:Covering index|Index) scan on (\S+) using (\S+)/.exec(operation)
  if (whole) flags.push(indexScan(whole[2], table ?? whole[1]))
  if (/^(?:(?:inner|left|right|full|outer) )?hash (?:join|semijoin|antijoin)\b/i.test(operation)) {
    flags.push(JOIN_WITHOUT_INDEX)
  }
  if (/^Sort(?: row IDs)?:/.test(operation)) flags.push(FILESORT)
  if (/^(?:Aggregate using temporary table|Temporary table)\b/.test(operation)) flags.push(TEMPORARY)
  return flags
}

/** The table and index a step of a tree reads, as its words name them. */
function namesIn(operation: string): Pick<PlanStep, 'table' | 'index'> {
  const lookup = / on (\S+?),? using (\S+?),?(?:\s|$)/.exec(operation)
  if (lookup) return { table: lookup[1], index: lookup[2] }
  const scan = TABLE_SCAN.exec(operation)
  return scan ? { table: scan[1] } : {}
}

function step(parts: Partial<PlanStep> & Pick<PlanStep, 'operation'>): PlanStep {
  return { flags: [], details: [], inputs: [], ...parts }
}

/** Names for what JSON version 2 says about a step, where its own name does not read well. */
const LABELS: Record<string, string> = {
  access_type: 'Access',
  index_access_type: 'Index access',
  lookup_condition: 'Looked up by',
  pushed_index_condition: 'Condition checked in the index',
  hash_condition: 'Matched on',
  join_type: 'Join',
  join_algorithm: 'Join algorithm',
  used_columns: 'Columns read',
  covering: 'Covering index',
  estimated_first_row_cost: 'Cost to the first row',
  sort_fields: 'Sorted by',
  group_by: 'Grouped',
  zero_rows_cause: 'Why no rows',
  query_type: 'Statement',
  query: 'The statement as MySQL rewrote it',
  limit_offset: 'Offset',
  per_chunk_limit: 'Limit per chunk',
  subquery_location: 'Subquery in',
  cte: 'Common table expression',
  // Classic JSON
  possible_keys: 'Indexes it could use',
  used_key_parts: 'Index columns used',
  ref: 'Compared with',
  rows_produced_per_join: 'Rows after joining',
  filtered: 'Rows the condition keeps (%)',
  using_index: 'Covering index',
  index_condition: 'Condition checked in the index',
  using_join_buffer: 'Join buffer',
  read_cost: 'Cost to read',
  eval_cost: 'Cost to check the rows',
  prefix_cost: 'Cost so far',
  data_read_per_join: 'Data read',
  query_cost: 'Cost',
  sort_cost: 'Cost to sort',
}

function label(key: string): string {
  const named = LABELS[key]
  if (named) return named
  const words = key.replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** What JSON version 2 says about a step that the step itself does not already show. */
const V2_SHOWN = new Set([
  'operation',
  'heading',
  'alias',
  'table_name',
  'schema_name',
  'index_name',
  'condition',
  'estimated_rows',
  'estimated_total_cost',
  'actual_rows',
  'actual_loops',
  'actual_first_row_ms',
  'actual_last_row_ms',
])

function v2Step(node: Json, measured: boolean): PlanStep {
  const inputs: PlanStep[] = []
  // Its own inputs first, then those of a subquery that runs inside it.
  const childKeys = Object.keys(node).filter((key) => key === 'inputs' || key.startsWith('inputs_'))
  childKeys.sort((a, b) => Number(b === 'inputs') - Number(a === 'inputs'))
  for (const key of childKeys) {
    for (const child of list(node[key])) if (isJson(child)) inputs.push(v2Step(child, measured))
  }

  const operation = text(node.operation)?.trim() ?? '?'
  const stored = text(node.table_name)
  const schema = text(node.schema_name)
  const table = text(node.alias) ?? stored
  const details: PlanStep['details'] = []
  if (stored) details.push({ label: 'Table', value: schema ? `${schema}.${stored}` : stored })
  for (const [key, value] of Object.entries(node)) {
    if (V2_SHOWN.has(key) || childKeys.includes(key)) continue
    const said = text(value)
    if (said !== undefined) details.push({ label: label(key), value: said })
  }

  let measure: PlanMeasure | undefined
  if (measured) {
    const loops = num(node.actual_loops)
    measure =
      loops === undefined
        ? // Measured, and absent from the measures: the step never ran.
          { loops: 0, rows: 0, firstRowMs: 0, lastRowMs: 0 }
        : {
            loops,
            rows: num(node.actual_rows) ?? 0,
            firstRowMs: num(node.actual_first_row_ms) ?? 0,
            lastRowMs: num(node.actual_last_row_ms) ?? 0,
          }
  }

  return step({
    operation,
    heading: text(node.heading),
    table,
    index: text(node.index_name),
    condition: text(node.condition),
    rows: num(node.estimated_rows),
    cost: num(node.estimated_total_cost),
    measured: measure,
    // Read with the table's own name, so that it says which table even under an alias.
    flags: treeFlags(operation, inputs.length, stored ?? table),
    details,
    inputs,
  })
}

/** True when any step of a plan in JSON version 2 was measured. */
function v2Measured(node: unknown): boolean {
  if (!isJson(node)) return false
  if (node.actual_loops !== undefined) return true
  return Object.entries(node).some(
    ([key, value]) => (key === 'inputs' || key.startsWith('inputs_')) && list(value).some(v2Measured),
  )
}

/** How classic JSON names the ways of reading a table, in the words the tree uses for them. */
function describeAccess(access: string, table: string, key: string | undefined, covering: boolean): string {
  const using = key ? ` using ${key}` : ''
  switch (access) {
    case 'ALL':
      return `Table scan on ${table}`
    case 'index':
      return `${covering ? 'Covering index' : 'Index'} scan on ${table}${using}`
    case 'range':
      return `Index range scan on ${table}${using}`
    case 'ref':
    case 'unique_subquery':
    case 'index_subquery':
      return `${covering ? 'Covering index' : 'Index'} lookup on ${table}${using}`
    case 'ref_or_null':
      return `Index lookup on ${table}${using}, including NULL`
    case 'eq_ref':
      return `Single-row ${covering ? 'covering ' : ''}index lookup on ${table}${using}`
    case 'const':
    case 'system':
      return `Constant row from ${table}`
    case 'fulltext':
      return `Full-text search on ${table}${using}`
    case 'index_merge':
      return `Index merge on ${table}${using}`
    default:
      return access ? `${access} on ${table}` : table
  }
}

/** What classic JSON says about a table or an operation that its step does not already show. */
const V1_SHOWN = new Set([
  'table_name',
  'key',
  'attached_condition',
  'rows_examined_per_scan',
  'rows',
  'cost_info',
  'materialized_from_subquery',
  'insert',
  'update',
  'delete',
  'query_block',
  'select_id',
  'using_filesort',
  'using_temporary_table',
])

/** The ways classic JSON attaches a subquery, and where in the statement each one is. */
const V1_SUBQUERIES: [key: string, where: string][] = [
  ['attached_subqueries', 'condition'],
  ['select_list_subqueries', 'projection'],
  ['having_subqueries', 'HAVING'],
  ['order_by_subqueries', 'ORDER BY'],
  ['group_by_subqueries', 'GROUP BY'],
  ['update_value_subqueries', 'SET'],
  ['optimized_away_subqueries', 'a part MySQL left out'],
]

/** The operations that hold the rest of a query block, and the step each one is. */
const V1_OPERATIONS = ['ordering_operation', 'grouping_operation', 'duplicates_removal', 'windowing', 'buffer_result']

function v1Details(node: Json, skip: string[] = []): PlanStep['details'] {
  const details: PlanStep['details'] = []
  for (const [key, value] of Object.entries(node)) {
    if (V1_SHOWN.has(key) || skip.includes(key) || V1_OPERATIONS.includes(key) || key === 'nested_loop' || key === 'table') {
      continue
    }
    if (V1_SUBQUERIES.some(([name]) => name === key)) continue
    const said = text(value)
    if (said !== undefined) details.push({ label: label(key), value: said })
  }
  const costs = json(node.cost_info)
  if (costs) {
    for (const [key, value] of Object.entries(costs)) {
      const said = text(value)
      if (said !== undefined) details.push({ label: label(key), value: said })
    }
  }
  return details
}

function v1Subqueries(node: Json): PlanStep[] {
  const found: PlanStep[] = []
  for (const [key, where] of V1_SUBQUERIES) {
    for (const entry of list(node[key])) {
      const block = json(json(entry)?.query_block)
      if (!block) continue
      const dependent = json(entry)?.dependent === true ? '; dependent' : ''
      found.push(v1Block(block, `Select #${text(block.select_id) ?? '?'} (subquery in ${where}${dependent})`))
    }
  }
  return found
}

function v1Table(table: Json): PlanStep {
  const name = text(table.table_name) ?? '?'
  const key = text(table.key)
  const access = text(table.access_type) ?? ''
  const materialized = json(table.materialized_from_subquery)
  const costs = json(table.cost_info)

  // A row being added is not read from anywhere: the table names where it goes.
  if (table.insert === true) {
    return step({ operation: `Insert into ${name}`, table: name, details: v1Details(table, ['access_type']) })
  }

  const flags: PlanFlag[] = []
  // A table made from a subquery holds what the statement made itself.
  if (access === 'ALL' && !materialized && !name.startsWith('<')) flags.push(fullScan(name))
  if (access === 'index') flags.push(indexScan(key, name))
  if (text(table.using_join_buffer)) flags.push(JOIN_WITHOUT_INDEX)

  const inputs: PlanStep[] = []
  const block = json(materialized?.query_block)
  if (block) inputs.push(step({ operation: 'Materialize', inputs: [v1Block(block)] }))
  inputs.push(...v1Subqueries(table))

  const reading = step({
    operation: describeAccess(access, name, key, table.using_index === true),
    table: name,
    index: key,
    condition: text(table.attached_condition),
    // MariaDB writes `rows` where MySQL writes `rows_examined_per_scan`.
    rows: num(table.rows_examined_per_scan) ?? num(table.rows),
    cost: num(costs?.prefix_cost),
    flags,
    details: v1Details(table),
    inputs,
  })
  const change = table.update === true ? 'Update' : table.delete === true ? 'Delete from' : null
  return change ? step({ operation: `${change} ${name}`, table: name, inputs: [reading] }) : reading
}

function v1Join(entries: unknown[]): PlanStep | null {
  const tables = entries.flatMap((entry) => {
    const table = json(json(entry)?.table)
    return table ? [v1Table(table)] : []
  })
  if (tables.length <= 1) return tables[0] ?? null
  const hashed = tables.some((table) => table.flags.some((flag) => flag.kind === 'join-without-index'))
  return step({ operation: hashed ? 'Hash join' : 'Nested loop join', inputs: tables })
}

function v1Union(union: Json): PlanStep {
  const parts = list(union.query_specifications).flatMap((entry) => {
    const block = json(json(entry)?.query_block)
    return block ? [v1Block(block, `Select #${text(block.select_id) ?? '?'}`)] : []
  })
  const deduplicates = union.using_temporary_table === true
  return step({
    operation: deduplicates ? 'Union with deduplication' : 'Union',
    table: text(union.table_name),
    details: v1Details(union, ['query_specifications', 'access_type']),
    inputs: parts,
  })
}

/** The step that gives the rows of a query block, or of an operation inside one. */
function v1Operation(node: Json): PlanStep | null {
  const union = json(node.union_result)
  if (union) return v1Union(union)

  for (const key of V1_OPERATIONS) {
    const inner = json(node[key])
    if (!inner) continue
    const content = v1Operation(inner)
    const windows = list(inner.windows).map(json)
    const sorts = inner.using_filesort === true || windows.some((window) => window?.using_filesort === true)
    const flags: PlanFlag[] = []
    if (inner.using_temporary_table === true) flags.push(TEMPORARY)
    if (sorts) flags.push(FILESORT)
    // An order that an index already gives costs nothing, and MySQL names it only to say so.
    if (key === 'ordering_operation' && flags.length === 0) return content
    const operation =
      key === 'ordering_operation'
        ? 'Sort'
        : key === 'grouping_operation'
          ? 'Group'
          : key === 'duplicates_removal'
            ? 'Remove duplicates'
            : key === 'windowing'
              ? 'Window functions'
              : 'Buffer the result'
    return step({
      operation,
      flags,
      details: v1Details(inner, ['windows']).concat(
        windows.flatMap((window) => {
          const name = text(window?.name) ?? 'Window'
          const functions = text(window?.functions)
          return functions ? [{ label: name, value: functions }] : []
        }),
      ),
      inputs: [...(content ? [content] : []), ...v1Subqueries(inner)],
    })
  }

  const loop = list(node.nested_loop)
  if (loop.length > 0) return v1Join(loop)
  const table = json(node.table)
  if (table) return v1Table(table)
  const said = text(node.message)
  return said ? step({ operation: said }) : null
}

function v1Block(block: Json, heading?: string): PlanStep {
  const main = v1Operation(block) ?? step({ operation: `Select #${text(block.select_id) ?? '?'}` })
  if (heading) main.heading = heading
  main.cost ??= num(json(block.cost_info)?.query_cost)
  main.inputs.push(...v1Subqueries(block))
  return main
}

/**
 * Reads a plan MySQL wrote as JSON, in either version. `measured` says whether
 * the statement was run to measure it; a step that was not measured then never ran.
 */
export function planFromJson(raw: string, measured: boolean): QueryPlan {
  const parsed: unknown = JSON.parse(raw)
  if (!isJson(parsed)) throw new Error('The plan is not a JSON object.')
  const block = json(parsed.query_block)
  if (block) return { steps: [v1Block(block)], measured: false, notes: [], raw, rawFormat: 'json' }
  // A statement that MySQL plans without running, such as an INSERT, comes back unmeasured.
  const wasMeasured = measured && v2Measured(parsed)
  return { steps: [v2Step(parsed, wasMeasured)], measured: wasMeasured, notes: [], raw, rawFormat: 'json' }
}

const NUMBER = String.raw`\d+(?:\.\d+)?(?:e[-+]?\d+)?`
const COST = new RegExp(String.raw`\s*\(cost=(${NUMBER})(?:\.\.(${NUMBER}))? rows=(${NUMBER})\)$`)
const ACTUAL = new RegExp(String.raw`\s*\(actual time=(${NUMBER})\.\.(${NUMBER}) rows=(${NUMBER}) loops=(\d+)\)$`)
const NEVER = /\s*\(never executed\)$/

/** A step of tree text that only titles the one under it, as `Hash` does, the way JSON version 2 has it as a heading. */
const HEADING = /^(?:Hash|Select #\d+ \(.*\))$/

/**
 * Reads a plan MySQL wrote as tree text: one step a line, each indented under
 * the step it feeds, with its estimates and, once measured, its measures at the end.
 */
export function planFromTree(raw: string): QueryPlan {
  const roots: PlanStep[] = []
  /** The steps the next line can come under, with how far each is indented. */
  const open: { indent: number; step: PlanStep }[] = []
  /** Steps that carry no figures at all, which may be headings. */
  const bare = new Set<PlanStep>()
  let measured = false
  let last: PlanStep | null = null

  for (const line of raw.split('\n')) {
    const found = /^(\s*)->\s?(.*)$/.exec(line)
    if (!found) {
      // A step's words can run over more than one line, as a string with a line break in it does.
      if (last && line.trim()) last.operation += `\n${line.trim()}`
      continue
    }
    const indent = found[1].length
    let words = found[2]
    let measure: PlanMeasure | undefined
    const actual = ACTUAL.exec(words)
    if (actual) {
      measure = { firstRowMs: Number(actual[1]), lastRowMs: Number(actual[2]), rows: Number(actual[3]), loops: Number(actual[4]) }
      words = words.slice(0, actual.index)
    } else if (NEVER.test(words)) {
      measure = { loops: 0, rows: 0, firstRowMs: 0, lastRowMs: 0 }
      words = words.replace(NEVER, '')
    }
    if (measure) measured = true
    const cost = COST.exec(words)
    if (cost) words = words.slice(0, cost.index)
    const operation = words.trim()

    const made = step({
      operation,
      ...namesIn(operation),
      condition: /^Filter: (.*)$/s.exec(operation)?.[1],
      rows: cost ? Number(cost[3]) : undefined,
      cost: cost ? Number(cost[2] ?? cost[1]) : undefined,
      measured: measure,
    })
    if (!cost && !measure) bare.add(made)

    while (open.length > 0 && open[open.length - 1].indent >= indent) open.pop()
    const parent = open[open.length - 1]?.step
    if (parent) parent.inputs.push(made)
    else roots.push(made)
    open.push({ indent, step: made })
    last = made
  }

  const finish = (steps: PlanStep[]): PlanStep[] =>
    steps.map((each) => {
      const inputs = finish(each.inputs)
      if (bare.has(each) && inputs.length === 1 && HEADING.test(each.operation)) {
        return { ...inputs[0], heading: each.operation }
      }
      return { ...each, inputs, flags: treeFlags(each.operation, inputs.length, each.table) }
    })

  // A step that never ran says so. One that says nothing was not measured, and is left without measures.
  return { steps: finish(roots), measured, notes: [], raw, rawFormat: 'text' }
}
