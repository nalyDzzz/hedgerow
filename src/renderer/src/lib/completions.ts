import type { DatabaseInfo, ForeignKeyInfo, TableRef } from '@shared/driver'

/**
 * Completions worked out from the statement being typed, beside the names that
 * autocomplete already offers: whole joins and their conditions from the
 * foreign keys, and the columns a GROUP BY still has to name.
 */

/** One suggestion: the text it puts in place of what was typed, and how far up the list it goes. */
export interface StatementCompletion {
  /** A whole join, the condition of one, or what to group by. */
  kind: 'join' | 'condition' | 'grouping'
  /** What the list shows, and what is put in. */
  label: string
  /** A few words beside it. */
  detail: string
  /** From -99 to 99: higher is higher up the list. */
  boost: number
}

export interface StatementCompletions {
  /** Where the text that the suggestions replace starts: the word being typed, or the cursor. */
  from: number
  options: StatementCompletion[]
}

/** What the statement can be completed from: the databases that have been read, and the one a bare name is in. */
export interface CompletionSchema {
  database: string | null
  schemas: Record<string, Pick<DatabaseInfo, 'tables' | 'foreignKeys'>>
}

/**
 * MySQL's reserved words. One of them can only stand as a name in backticks,
 * and so it is never taken for an alias.
 */
const RESERVED = new Set(
  `ACCESSIBLE ADD ALL ALTER ANALYZE AND AS ASC ASENSITIVE BEFORE BETWEEN BIGINT BINARY BLOB BOTH BY CALL
  CASCADE CASE CHANGE CHAR CHARACTER CHECK COLLATE COLUMN CONDITION CONSTRAINT CONTINUE CONVERT CREATE CROSS
  CUBE CUME_DIST CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER CURSOR DATABASE DATABASES DAY_HOUR
  DAY_MICROSECOND DAY_MINUTE DAY_SECOND DEC DECIMAL DECLARE DEFAULT DELAYED DELETE DENSE_RANK DESC DESCRIBE
  DETERMINISTIC DISTINCT DISTINCTROW DIV DOUBLE DROP DUAL EACH ELSE ELSEIF EMPTY ENCLOSED ESCAPED EXCEPT
  EXISTS EXIT EXPLAIN FALSE FETCH FIRST_VALUE FLOAT FLOAT4 FLOAT8 FOR FORCE FOREIGN FROM FULLTEXT FUNCTION
  GENERATED GET GRANT GROUP GROUPING GROUPS HAVING HIGH_PRIORITY HOUR_MICROSECOND HOUR_MINUTE HOUR_SECOND IF
  IGNORE IN INDEX INFILE INNER INOUT INSENSITIVE INSERT INT INT1 INT2 INT3 INT4 INT8 INTEGER INTERSECT
  INTERVAL INTO IO_AFTER_GTIDS IO_BEFORE_GTIDS IS ITERATE JOIN JSON_TABLE KEY KEYS KILL LAG LAST_VALUE
  LATERAL LEAD LEADING LEAVE LEFT LIKE LIMIT LINEAR LINES LOAD LOCALTIME LOCALTIMESTAMP LOCK LONG LONGBLOB
  LONGTEXT LOOP LOW_PRIORITY MANUAL MASTER_BIND MASTER_SSL_VERIFY_SERVER_CERT MATCH MAXVALUE MEDIUMBLOB
  MEDIUMINT MEDIUMTEXT MIDDLEINT MINUTE_MICROSECOND MINUTE_SECOND MOD MODIFIES NATURAL NOT NO_WRITE_TO_BINLOG
  NTH_VALUE NTILE NULL NUMERIC OF ON OPTIMIZE OPTIMIZER_COSTS OPTION OPTIONALLY OR ORDER OUT OUTER OUTFILE
  OVER PARALLEL PARTITION PERCENT_RANK PRECISION PRIMARY PROCEDURE PURGE QUALIFY RANGE RANK READ READS
  READ_WRITE REAL RECURSIVE REFERENCES REGEXP RELEASE RENAME REPEAT REPLACE REQUIRE RESIGNAL RESTRICT RETURN
  REVOKE RIGHT RLIKE ROW ROWS ROW_NUMBER SCHEMA SCHEMAS SECOND_MICROSECOND SELECT SENSITIVE SEPARATOR SET
  SHOW SIGNAL SMALLINT SPATIAL SPECIFIC SQL SQLEXCEPTION SQLSTATE SQLWARNING SQL_BIG_RESULT
  SQL_CALC_FOUND_ROWS SQL_SMALL_RESULT SSL STARTING STORED STRAIGHT_JOIN SYSTEM TABLE TERMINATED THEN
  TINYBLOB TINYINT TINYTEXT TO TRAILING TRIGGER TRUE UNDO UNION UNIQUE UNLOCK UNSIGNED UPDATE USAGE USE
  USING UTC_DATE UTC_TIME UTC_TIMESTAMP VALUES VARBINARY VARCHAR VARCHARACTER VARYING VIRTUAL WHEN WHERE
  WHILE WINDOW WITH WRITE XOR YEAR_MONTH ZEROFILL`.split(/\s+/),
)

