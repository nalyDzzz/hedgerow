import { describe, expect, it } from 'vitest'
import type { ForeignKeyInfo } from '@shared/driver'
import { aliasFor, completeStatement, databasesNamed, sqlName, type CompletionSchema } from './completions'

function key(name: string, table: string, columns: string[], references: string, to: string[], database = 'shop'): ForeignKeyInfo {
  const [toDatabase, toTable] = references.includes('.') ? references.split('.') : [database, references]
  return {
    name,
    table: { database, table },
    columns,
    references: { database: toDatabase, table: toTable, columns: to },
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
  }
}

/** The sample shop, with a key of two columns and one from a table to itself. */
const SHOP: CompletionSchema = {
  database: 'shop',
  schemas: {
    shop: {
      tables: [],
      foreignKeys: [
        key('orders_customer_fk', 'orders', ['customer_id'], 'customers', ['id']),
        key('order_items_order_fk', 'order_items', ['order_id'], 'orders', ['id']),
        key('order_items_product_fk', 'order_items', ['product_id'], 'products', ['id']),
        key('stock_warehouse', 'stock', ['region', 'code'], 'warehouses', ['region', 'code']),
        key('staff_manager', 'staff', ['manager_id'], 'staff', ['id']),
        key('order', 'order', ['customer_id'], 'customers', ['id']),
      ],
    },
    billing: {
      tables: [],
      foreignKeys: [
        key('invoice_order', 'invoices', ['order_id'], 'shop.orders', ['id'], 'billing'),
        key('billed_order', 'orders', ['shop_order_id'], 'shop.orders', ['id'], 'billing'),
      ],
    },
  },
}

const labels = (sql: string, schema = SHOP) => completeStatement(sql, schema)?.options.map((option) => option.label)
const first = (sql: string, schema = SHOP) => {
  const options = completeStatement(sql, schema)?.options ?? []
  return [...options].sort((a, b) => b.boost - a.boost)[0]?.label
}

