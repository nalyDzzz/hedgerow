import { describe, expect, it } from 'vitest'
import type { ForeignKeyInfo, ResultColumn } from '@shared/driver'
import { relatedLabels, relatedRows, relatedValues, sourceDatabases, targetColumn } from './related'

function column(name: string, table?: string, stored = name, database = 'shop'): ResultColumn {
  return {
    name,
    dbType: 'INT',
    kind: 'number',
    table,
    primaryKey: false,
    nullable: true,
    ...(table ? { source: { database, table, column: stored } } : {}),
  }
}

function key(name: string, table: string, columns: string[], references: string, to: string[]): ForeignKeyInfo {
  return {
    name,
    table: { database: 'shop', table },
    columns,
    references: { database: 'shop', table: references, columns: to },
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
  }
}

const KEYS = [
  key('orders_customer_fk', 'orders', ['customer_id'], 'customers', ['id']),
  key('order_items_order_fk', 'order_items', ['order_id'], 'orders', ['id']),
  key('stock_warehouse', 'stock', ['region', 'code'], 'warehouses', ['region', 'code']),
  key('orders_shipped_by', 'orders', ['courier_id'], 'customers', ['id']),
  key('staff_manager', 'staff', ['manager_id'], 'staff', ['id']),
]

/** The tables of the databases read, as they are listed. */
const TABLES = ['customers', 'orders', 'order_items', 'stock', 'warehouses', 'staff'].map((table) => ({ database: 'shop', table }))

describe('related rows', () => {
  it('follows a key the rows hold, and comes back along keys that point at them', () => {
    const orders = [column('id', 'orders'), column('customer_id', 'orders'), column('total', 'orders')]
    const found = relatedRows(orders, KEYS, TABLES)
    expect(found.map((each) => [each.direction, each.key.name, each.columns, each.target])).toEqual([
      ['out', 'orders_customer_fk', [1], { database: 'shop', table: 'customers', columns: ['id'] }],
      ['in', 'order_items_order_fk', [0], { database: 'shop', table: 'order_items', columns: ['order_id'] }],
    ])
    expect(relatedLabels(found)).toEqual(['Go to customers row', 'order_items (order_id)'])
  })

  it('needs every column of the key in the result, by the table it is stored in', () => {
    const halfKey = [column('region', 'stock')]
    expect(relatedRows(halfKey, KEYS, TABLES)).toEqual([])
    const wholeKey = [column('code', 's', 'code'), column('id', 'x', 'id'), column('region', 's', 'region')].map((each) =>
      each.source ? { ...each, source: { ...each.source, table: each.name === 'id' ? 'other' : 'stock' } } : each,
    )
    expect(relatedRows(wholeKey, KEYS, TABLES).map((each) => each.columns)).toEqual([[2, 0]])
    // A column the query worked out stores nothing.
    expect(relatedRows([column('customer_id')], KEYS, TABLES)).toEqual([])
  })

  it('says which columns lead where two keys reach one table', () => {
    const orders = [column('customer_id', 'orders'), column('courier_id', 'orders')]
    expect(relatedLabels(relatedRows(orders, KEYS, TABLES))).toEqual([
      'Go to customers row (customer_id)',
      'Go to customers row (courier_id)',
    ])
    const customers = [column('id', 'customers')]
    expect(relatedLabels(relatedRows(customers, KEYS, TABLES))).toEqual(['orders (customer_id)', 'orders (courier_id)'])
  })

  it('leads both ways along a key from a table to itself', () => {
    const staff = [column('id', 'staff'), column('manager_id', 'staff')]
    const found = relatedRows(staff, KEYS, TABLES)
    expect(found.map((each) => [each.direction, each.columns])).toEqual([
      ['out', [1]],
      ['in', [0]],
    ])
    expect(relatedLabels(found)).toEqual(['Go to staff row', 'staff (manager_id)'])
  })

  it('leaves out a table the result shows twice, and a key read twice', () => {
    const twice = [column('id', 'orders'), column('customer_id', 'orders'), column('customer_id', 'o2', 'customer_id')].map(
      (each) => (each.source ? { ...each, source: { ...each.source, table: 'orders' } } : each),
    )
    expect(relatedRows(twice, KEYS, TABLES).map((each) => each.key.name)).toEqual(['order_items_order_fk'])
    expect(relatedRows([column('customer_id', 'orders')], [...KEYS, { ...KEYS[0] }], TABLES)).toHaveLength(1)
  })

  it('matches a name listed in no case of its own in any case', () => {
    const shouted = [column('CUSTOMER_ID', 'Orders', 'Customer_Id', 'SHOP')]
    expect(relatedRows(shouted, KEYS, TABLES).map((each) => each.key.name)).toEqual(['orders_customer_fk'])
  })

  it('tells apart tables whose names differ only in case, where the server lists both', () => {
    // On Linux `stock` and `STOCK` are two tables, and the key is `stock`'s.
    const tables = [...TABLES, { database: 'shop', table: 'STOCK' }]
    const upper = [column('region', 'STOCK'), column('code', 'STOCK')]
    expect(relatedRows(upper, KEYS, tables)).toEqual([])
    expect(relatedRows([column('region', 'stock'), column('code', 'stock')], KEYS, tables)).toHaveLength(1)
    // A key of `STOCK` of the same name is another key, not the same one read twice.
    const both = [...KEYS, { ...KEYS[2], table: { database: 'shop', table: 'STOCK' } }]
    expect(relatedRows(upper, both, tables).map((each) => each.key.table.table)).toEqual(['STOCK'])
  })

  it('takes the columns of a key from one row, not one from each side of a join of a table to itself', () => {
    const fromBoth = [
      { ...column('region', 'a'), source: { database: 'shop', table: 'stock', column: 'region' } },
      { ...column('code', 'b'), source: { database: 'shop', table: 'stock', column: 'code' } },
    ]
    expect(relatedRows(fromBoth, KEYS, TABLES)).toEqual([])
    const fromOne = fromBoth.map((each) => ({ ...each, table: 'a' }))
    expect(relatedRows(fromOne, KEYS, TABLES).map((each) => each.key.name)).toEqual(['stock_warehouse'])
  })
})