/** Functions that turn the rows of a group into one value. */
const AGGREGATES = new Set([
  'ANY_VALUE',
  'AVG',
  'BIT_AND',
  'BIT_OR',
  'BIT_XOR',
  'COUNT',
  'GROUP_CONCAT',
  'JSON_ARRAYAGG',
  'JSON_OBJECTAGG',
  'MAX',
  'MIN',
  'STD',
  'STDDEV',
  'STDDEV_POP',
  'STDDEV_SAMP',
  'SUM',
  'VAR_POP',
  'VAR_SAMP',
  'VARIANCE',
])

/** Words after which a table is named. */
const TABLE_BEFORE = new Set(['FROM', 'JOIN', 'STRAIGHT_JOIN', 'UPDATE'])
/** Words that start another query of the same statement. */
const SET_OPERATIONS = new Set(['UNION', 'INTERSECT', 'EXCEPT'])
/** Words that start what comes after a GROUP BY list. */
const AFTER_GROUPING = ['HAVING', 'ORDER', 'LIMIT', 'WINDOW', 'WITH', 'QUALIFY', 'FOR', 'LOCK', 'INTO', 'UNION', 'INTERSECT', 'EXCEPT']

interface Token {
  kind: 'word' | 'name' | 'string' | 'number' | 'symbol'
  /** As written. */
  text: string
  /** A bare word in capitals, or a quoted name without its quotes. */
  value: string
  from: number
  to: number
  /** How many brackets it is inside of. A bracket itself counts as outside the ones it opens or closes. */
  depth: number
}

/** The tokens of some SQL, without spaces and comments. A string or a quoted name left open runs to the end. */
function tokenize(sql: string, backslashEscapes: boolean): Token[] {
  const tokens: Token[] = []
  let depth = 0
  let at = 0
  while (at < sql.length) {
    const char = sql[at]
    const start = at
    if (/\s/.test(char)) {
      at += 1
      continue
    }
    if (char === '#' || (sql.startsWith('--', at) && (at + 2 === sql.length || /\s/.test(sql[at + 2])))) {
      const end = sql.indexOf('\n', at)
      at = end < 0 ? sql.length : end + 1
      continue
    }
    if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2)
      at = end < 0 ? sql.length : end + 2
      continue
    }
    if (char === '`' || char === "'" || char === '"') {
      let value = ''
      at += 1
      while (at < sql.length) {
        if (sql[at] === '\\' && char !== '`' && backslashEscapes) {
          value += sql.slice(at, at + 2)
          at += 2
        } else if (sql[at] === char) {
          // Written twice, the quote is part of what it quotes.
          if (sql[at + 1] !== char) break
          value += char
          at += 2
        } else {
          value += sql[at]
          at += 1
        }
      }
      at = Math.min(at + 1, sql.length)
      tokens.push({ kind: char === '`' ? 'name' : 'string', text: sql.slice(start, at), value, from: start, to: at, depth })
      continue
    }
    const word = /^[\p{L}\p{N}_$]+/u.exec(sql.slice(at, at + 256))
    if (word) {
      at += word[0].length
      const number = /^\d/.test(word[0]) && !/^\d+[\p{L}_$]/u.test(word[0])
      tokens.push({
        kind: number ? 'number' : 'word',
        text: word[0],
        value: number ? word[0] : word[0].toUpperCase(),
        from: start,
        to: at,
        depth,
      })
      continue
    }
    at += 1
    if (char === ')') depth = Math.max(0, depth - 1)
    tokens.push({ kind: 'symbol', text: char, value: char, from: start, to: at, depth })
    if (char === '(') depth += 1
  }
  return tokens
}

