import { describe, expect, it } from 'vitest'
import type { ProgramKind } from '@shared/driver'
import { foundCount, foundKey, matchAt, nodeKey, searchTree, treeOrder, type SearchedConnection } from './find-in-tree'

const ready = (...names: string[]) => ({
  status: 'ready' as const,
  tables: names.map((name) => ({ name })),
  programs: [] as { kind: ProgramKind; name: string }[],
})

const shop: SearchedConnection = {
  id: 'dev',
  live: {
    status: 'connected',
    databases: ['sys', 'shop', 'archive', 'mysql', 'billing'],
    schemas: {
      shop: ready('customers', 'order_items', 'orders', 'products'),
      archive: ready('old_orders', 'old_customers'),
      mysql: ready('user', 'db'),
    },
  },
}

describe('searching the tree', () => {
  it('finds tables by any part of their name, case ignored', () => {
    const found = searchTree([shop], 'ORDER')
    expect(found.items).toEqual([
      { connectionId: 'dev', database: 'archive', kind: 'table', name: 'old_orders' },
      { connectionId: 'dev', database: 'shop', kind: 'table', name: 'order_items' },
      { connectionId: 'dev', database: 'shop', kind: 'table', name: 'orders' },
    ])
    expect([...found.connections.get('dev')!.databases.keys()]).toEqual(['archive', 'shop'])
  })

  it('keeps a database whose own name holds the text, with no tables of its own found', () => {
    const found = searchTree([shop], 'bill')
    expect(found.connections.get('dev')!.databases.get('billing')).toEqual({ named: true, tables: [], programs: [] })
    expect(found.items).toEqual([])
  })

  it('says which databases were not searched because their tables have not been read', () => {
    const found = searchTree([shop], 'zzz')
    // `billing` has not been read. `sys` has not either, but it is the server's own.
    expect(found.connections.get('dev')).toEqual({ databases: new Map(), unread: ['billing'], reading: [] })
  })

  it('searches the server’s own databases once they are read', () => {
    expect(searchTree([shop], 'user').items).toEqual([{ connectionId: 'dev', database: 'mysql', kind: 'table', name: 'user' }])
  })

  it('searches the tables a database had while it is read again', () => {
    const rereading: SearchedConnection = {
      id: 'dev',
      live: { status: 'connected', databases: ['shop'], schemas: { shop: { ...ready('orders'), status: 'loading' } } },
    }
    const found = searchTree([rereading], 'ord')
    expect(found.items).toHaveLength(1)
    expect(found.connections.get('dev')).toMatchObject({ unread: ['shop'], reading: ['shop'] })
  })

  it('leaves out connections that are not open', () => {
    expect(searchTree([{ id: 'prod' }, { ...shop, id: 'gone', live: { ...shop.live!, status: 'failed' } }], 'orders')).toEqual({
      connections: new Map(),
      items: [],
    })
  })

  it('finds procedures, functions, triggers and events after the tables, group by group', () => {
    const coded: SearchedConnection = {
      id: 'dev',
      live: {
        status: 'connected',
        databases: ['shop'],
        schemas: {
          shop: {
            ...ready('orders', 'customers'),
            // As the driver gives them: by name, whatever their kind.
            programs: [
              { kind: 'event', name: 'close_orders' },
              { kind: 'function', name: 'order_total' },
              { kind: 'procedure', name: 'customer_orders' },
              { kind: 'trigger', name: 'orders_audit' },
              { kind: 'procedure', name: 'refund' },
            ],
          },
        },
      },
    }
    const found = searchTree([coded], 'order')
    expect(found.items.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      'table orders',
      'procedure customer_orders',
      'function order_total',
      'trigger orders_audit',
      'event close_orders',
    ])
    expect(found.connections.get('dev')!.databases.get('shop')).toEqual({
      named: false,
      tables: ['orders'],
      programs: [
        { kind: 'procedure', name: 'customer_orders' },
        { kind: 'function', name: 'order_total' },
        { kind: 'trigger', name: 'orders_audit' },
        { kind: 'event', name: 'close_orders' },
      ],
    })
    expect(foundKey(found.items[1])).toBe(nodeKey.program('dev', 'shop', 'procedure', 'customer_orders'))
    expect(foundKey(found.items[0])).toBe(nodeKey.table('dev', 'shop', 'orders'))
    expect(foundCount(found.items)).toBe('1 table, 1 procedure, 1 function, 1 trigger and 1 event')
  })

  it('counts what it found in words', () => {
    const at = { connectionId: 'dev', database: 'shop' }
    expect(foundCount([])).toBe('')
    expect(foundCount([{ ...at, kind: 'table', name: 'a' }])).toBe('1 table')
    expect(
      foundCount([
        { ...at, kind: 'table', name: 'a' },
        { ...at, kind: 'table', name: 'b' },
        { ...at, kind: 'procedure', name: 'c' },
      ]),
    ).toBe('2 tables and 1 procedure')
  })

  it('finds nothing for no text', () => {
    expect(searchTree([shop], '  ').items).toEqual([])
    expect(matchAt('orders', '')).toBe(-1)
  })
})

describe('the order of databases in the tree', () => {
  it('puts the server’s own last and the rest by name', () => {
    expect(treeOrder(['sys', 'shop', 'archive', 'mysql'])).toEqual(['archive', 'shop', 'mysql', 'sys'])
  })
})

describe('the keys of rows in the tree', () => {
  it('keeps names with colons apart', () => {
    expect(nodeKey.table('dev', 'db:archive', 'invoices')).not.toBe(nodeKey.table('dev', 'db', 'archive:invoices'))
    expect(nodeKey.database('dev', 'a')).not.toBe(nodeKey.table('dev', 'a', ''))
  })

  it('keeps a procedure and a function of the same name apart, and both apart from a table', () => {
    const keys = [
      nodeKey.program('dev', 'shop', 'procedure', 'totals'),
      nodeKey.program('dev', 'shop', 'function', 'totals'),
      nodeKey.table('dev', 'shop', 'totals'),
      nodeKey.group('dev', 'shop', 'procedure'),
    ]
    expect(new Set(keys).size).toBe(4)
  })
})
