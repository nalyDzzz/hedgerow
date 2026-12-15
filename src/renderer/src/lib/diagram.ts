import { graphlib, layout } from '@dagrejs/dagre'
import type { DatabaseInfo } from '@shared/driver'

/**
 * A diagram of a database: its tables as boxes with their columns, and a line
 * for each foreign key between two of them. The layout comes from dagre; the
 * boxes can be moved afterwards, and the lines follow them.
 */

export interface DiagramColumn {
  name: string
  type: string
  primary: boolean
  unique: boolean
  /** Part of a foreign key the table holds. */
  foreign: boolean
  nullable: boolean
}

export interface DiagramTable {
  name: string
  view: boolean
  columns: DiagramColumn[]
}

/** A foreign key between two tables of the diagram. */
export interface DiagramLink {
  name: string
  /** The table that holds the key. */
  from: string
  fromColumns: string[]
  /** The table it points at. */
  to: string
  toColumns: string[]
  /** True when a row may point at nothing: one of the key's columns accepts NULL. */
  optional: boolean
}

export interface Diagram {
  database: string
  tables: DiagramTable[]
  links: DiagramLink[]
}

type Schema = Pick<DatabaseInfo, 'tables' | 'foreignKeys'>

/** The foreign keys between tables of the database itself, as links. Keys to other databases are left out. */
function linksOf(schema: Schema, database: string): DiagramLink[] {
  const columns = new Map(schema.tables.map((table) => [table.name, table.columns]))
  return schema.foreignKeys
    .filter((key) => key.table.database === database && key.references.database === database)
    .filter((key) => columns.has(key.table.table) && columns.has(key.references.table))
    .map((key) => ({
      name: key.name,
      from: key.table.table,
      fromColumns: key.columns,
      to: key.references.table,
      toColumns: key.references.columns,
      optional: key.columns.some((name) => columns.get(key.table.table)!.find((column) => column.name === name)?.nullable),
    }))
}

/** The tables a table is linked to by a foreign key, either way, without itself. */
export function neighbours(schema: Schema, database: string, table: string): string[] {
  const found = new Set<string>()
  for (const link of linksOf(schema, database)) {
    if (link.from === table) found.add(link.to)
    if (link.to === table) found.add(link.from)
  }
  found.delete(table)
  return [...found]
}

/**
 * The tables a diagram starts with: a table and its neighbours, or every table
 * of the database. A database with more than `limit` starts from the table with
 * the most links and its neighbours instead, and `cut` says so.
 */
export function startingTables(
  schema: Schema,
  database: string,
  focus: string | undefined,
  limit: number,
): { names: string[]; cut: boolean } {
  if (focus) return { names: [focus, ...neighbours(schema, database, focus)], cut: false }
  const all = schema.tables.map((table) => table.name)
  if (all.length <= limit) return { names: all, cut: false }
  const links = linksOf(schema, database)
  const count = (name: string) => links.filter((link) => link.from === name || link.to === name).length
  const busiest = [...all].sort((a, b) => count(b) - count(a))[0]
  return { names: [busiest, ...neighbours(schema, database, busiest)], cut: true }
}

/** The diagram of some tables of a database, in the order the database lists them, with the keys between them. */
export function diagramOf(schema: Schema, database: string, names: Iterable<string>): Diagram {
  const shown = new Set(names)
  const tables = schema.tables.filter((table) => shown.has(table.name))
  const foreign = new Set(
    schema.foreignKeys
      .filter((key) => key.table.database === database)
      .flatMap((key) => key.columns.map((column) => `${key.table.table}\0${column}`)),
  )
  return {
    database,
    tables: tables.map((table) => ({
      name: table.name,
      view: table.type === 'view',
      columns: table.columns.map((column) => ({
        name: column.name,
        type: column.dataType,
        primary: column.key === 'primary',
        unique: column.key === 'unique',
        foreign: foreign.has(`${table.name}\0${column.name}`),
        nullable: column.nullable,
      })),
    })),
    links: linksOf(schema, database).filter((link) => shown.has(link.from) && shown.has(link.to)),
  }
}

/** A word Mermaid takes as a name: letters, digits, `_` and `-`, starting with a letter or `_`. */
function mermaidName(name: string): string {
  const word = name.replace(/[^A-Za-z0-9_-]/g, '_')
  return /^[A-Za-z_]/.test(word) ? word : `_${word}`
}

/**
 * Names as Mermaid takes them, each told apart from the others: two names that
 * come out the same, such as `billing address` and `billing_address`, get a
 * number after the second.
 */
function mermaidNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((original) => {
    let name = mermaidName(original)
    for (let number = 2; used.has(name); number++) name = `${mermaidName(original)}_${number}`
    used.add(name)
    return name
  })
}

/** A type as Mermaid allows one: `varchar(190)` stays, and what it cannot hold is dropped or joined with `_`. */
function mermaidType(type: string): string {
  const kept = /^[A-Za-z][A-Za-z0-9_()-]*$/
  const plain = type.trim().replace(/\s+/g, '_')
  if (kept.test(plain)) return plain
  // A size with a comma, or a list of values, says more than Mermaid can.
  const bare = type.replace(/\([^)]*\)/g, '').trim().replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]/g, '')
  return /^[A-Za-z]/.test(bare) ? bare : 'value'
}

/**
 * The diagram as Mermaid's `erDiagram`, to paste into a README or an issue.
 * Each foreign key is a line from the table it points at to the table that
 * holds it: one row there, or none when the key accepts NULL, to any number
 * here. A name Mermaid cannot take is written with `_` for what it cannot hold.
 */
export function mermaidDiagram(diagram: Diagram): string {
  const lines = ['erDiagram']
  const tables = mermaidNames(diagram.tables.map((table) => table.name))
  const names = new Map(diagram.tables.map((table, index) => [table.name, tables[index]]))
  for (const table of diagram.tables) {
    lines.push(`    ${names.get(table.name)} {`)
    const columns = mermaidNames(table.columns.map((column) => column.name))
    table.columns.forEach((column, index) => {
      const keys = [column.primary && 'PK', column.foreign && 'FK', column.unique && 'UK'].filter(Boolean)
      lines.push(`        ${mermaidType(column.type)} ${columns[index]}${keys.length ? ` ${keys.join(', ')}` : ''}`)
    })
    lines.push('    }')
  }
  for (const link of diagram.links) {
    const one = link.optional ? '|o' : '||'
    lines.push(`    ${names.get(link.to)} ${one}--o{ ${names.get(link.from)} : "${link.fromColumns.join(', ').replaceAll('"', "'")}"`)
  }
  return `${lines.join('\n')}\n`
}

/** Where a box is, from its top left corner, and how big it is. */
export interface Placed {
  x: number
  y: number
  width: number
  height: number
}

export const HEADER = 30
export const ROW = 22
export const PAD = 10
/** Room for the PK or FK mark before a column's name. */
export const MARK = 22
/** Room between a column's name and its type. */
const GAP = 16

/** The most characters of a type a box shows. */
const LONGEST_TYPE = 24

/**
 * A column's type as its box shows it. An enum or set with many values keeps its
 * name and loses the list, so that one column does not make its box twice as wide.
 */
export function shownType(type: string): string {
  if (type.length <= LONGEST_TYPE) return type
  // The first list, read past its quoted values, which may hold a bracket.
  const bare = type.replace(/\((?:'(?:[^'\\]|\\.|'')*'|[^)'])*\)/, '(…)')
  return bare.length <= LONGEST_TYPE ? bare : `${type.slice(0, LONGEST_TYPE - 1).trimEnd()}…`
}

/** How text is measured: by the font it is drawn in. */
export type Measure = (text: string, font: 'name' | 'column' | 'type') => number

/** How big a table's box is, for its longest line. */
export function boxSize(table: DiagramTable, measure: Measure): { width: number; height: number } {
  const header = measure(table.name, 'name') + PAD * 2
  const rows = table.columns.map((column) => MARK + measure(column.name, 'column') + GAP + measure(shownType(column.type), 'type') + PAD * 2)
  return { width: Math.ceil(Math.max(160, header, ...rows)), height: HEADER + table.columns.length * ROW + 6 }
}

/**
 * Places the boxes so that lines cross as little as they can: a table to the
 * right of the tables it points at.
 */