const isSymbol = (token: Token | undefined, text: string) => token?.kind === 'symbol' && token.text === text
const isWord = (token: Token | undefined, ...words: string[]) => token?.kind === 'word' && words.includes(token.value)
/** A word or a quoted name that can stand for a table, a column or an alias. */
const isName = (token: Token | undefined): token is Token =>
  token !== undefined && (token.kind === 'name' || (token.kind === 'word' && !RESERVED.has(token.value)))
/** The name a token stands for: a quoted one without its quotes, a bare one as written. */
const nameOf = (token: Token) => (token.kind === 'name' ? token.value : token.text)

/** A table as a statement names it after FROM or JOIN. */
interface TableUse {
  /** The database, when the statement names one. */
  database?: string
  /** Absent for a subquery in brackets, which has only its alias. */
  table?: string
  alias?: string
  /** The index of the first token after it. */
  end: number
}

/** Reads the tables named after each FROM and JOIN at one depth of brackets, from token `from` on. */
function tableUses(tokens: Token[], from: number, depth: number): TableUse[] {
  const uses: TableUse[] = []
  let at = from
  while (at < tokens.length) {
    const token = tokens[at]
    if (token.depth !== depth || !TABLE_BEFORE.has(token.kind === 'word' ? token.value : '')) {
      at += 1
      continue
    }
    const list = token.value === 'FROM'
    at += 1
    for (;;) {
      const use: TableUse = { end: at }
      const first = tokens[at]
      if (isSymbol(first, '(')) {
        // A subquery, or tables in brackets: whatever it holds is not this level's.
        at += 1
        while (at < tokens.length && !(tokens[at].depth === depth && isSymbol(tokens[at], ')'))) at += 1
        at += 1
      } else if (isName(first)) {
        if (isSymbol(tokens[at + 1], '.') && isName(tokens[at + 2])) {
          use.database = nameOf(first)
          use.table = nameOf(tokens[at + 2])
          at += 3
        } else {
          use.table = nameOf(first)
          at += 1
        }
      } else {
        break
      }
      if (isWord(tokens[at], 'AS') && isName(tokens[at + 1])) {
        use.alias = nameOf(tokens[at + 1])
        at += 2
      } else if (isName(tokens[at])) {
        use.alias = nameOf(tokens[at])
        at += 1
      }
      use.end = at
      if (use.table !== undefined || use.alias !== undefined) uses.push(use)
      // After FROM, a comma names another table.
      if (!list || !isSymbol(tokens[at], ',')) break
      at += 1
    }
  }
  return uses
}

/**
 * Writes a name so that MySQL reads it as that name: bare when it can stand
 * bare, in backticks otherwise.
 */
export function sqlName(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) && !RESERVED.has(name.toUpperCase())
    ? name
    : `\`${name.replaceAll('`', '``')}\``
}

/**
 * A short name for a table that the statement does not use yet: the first
 * letter of each word of its name, as `oi` for `order_items`.
 */
export function aliasFor(table: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((name) => name.toLowerCase()))
  const words = table
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
  let base = words.map((word) => word[0].toLowerCase()).join('')
  if (!/^[a-z]/.test(base)) base = `t${base}`
  const free = (name: string) => !used.has(name) && !RESERVED.has(name.toUpperCase())
  if (free(base)) return base
  for (let number = 2; ; number++) if (free(`${base}${number}`)) return `${base}${number}`
}

/** True when two names are the same table or database. MySQL may keep them in lower case, whatever was typed. */
const same = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase()

/** The SQL to the cursor, read as far as completing it needs. */
interface Reading {
  /** The tokens before the word being typed. */
  tokens: Token[]
  /** Where the word being typed starts. The cursor, when none is. */
  from: number
  /** How many brackets the cursor is inside of. */
  depth: number
  /** The index of the first token of the query the cursor is in, at that depth. */
  start: number
}

