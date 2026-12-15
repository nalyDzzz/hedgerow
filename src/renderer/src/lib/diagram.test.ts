import { describe, expect, it } from 'vitest'
import type { ColumnInfo, DatabaseInfo, ForeignKeyInfo, TableInfo } from '@shared/driver'
import {
  bounds,
  boxSize,
  diagramOf,
  layoutDiagram,
  linkPath,
  mermaidDiagram,
  neighbours,
  rowMiddle,
  shownType,
  startingTables,
  type Measure,
} from './diagram'

const column = (name: string, dataType: string, key: ColumnInfo['key'] = null, nullable = false): ColumnInfo => ({
  name,
  dataType,
  nullable,
  key,
})
const table = (name: string, columns: ColumnInfo[], type: TableInfo['type'] = 'table'): TableInfo => ({ name, type, columns })
const key = (name: string, from: string, columns: string[], to: string, toColumns: string[], toDatabase = 'shop'): ForeignKeyInfo => ({
  name,
  table: { database: 'shop', table: from },
  columns,
  references: { database: toDatabase, table: to, columns: toColumns },
  onDelete: 'NO ACTION',
  onUpdate: 'NO ACTION',
})

/** The sample shop, with a view and a key to another database. */
const SHOP: Pick<DatabaseInfo, 'tables' | 'foreignKeys'> = {
  tables: [
    table('customer_totals', [column('customer_id', 'int unsigned'), column('total', 'decimal(34,2)', null, true)], 'view'),
    table('customers', [
      column('id', 'int unsigned', 'primary'),
      column('email', 'varchar(190)', 'unique'),
      column('referrer_id', 'int unsigned', 'index', true),
    ]),
    table('order_items', [
      column('order_id', 'bigint unsigned', 'primary'),
      column('product_id', 'int unsigned', 'primary'),
      column('quantity', 'smallint unsigned'),
    ]),
    table('orders', [
      column('id', 'bigint unsigned', 'primary'),
      column('customer_id', 'int unsigned', 'index'),
      column('status', "enum('pending','paid')"),
      column('placed at', 'datetime'),
    ]),
    table('products', [column('id', 'int unsigned', 'primary'), column('price', 'decimal(10,2)')]),
  ],
  foreignKeys: [
    key('customers_referrer', 'customers', ['referrer_id'], 'customers', ['id']),
    key('order_items_order_fk', 'order_items', ['order_id'], 'orders', ['id']),
    key('order_items_product_fk', 'order_items', ['product_id'], 'products', ['id']),
    key('orders_customer_fk', 'orders', ['customer_id'], 'customers', ['id']),
    key('orders_invoice', 'orders', ['id'], 'invoices', ['order_id'], 'billing'),
  ],
}

/** Every character as wide as the next, as a monospace font has them. */
const measure: Measure = (text) => text.length * 7

describe('the tables of a diagram', () => {
  it('starts from every table, or from a table and the tables it is linked to', () => {
    expect(startingTables(SHOP, 'shop', undefined, 50)).toEqual({
      names: ['customer_totals', 'customers', 'order_items', 'orders', 'products'],
      cut: false,
    })
    expect(startingTables(SHOP, 'shop', 'orders', 50)).toEqual({ names: ['orders', 'order_items', 'customers'], cut: false })
    expect(neighbours(SHOP, 'shop', 'customers')).toEqual(['orders'])
  })

  it('starts from the table with the most links when the database has too many to draw', () => {
    expect(startingTables(SHOP, 'shop', undefined, 3)).toEqual({ names: ['customers', 'orders'], cut: true })
  })

  it('links the tables shown, and leaves out keys to other databases and tables not shown', () => {
    const diagram = diagramOf(SHOP, 'shop', ['orders', 'customers'])
    expect(diagram.tables.map((each) => each.name)).toEqual(['customers', 'orders'])
    expect(diagram.links).toEqual([
      { name: 'customers_referrer', from: 'customers', fromColumns: ['referrer_id'], to: 'customers', toColumns: ['id'], optional: true },
      { name: 'orders_customer_fk', from: 'orders', fromColumns: ['customer_id'], to: 'customers', toColumns: ['id'], optional: false },
    ])
    const orders = diagram.tables[1]
    expect(orders.columns.map((each) => [each.name, each.primary, each.foreign])).toEqual([
      ['id', true, true],
      ['customer_id', false, true],
      ['status', false, false],
      ['placed at', false, false],
    ])
  })
})