export function layoutDiagram(diagram: Diagram, measure: Measure): Record<string, Placed> {
  const graph = new graphlib.Graph({ multigraph: true })
  graph.setGraph({ rankdir: 'RL', nodesep: NODESEP, ranksep: RANKSEP, marginx: 24, marginy: 24 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const table of diagram.tables) graph.setNode(table.name, boxSize(table, measure))
  for (const link of diagram.links) {
    if (link.from !== link.to) graph.setEdge(link.from, link.to, {}, link.name)
  }
  layout(graph)
  const placed: Record<string, Placed> = {}
  for (const table of diagram.tables) {
    const node = graph.node(table.name)
    placed[table.name] = { x: node.x! - node.width / 2, y: node.y! - node.height / 2, width: node.width, height: node.height }
  }
  return wrapRanks(placed)
}

/** Room between two boxes of a rank, one above the other, and between the ranks: as dagre is given them. */
const NODESEP = 36
const RANKSEP = 90
/** Room between the columns a rank is split into, for the lines that pass between them. */
const COLUMNSEP = 48

/**
 * Splits a rank much taller than the diagram is wide into columns side by side.
 * Dagre puts the tables of a rank in one column: all the tables that point at a
 * table such as `users`, or every table of a database with no foreign keys, would
 * make a column many screens tall. The tables keep their order, which dagre
 * chose for lines to cross least, and the ranks after a split one move along.
 */
function wrapRanks(placed: Record<string, Placed>): Record<string, Placed> {
  const boxes = Object.entries(placed)
  if (boxes.length < 4) return placed
  // A rank is the boxes on one vertical line: dagre centres each rank on one.
  const ranks = new Map<number, [string, Placed][]>()
  for (const entry of boxes) {
    const middle = Math.round(entry[1].x + entry[1].width / 2)
    ranks.set(middle, [...(ranks.get(middle) ?? []), entry])
  }
  const area = boxes.reduce((sum, [, box]) => sum + box.width * box.height, 0)
  // As tall as a diagram of that many boxes, with room between them, would be on a screen.
  const tallest = Math.max(Math.sqrt(area * 1.2), ...boxes.map(([, box]) => box.height))
  const stack = (column: [string, Placed][]) =>
    column.reduce((sum, [, box]) => sum + box.height, 0) + NODESEP * (column.length - 1)

  const wrapped: Record<string, Placed> = {}
  let left = Math.min(...boxes.map(([, box]) => box.x))
  for (const [, rank] of [...ranks].sort(([a], [b]) => a - b)) {
    rank.sort(([, a], [, b]) => a.y - b.y)
    const height = stack(rank)
    const split = rank.length > 2 && height > tallest * 1.25 ? Math.ceil(height / tallest) : 1
    const each = Math.ceil(rank.length / split)
    const columns: [string, Placed][][] = []
    for (let start = 0; start < rank.length; start += each) columns.push(rank.slice(start, start + each))
    const middle = (Math.min(...rank.map(([, box]) => box.y)) + Math.max(...rank.map(([, box]) => box.y + box.height))) / 2
    for (const column of columns) {
      const width = Math.max(...column.map(([, box]) => box.width))
      let top = columns.length === 1 ? 0 : middle - stack(column) / 2
      for (const [name, box] of column) {
        wrapped[name] = { ...box, x: left + (width - box.width) / 2, y: columns.length === 1 ? box.y : top }
        top += box.height + NODESEP
      }
      left += width + COLUMNSEP
    }
    left += RANKSEP - COLUMNSEP
  }
  return wrapped
}

/** The middle of a column's row in its box, from the top. */
export function rowMiddle(box: Placed, row: number): number {
  return box.y + HEADER + ROW * row + ROW / 2
}

/**
 * The line of a foreign key, from the row of its first column in the box that
 * holds it to the row of the column it points at. It leaves and enters each box
 * by the side facing the other, or by the right of both when they are one above
 * the other, and loops out to the right for a table that points at itself.
 */
export function linkPath(from: Placed, fromRow: number, to: Placed, toRow: number): string {
  const sy = rowMiddle(from, fromRow)
  const ey = rowMiddle(to, toRow)
  let sx: number
  let ex: number
  let out: number
  let into: number
  if (from.x >= to.x + to.width) {
    sx = from.x
    ex = to.x + to.width
    out = -1
    into = 1
  } else if (to.x >= from.x + from.width) {
    sx = from.x + from.width
    ex = to.x
    out = 1
    into = -1
  } else {
    sx = from.x + from.width
    ex = to.x + to.width
    out = 1
    into = 1
  }
  const reach = Math.max(36, Math.abs(ex - sx) / 2)
  const round = (n: number) => Math.round(n * 10) / 10
  return `M${round(sx)},${round(sy)} C${round(sx + out * reach)},${round(sy)} ${round(ex + into * reach)},${round(ey)} ${round(ex)},${round(ey)}`
}

/** The smallest rectangle around every box. */
export function bounds(boxes: Placed[]): Placed {
  if (boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
  const left = Math.min(...boxes.map((box) => box.x))
  const top = Math.min(...boxes.map((box) => box.y))
  const right = Math.max(...boxes.map((box) => box.x + box.width))
  const bottom = Math.max(...boxes.map((box) => box.y + box.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}