function read(sql: string, backslashEscapes: boolean): Reading {
  const tokens = tokenize(sql, backslashEscapes)
  let before = tokens
  let from = sql.length
  const last = tokens.at(-1)
  // A word being typed is replaced by the suggestion, so it is not part of what came before.
  if (last && last.to === sql.length && (last.kind === 'word' || last.kind === 'name')) {
    before = tokens.slice(0, -1)
    from = last.from
  }
  const end = before.at(-1)
  const depth = end ? end.depth + (isSymbol(end, '(') ? 1 : 0) : 0
  // The query starts after the bracket the cursor is in, and after the last UNION at its depth.
  let start = 0
  for (let index = before.length - 1; index >= 0; index--) {
    const token = before[index]
    if ((token.depth === depth - 1 && isSymbol(token, '(')) || isSymbol(token, ';')) {
      start = index + 1
      break
    }
    if (token.depth === depth && token.kind === 'word' && SET_OPERATIONS.has(token.value)) {
      start = index + 1
      break
    }
  }
  return { tokens: before, from, depth, start }
}

/** A table a foreign key joins, as the statement would name it. */
interface Side {
  table: TableRef
  columns: string[]
}

/** Each way a foreign key can take a table of the statement to another table. */
function relationsOf(table: TableRef, keys: ForeignKeyInfo[]): { from: Side; to: Side; key: ForeignKeyInfo; outward: boolean }[] {
  const found = []
  for (const key of keys) {
    const holder = { table: key.table, columns: key.columns }
    const target = { table: key.references, columns: key.references.columns }
    const holds = same(key.table.database, table.database) && same(key.table.table, table.table)
    const pointedAt =
      same(key.references.database, table.database) && same(key.references.table, table.table)
    if (holds) found.push({ from: holder, to: target, key, outward: true })
    // A key from a table to itself joins it both ways.
    if (pointedAt) found.push({ from: target, to: holder, key, outward: false })
  }
  return found
}

/** The condition that two sides of a foreign key are the same row, each column after what names its table, as written. */
function condition(to: Side, toName: string, from: Side, fromName: string, and: string): string {
  return to.columns
    .map((column, index) => `${toName}.${sqlName(column)} = ${fromName}.${sqlName(from.columns[index])}`)
    .join(` ${and} `)
}

/** The name a table goes by in the statement: its alias, or else its own name. */
const nameIn = (use: TableUse) => use.alias ?? use.table

/**
 * What a column of a table the statement names is written after: its alias, or
 * its name, with its database when another table of the statement goes by the
 * same name.
 */
function qualifierOf(use: TableUse, uses: TableUse[], schema: CompletionSchema): string {
  if (use.alias !== undefined) return sqlName(use.alias)
  const ref = refOf(use, schema)
  const clash = uses.some((other) => other !== use && same(nameIn(other), use.table))
  return clash && ref ? `${sqlName(ref.database)}.${sqlName(ref.table)}` : sqlName(use.table!)
}

/** Writes a keyword in the case the statement writes them in. */
function cased(keyword: string, like: Token | undefined): string {
  return like && like.text === like.text.toLowerCase() ? keyword.toLowerCase() : keyword
}

function allKeys(schema: CompletionSchema): ForeignKeyInfo[] {
  return Object.values(schema.schemas).flatMap((info) => info.foreignKeys)
}

function refOf(use: TableUse, schema: CompletionSchema): TableRef | null {
  const database = use.database ?? schema.database
  return use.table !== undefined && database ? { database, table: use.table } : null
}