describe('completing a join', () => {
  it('offers the tables a foreign key joins, with an alias when the statement uses them', () => {
    expect(first('SELECT * FROM orders o JOIN ')).toBe('customers c ON c.id = o.customer_id')
    expect(labels('SELECT * FROM orders o JOIN ')).toEqual([
      'customers c ON c.id = o.customer_id',
      'order_items oi ON oi.order_id = o.id',
      'billing.invoices i ON i.order_id = o.id',
      'billing.orders o2 ON o2.shop_order_id = o.id',
    ])
  })

  it('names the tables in full without aliases when the statement uses none', () => {
    expect(first('SELECT * FROM orders JOIN ')).toBe('customers ON customers.id = orders.customer_id')
    expect(first('select * from orders inner join ')).toBe('customers on customers.id = orders.customer_id')
  })

  it('replaces the word being typed', () => {
    const sql = 'SELECT * FROM orders o LEFT JOIN cus'
    expect(completeStatement(sql, SHOP)?.from).toBe(sql.length - 3)
  })

  it('puts the tables the statement does not join yet first, then a key a table holds, then the latest table', () => {
    const sql = 'SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id JOIN '
    const options = [...completeStatement(sql, SHOP)!.options].sort((a, b) => b.boost - a.boost)
    expect(options.map((option) => option.label)).toEqual([
      '`order` o2 ON o2.customer_id = c.id',
      'order_items oi ON oi.order_id = o.id',
      'billing.invoices i ON i.order_id = o.id',
      'billing.orders o2 ON o2.shop_order_id = o.id',
      // Named already, so under another alias.
      'customers c2 ON c2.id = o.customer_id',
      'orders o2 ON o2.customer_id = c.id',
    ])
    expect(options.map((option) => option.detail)).toEqual([
      'order',
      'order_items_order_fk',
      'invoice_order',
      'billed_order',
      'orders_customer_fk',
      'orders_customer_fk',
    ])
  })

  it('joins a key of several columns on each of them', () => {
    expect(labels('SELECT * FROM stock s JOIN ')).toEqual(['warehouses w ON w.region = s.region AND w.code = s.code'])
    expect(labels('SELECT * FROM warehouses JOIN ')).toEqual([
      'stock ON stock.region = warehouses.region AND stock.code = warehouses.code',
    ])
  })

  it('joins a table to itself under another name, both ways', () => {
    expect(labels('SELECT * FROM staff JOIN ')).toEqual([
      'staff s ON s.id = staff.manager_id',
      'staff s ON s.manager_id = staff.id',
    ])
  })

  it('quotes a name that cannot stand bare, and the database of a table elsewhere', () => {
    expect(labels('SELECT * FROM customers c JOIN ')).toContain('`order` o ON o.customer_id = c.id')
    expect(labels('SELECT * FROM billing.invoices JOIN ')).toEqual(['orders ON orders.id = invoices.order_id'])
    expect(labels('SELECT * FROM `billing`.`invoices` AS `inv` JOIN ', { ...SHOP, database: 'billing' })).toEqual([
      'shop.orders o ON o.id = inv.order_id',
    ])
  })

  it('reads the query the cursor is in, not one around it or before it', () => {
    expect(first('SELECT * FROM products WHERE id IN (SELECT product_id FROM order_items oi JOIN ')).toBe(
      'orders o ON o.id = oi.order_id',
    )
    expect(labels('SELECT * FROM orders UNION SELECT * FROM products JOIN ')).toEqual([
      'order_items ON order_items.product_id = products.id',
    ])
    expect(labels('SELECT * FROM (SELECT * FROM customers) c JOIN ')).toBeUndefined()
  })

  it('reads only the statement the cursor is in', () => {
    expect(labels('SELECT * FROM customers c;\nSELECT * FROM products p JOIN ')).toEqual(['order_items oi ON oi.product_id = p.id'])
  })

  it('tells apart tables of two databases that have the same name', () => {
    expect(labels('SELECT * FROM orders JOIN ')).toContain('billing.orders o ON o.shop_order_id = orders.id')
    expect(labels('SELECT * FROM orders JOIN billing.orders ON ')).toEqual([
      'billing.orders.shop_order_id = shop.orders.id',
    ])
  })

  it('takes no alias another table of the statement has', () => {
    expect(first('SELECT * FROM orders o JOIN products c ON 1 JOIN ')).toBe('customers c2 ON c2.id = o.customer_id')
  })

  it('offers nothing for a table without keys, or a database that has not been read', () => {
    expect(labels('SELECT * FROM products p JOIN ')).toEqual(['order_items oi ON oi.product_id = p.id'])
    expect(labels('SELECT * FROM lonely JOIN ')).toBeUndefined()
    expect(labels('SELECT * FROM orders o JOIN ', { database: 'other', schemas: SHOP.schemas })).toBeUndefined()
    expect(labels('SELECT * FROM orders o JOIN ', { database: null, schemas: {} })).toBeUndefined()
  })

  it('is not fooled by a comment or a string', () => {
    expect(labels("SELECT 'FROM customers c JOIN ' FROM orders o -- JOIN\nJOIN ")).toEqual(labels('SELECT * FROM orders o JOIN '))
    expect(labels("SELECT * FROM orders o WHERE note = 'JOIN ")).toBeUndefined()
  })
})