describe('Mermaid', () => {
  it('writes the tables with their keys, and a line for each foreign key', () => {
    const diagram = diagramOf(SHOP, 'shop', ['customer_totals', 'customers', 'orders', 'order_items', 'products'])
    expect(mermaidDiagram(diagram)).toBe(
      [
        'erDiagram',
        '    customer_totals {',
        '        int_unsigned customer_id',
        '        decimal total',
        '    }',
        '    customers {',
        '        int_unsigned id PK',
        '        varchar(190) email UK',
        '        int_unsigned referrer_id FK',
        '    }',
        '    order_items {',
        '        bigint_unsigned order_id PK, FK',
        '        int_unsigned product_id PK, FK',
        '        smallint_unsigned quantity',
        '    }',
        '    orders {',
        '        bigint_unsigned id PK, FK',
        '        int_unsigned customer_id FK',
        '        enum status',
        '        datetime placed_at',
        '    }',
        '    products {',
        '        int_unsigned id PK',
        '        decimal price',
        '    }',
        '    customers |o--o{ customers : "referrer_id"',
        '    orders ||--o{ order_items : "order_id"',
        '    products ||--o{ order_items : "product_id"',
        '    customers ||--o{ orders : "customer_id"',
        '',
      ].join('\n'),
    )
  })

  it('writes names Mermaid cannot take with _ in place of what it cannot hold', () => {
    const odd = {
      tables: [table('2024 sales', [column('the "id"', 'int', 'primary')]), table('2024-sales', [column('ok', 'int')])],
      foreignKeys: [],
    }
    expect(mermaidDiagram(diagramOf(odd, 'shop', ['2024 sales', '2024-sales']))).toBe(
      ['erDiagram', '    _2024_sales {', '        int the__id_ PK', '    }', '    _2024-sales {', '        int ok', '    }', ''].join('\n'),
    )
  })

  it('tells apart names that come out the same, of tables and of the columns of one table', () => {
    const twins = {
      tables: [
        table('order lines', [column('billing address', 'text'), column('billing_address', 'text'), column('billing?address', 'text')]),
        table('order_lines', [column('billing address', 'text')]),
      ],
      foreignKeys: [],
    }
    expect(mermaidDiagram(diagramOf(twins, 'shop', ['order lines', 'order_lines'])).split('\n')).toEqual([
      'erDiagram',
      '    order_lines {',
      '        text billing_address',
      '        text billing_address_2',
      '        text billing_address_3',
      '    }',
      '    order_lines_2 {',
      '        text billing_address',
      '    }',
      '',
    ])
  })
})

describe('the layout', () => {
  const diagram = diagramOf(SHOP, 'shop', ['customers', 'orders', 'order_items', 'products'])

  it('sizes a box for its longest line', () => {
    expect(boxSize(diagram.tables[0], measure)).toEqual({ width: 22 + 11 * 7 + 16 + 12 * 7 + 20, height: 30 + 3 * 22 + 6 })
  })

  it('shortens a long type, such as an enum with many values', () => {
    expect(shownType('bigint unsigned')).toBe('bigint unsigned')
    expect(shownType("enum('pending','paid','shipped','delivered')")).toBe('enum(…)')
    expect(shownType("set('a) b','it''s','c\\'d','e') unsigned")).toBe('set(…) unsigned')
    expect(shownType('timestamp(6) on update current_timestamp(6)')).toBe('timestamp(6) on update…')
    const status = { name: 'status_of_the_order', type: "enum('pending','paid','shipped','delivered')", primary: false, unique: false, foreign: false, nullable: false }
    expect(boxSize({ name: 'orders', view: false, columns: [status] }, measure).width).toBe(22 + 19 * 7 + 16 + 7 * 7 + 20)
  })

  it('puts a table to the right of the tables it points at, with no box over another', () => {
    const placed = layoutDiagram(diagram, measure)
    expect(placed.orders.x).toBeGreaterThan(placed.customers.x + placed.customers.width)
    expect(placed.order_items.x).toBeGreaterThan(placed.orders.x + placed.orders.width)
    const boxes = Object.values(placed)
    for (const a of boxes) {
      for (const b of boxes) {
        if (a === b) continue
        const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
        expect(apart).toBe(true)
      }
    }
    expect(bounds(boxes).x).toBeGreaterThanOrEqual(0)
  })

  it('splits a rank much taller than the diagram is wide into columns side by side', () => {
    const apart = (boxes: ReturnType<typeof bounds>[]) =>
      boxes.every((a) =>
        boxes.every((b) => a === b || a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y),
      )
    // Twenty tables that point at one, such as `users`.
    const leaves = Array.from({ length: 20 }, (_, index) => `t${index}`)
    const star = {
      tables: [table('users', [column('id', 'int', 'primary')]), ...leaves.map((name) => table(name, [column('id', 'int'), column('user_id', 'int')]))],
      foreignKeys: leaves.map((name) => key(`${name}_user`, name, ['user_id'], 'users', ['id'])),
    }
    const placed = layoutDiagram(diagramOf(star, 'shop', ['users', ...leaves]), measure)
    const all = bounds(Object.values(placed))
    expect(all.height).toBeLessThan(all.width)
    expect(apart(Object.values(placed))).toBe(true)
    for (const name of leaves) expect(placed[name].x).toBeGreaterThan(placed.users.x + placed.users.width)

    // A database with no foreign keys at all.
    const loose = { tables: leaves.map((name) => table(name, [column('id', 'int')])), foreignKeys: [] }
    const grid = layoutDiagram(diagramOf(loose, 'shop', leaves), measure)
    const area = bounds(Object.values(grid))
    expect(area.width / area.height).toBeGreaterThan(0.5)
    expect(area.width / area.height).toBeLessThan(3)
    expect(apart(Object.values(grid))).toBe(true)
  })

  it('draws a line from the side of one box that faces the other', () => {
    const left = { x: 0, y: 0, width: 100, height: 100 }
    const right = { x: 300, y: 50, width: 100, height: 100 }
    expect(rowMiddle(right, 1)).toBe(50 + 30 + 22 + 11)
    expect(linkPath(right, 0, left, 1)).toBe('M300,91 C200,91 200,63 100,63')
    expect(linkPath(left, 1, right, 0)).toBe('M100,63 C200,63 200,91 300,91')
    // One above the other, or a table that points at itself: out to the right and back.
    expect(linkPath(left, 2, left, 0)).toBe('M100,85 C136,85 136,41 100,41')
  })
})