/** After JOIN: each table the foreign keys join to a table already named, with the condition. */
function joins(reading: Reading, schema: CompletionSchema): StatementCompletion[] {
  const uses = tableUses(reading.tokens, reading.start, reading.depth)
  const keys = allKeys(schema)
  const aliased = uses.some((use) => use.alias !== undefined)
  // Every name the statement already gives a table, at any depth, so that a new alias is like none of them.
  const taken: string[] = []
  for (const depth of new Set(reading.tokens.map((token) => token.depth))) {
    for (const use of tableUses(reading.tokens, 0, depth)) {
      for (const name of [use.alias, use.table]) if (name !== undefined) taken.push(name)
    }
  }
  const joinWord = reading.tokens.at(-1)
  const options: StatementCompletion[] = []
  const seen = new Set<string>()
  uses.forEach((use, position) => {
    const ref = refOf(use, schema)
    if (!ref) return
    const qualifier = qualifierOf(use, uses, schema)
    for (const { from, to, key, outward } of relationsOf(ref, keys)) {
      const named = uses.some((other) => {
        const otherRef = refOf(other, schema)
        return otherRef && same(otherRef.database, to.table.database) && same(otherRef.table, to.table.table)
      })
      // A table joined to itself needs another name, and so does one whose name another table goes by.
      const clash = uses.some((other) => same(nameIn(other), to.table.table))
      const alias = aliased || named || clash ? aliasFor(to.table.table, taken) : undefined
      const table =
        (same(to.table.database, schema.database) ? '' : `${sqlName(to.table.database)}.`) + sqlName(to.table.table)
      const on = cased('ON', joinWord)
      const label = `${table}${alias ? ` ${alias}` : ''} ${on} ${condition(to, sqlName(alias ?? to.table.table), from, qualifier, cased('AND', joinWord))}`
      if (seen.has(label)) continue
      seen.add(label)
      options.push({
        kind: 'join',
        label,
        detail: key.name,
        // Tables the statement does not join yet come first, then a key the table holds, then the latest table.
        boost: Math.min(99, (named ? 0 : 60) + (outward ? 20 : 0) + Math.min(position, 19)),
      })
    }
  })
  return options
}

/** After ON: the condition that joins the table just named to one named before it. */
function conditions(reading: Reading, schema: CompletionSchema): StatementCompletion[] {
  const uses = tableUses(reading.tokens, reading.start, reading.depth)
  const onAt = reading.tokens.length - 1
  const joined = uses.find((use) => use.end === onAt)
  const joinedRef = joined && refOf(joined, schema)
  if (!joined || !joinedRef) return []
  const keys = allKeys(schema)
  const options: StatementCompletion[] = []
  const earlier = uses.slice(0, uses.indexOf(joined))
  earlier.forEach((use, position) => {
    const ref = refOf(use, schema)
    if (!ref) return
    for (const { from, to, key, outward } of relationsOf(joinedRef, keys)) {
      if (!same(to.table.database, ref.database) || !same(to.table.table, ref.table)) continue
      options.push({
        kind: 'condition',
        label: condition(
          from,
          qualifierOf(joined, uses, schema),
          to,
          qualifierOf(use, uses, schema),
          cased('AND', reading.tokens[onAt]),
        ),
        detail: key.name,
        boost: Math.min(99, 60 + (outward ? 20 : 0) + Math.min(position, 19)),
      })
    }
  })
  return options
}

/** The items of a list at one depth, split at its commas, each as the tokens it is made of. */
function items(tokens: Token[], depth: number): Token[][] {
  const list: Token[][] = [[]]
  for (const token of tokens) {
    if (token.depth === depth && isSymbol(token, ',')) list.push([])
    else list.at(-1)!.push(token)
  }
  return list.filter((item) => item.length > 0)
}

/** An item of a select list without the alias it may be given, and the alias. */
function withoutAlias(item: Token[]): { expression: Token[]; alias?: string } {
  const last = item.at(-1)!
  const before = item.at(-2)
  if (item.length >= 3 && isWord(before, 'AS') && isName(last)) return { expression: item.slice(0, -2), alias: nameOf(last) }
  // A name straight after what ends an expression gives it a name: `total sum`, `COUNT(*) n`.
  if (
    item.length >= 2 &&
    isName(last) &&
    before !== undefined &&
    !isSymbol(before, '.') &&
    (before.kind !== 'symbol' || before.text === ')') &&
    !(before.kind === 'word' && RESERVED.has(before.value) && before.value !== 'END')
  ) {
    return { expression: item.slice(0, -1), alias: nameOf(last) }
  }
  return { expression: item }
}

/** The text of tokens as written in `sql`, with the spaces between them as they are. */
const textOf = (sql: string, tokens: Token[]) => sql.slice(tokens[0].from, tokens.at(-1)!.to)
/** Text that names the same thing however it is quoted and spaced. */
const normal = (tokens: Token[]) =>
  tokens.map((token) => (token.kind === 'name' || token.kind === 'word' ? token.value.toLowerCase() : token.text)).join(' ')