describe('completing the condition of a join', () => {
  it('offers the condition that joins the table just named to one before it', () => {
    expect(labels('SELECT * FROM orders o JOIN customers c ON ')).toEqual(['c.id = o.customer_id'])
    expect(labels('SELECT * FROM orders JOIN order_items ON ')).toEqual(['order_items.order_id = orders.id'])
    expect(labels('SELECT * FROM stock s JOIN warehouses w ON ')).toEqual([
      'w.region = s.region AND w.code = s.code',
    ])
  })

  it('offers it for each table it can join to, and nothing for tables no key joins', () => {
    expect(labels('SELECT * FROM orders o JOIN products p ON p.id = 1 JOIN order_items i ON ')).toEqual([
      'i.order_id = o.id',
      'i.product_id = p.id',
    ])
    expect(labels('SELECT * FROM products p JOIN customers c ON ')).toBeUndefined()
    expect(labels('SELECT * FROM orders o WHERE o.id IN (1) ON ')).toBeUndefined()
  })
})

describe('completing GROUP BY', () => {
  it('offers what the select list shows that is not added up', () => {
    const sql = 'SELECT o.status, c.country AS land, COUNT(*) n, SUM(o.total) FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY '
    expect(labels(sql)).toEqual(['o.status, c.country', 'o.status', 'c.country'])
    expect(first(sql)).toBe('o.status, c.country')
  })

  it('leaves out what is grouped already, however it is written', () => {
    const select = 'SELECT o.status, DATE(o.placed_at) day, COUNT(*) FROM orders o GROUP BY '
    expect(labels(`${select}\`o\`.\`STATUS\`, `)).toEqual(['DATE(o.placed_at)'])
    expect(labels(`${select}day, `)).toEqual(['o.status'])
    expect(labels(`${select}o.status, DATE(o.placed_at), `)).toBeUndefined()
  })

  it('offers nothing for a query that adds nothing up, or past the GROUP BY list', () => {
    expect(labels('SELECT status, total FROM orders GROUP BY ')).toBeUndefined()
    expect(labels('SELECT status, COUNT(*) FROM orders GROUP BY status ORDER BY ')).toBeUndefined()
    expect(labels('SELECT status, COUNT(*) FROM orders GROUP BY status HAVING COUNT(*) > 1 AND x IN (1, ')).toBeUndefined()
  })

  it('takes a product for what it is, not for a star', () => {
    expect(labels('SELECT price * quantity, country, SUM(tax) FROM items GROUP BY ')).toEqual([
      'price * quantity, country',
      'price * quantity',
      'country',
    ])
  })

  it('leaves out stars, values that never change and window functions', () => {
    expect(
      labels("SELECT 'x', 1, o.*, status, MAX(total) OVER (PARTITION BY status), COUNT(*) FROM orders o GROUP BY "),
    ).toEqual(['status'])
  })

  it('reads the select list of the query the cursor is in', () => {
    expect(
      labels('SELECT * FROM customers WHERE id IN (SELECT customer_id FROM orders GROUP BY customer_id, status HAVING 1) AND country IN (SELECT country, COUNT(*) FROM customers GROUP BY '),
    ).toEqual(['country'])
  })
})

describe('names', () => {
  it('quotes only what has to be', () => {
    expect(sqlName('orders')).toBe('orders')
    expect(sqlName('order')).toBe('`order`')
    expect(sqlName('stock items')).toBe('`stock items`')
    expect(sqlName('it`s')).toBe('`it``s`')
    expect(sqlName('2024')).toBe('`2024`')
  })

  it('makes an alias of the first letter of each word, free of the names taken', () => {
    expect(aliasFor('customers', [])).toBe('c')
    expect(aliasFor('order_items', [])).toBe('oi')
    expect(aliasFor('OrderItems', [])).toBe('oi')
    expect(aliasFor('customers', ['C', 'c2'])).toBe('c3')
    // `on` is a reserved word, and cannot be an alias.
    expect(aliasFor('object_numbers', [])).toBe('on2')
    expect(aliasFor('2024_sales', [])).toBe('t2s')
  })

  it('finds the databases a statement names tables in', () => {
    expect(databasesNamed('SELECT * FROM shop.orders o JOIN `billing`.invoices i ON 1 JOIN customers')).toEqual([
      'shop',
      'billing',
    ])
  })
})