describe('the values to look for', () => {
  const [stock] = relatedRows([column('region', 'stock'), column('code', 'stock')], KEYS, TABLES)

  it('takes the values in the order of the key', () => {
    expect(relatedValues(stock, (index) => ['EU', 7][index])).toEqual(['EU', 7])
  })

  it('has none when a value is NULL, not set yet, or only partly loaded', () => {
    expect(relatedValues(stock, (index) => ['EU', null][index])).toBeNull()
    expect(relatedValues(stock, (index) => (index === 0 ? undefined : 7))).toBeNull()
    expect(relatedValues(stock, () => ({ type: 'binary', bytes: 40, preview: 'ab' }))).toBeNull()
    expect(relatedValues(stock, (index) => (index === 0 ? { type: 'binary', bytes: 1, preview: 'ab' } : 7))).toEqual([
      { type: 'binary', bytes: 1, preview: 'ab' },
      7,
    ])
  })

  it('writes the target column like the column the value came from', () => {
    const columns = [{ ...column('customer_id', 'orders'), dbType: 'INT UNSIGNED' }]
    const [toCustomers] = relatedRows(columns, KEYS, TABLES)
    expect(targetColumn(toCustomers, columns, 0)).toEqual({
      name: 'id',
      dbType: 'INT UNSIGNED',
      kind: 'number',
      table: 'customers',
      primaryKey: false,
      nullable: true,
      source: { database: 'shop', table: 'customers', column: 'id' },
    })
  })

  it('names the databases a result shows columns of', () => {
    expect(sourceDatabases([column('id', 'orders'), column('n'), column('id', 'invoices', 'id', 'billing')])).toEqual([
      'shop',
      'billing',
    ])
  })
})