/** After GROUP BY: what the select list shows that is not an aggregate and is not grouped yet. */
function grouping(sql: string, reading: Reading): StatementCompletion[] {
  const { tokens, depth, start } = reading
  const level = (index: number) => tokens[index].depth === depth
  const select = tokens.findIndex((token, index) => index >= start && level(index) && isWord(token, 'SELECT'))
  if (select < 0) return []
  const from = tokens.findIndex((token, index) => index > select && level(index) && isWord(token, 'FROM'))
  let by = -1
  for (let index = tokens.length - 1; index > select; index--) {
    if (level(index) && isWord(tokens[index], 'BY') && isWord(tokens[index - 1], 'GROUP')) {
      by = index
      break
    }
  }
  // Past GROUP BY, at the cursor's depth, there is nothing but the list being written.
  const after = tokens.slice(by + 1)
  if (from < 0 || by < 0 || after.some((token) => token.depth === depth && isWord(token, ...AFTER_GROUPING))) return []
  let listStart = select + 1
  while (isWord(tokens[listStart], 'ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS')) {
    listStart += 1
  }
  const shown = items(tokens.slice(listStart, from), depth).map(withoutAlias)
  const aggregates = (expression: Token[]) =>
    expression.some((token, index) => token.kind === 'word' && AGGREGATES.has(token.value) && isSymbol(expression[index + 1], '('))
  // Only a query that adds rows up has columns that must be grouped.
  if (!shown.some(({ expression }) => aggregates(expression))) return []
  const grouped = items(after, depth)
  const groupedText = new Set(grouped.map(normal))
  const needed = shown.filter(({ expression, alias }) => {
    if (aggregates(expression) || expression.some((token) => isWord(token, 'OVER'))) return false
    // A star cannot be grouped by, and a value that stays the same needs no grouping.
    if (isSymbol(expression.at(-1), '*') && (expression.length === 1 || isSymbol(expression.at(-2), '.'))) return false
    if (expression.every((token) => token.kind === 'string' || token.kind === 'number' || isWord(token, 'NULL', 'TRUE', 'FALSE'))) return false
    return !groupedText.has(normal(expression)) && !(alias !== undefined && groupedText.has(alias.toLowerCase()))
  })
  if (needed.length === 0) return []
  const written = needed.map(({ expression }) => textOf(sql, expression))
  const options: StatementCompletion[] = written.map((label, index) => ({
    kind: 'grouping',
    label,
    detail: 'still to be grouped',
    boost: 70 - Math.min(index, 19),
  }))
  if (written.length > 1) {
    options.unshift({ kind: 'grouping', label: written.join(', '), detail: 'all still to be grouped', boost: 90 })
  }
  return options
}

/**
 * What to suggest at the end of `sql`, the statement up to the cursor: after
 * JOIN, each table a foreign key joins to the tables named before it, with
 * the condition; after ON, that condition; and after GROUP BY, what the
 * select list shows that still has to be grouped. Null for anywhere else.
 */
export function completeStatement(sql: string, schema: CompletionSchema, backslashEscapes = true): StatementCompletions | null {
  const reading = read(sql, backslashEscapes)
  const last = reading.tokens.at(-1)
  if (!last) return null
  let options: StatementCompletion[] = []
  if (isWord(last, 'JOIN', 'STRAIGHT_JOIN')) options = joins(reading, schema)
  else if (isWord(last, 'ON')) options = conditions(reading, schema)
  else if (isWord(last, 'BY') || isSymbol(last, ',')) options = grouping(sql, reading)
  return options.length > 0 ? { from: reading.from, options } : null
}

/** The databases a statement names tables in, so that they can be read before it is completed again. */
export function databasesNamed(sql: string, backslashEscapes = true): string[] {
  const tokens = tokenize(sql, backslashEscapes)
  const named = new Set<string>()
  for (const depth of new Set(tokens.map((token) => token.depth))) {
    for (const use of tableUses(tokens, 0, depth)) if (use.database) named.add(use.database)
  }
  return [...named]
}
