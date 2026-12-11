import { describe, expect, it } from 'vitest'
import { matchAt, nodeKey, searchTree, treeOrder, type SearchedConnection } from './find-in-tree'

const ready = (...names: string[]) => ({ status: 'ready' as const, tables: names.map((name) => ({ name })) })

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
    expect(found.tables).toEqual([
      { connectionId: 'dev', database: 'archive', table: 'old_orders' },
      { connectionId: 'dev', database: 'shop', table: 'order_items' },
      { connectionId: 'dev', database: 'shop', table: 'orders' },
    ])
    expect([...found.connections.get('dev')!.databases.keys()]).toEqual(['archive', 'shop'])
  })

  it('keeps a database whose own name holds the text, with no tables of its own found', () => {
    const found = searchTree([shop], 'bill')
    expect(found.connections.get('dev')!.databases.get('billing')).toEqual({ named: true, tables: [] })
    expect(found.tables).toEqual([])
  })

  it('says which databases were not searched because their tables have not been read', () => {
    const found = searchTree([shop], 'zzz')
    // `billing` has not been read. `sys` has not either, but it is the server's own.
    expect(found.connections.get('dev')).toEqual({ databases: new Map(), unread: ['billing'], reading: [] })
  })

  it('searches the server’s own databases once they are read', () => {
    expect(searchTree([shop], 'user').tables).toEqual([{ connectionId: 'dev', database: 'mysql', table: 'user' }])
  })

  it('searches the tables a database had while it is read again', () => {
    const rereading: SearchedConnection = {
      id: 'dev',
      live: { status: 'connected', databases: ['shop'], schemas: { shop: { ...ready('orders'), status: 'loading' } } },
    }
    const found = searchTree([rereading], 'ord')
    expect(found.tables).toHaveLength(1)
    expect(found.connections.get('dev')).toMatchObject({ unread: ['shop'], reading: ['shop'] })
  })

  it('leaves out connections that are not open', () => {
    expect(searchTree([{ id: 'prod' }, { ...shop, id: 'gone', live: { ...shop.live!, status: 'failed' } }], 'orders')).toEqual({
      connections: new Map(),
      tables: [],
    })
  })

  it('finds nothing for no text', () => {
    expect(searchTree([shop], '  ').tables).toEqual([])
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
})
