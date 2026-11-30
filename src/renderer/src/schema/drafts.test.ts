import { describe, expect, it } from 'vitest'
import { DRIVER_INFO, type TableDefinition } from '@shared/driver'
import {
  definitionOf,
  draftOf,
  inPrimaryKey,
  moveColumn,
  newColumn,
  newTableDraft,
  partLabel,
  removeColumn,
  togglePrimaryKey,
  type TableDraft,
} from './drafts'

const hints = DRIVER_INFO.mysql.design

const ORDERS: TableDefinition = {
  name: 'orders',
  comment: 'what was bought',
  columns: [
    { name: 'id', was: 'id', type: 'int unsigned', nullable: false, default: null, autoIncrement: true, comment: '', extra: '' },
    { name: 'customer_id', was: 'customer_id', type: 'int unsigned', nullable: false, default: null, autoIncrement: false, comment: '', extra: '' },
    { name: 'status', was: 'status', type: 'varchar(20)', nullable: false, default: "'new'", autoIncrement: false, comment: 'where it is', extra: 'COLLATE utf8mb4_bin' },
    { name: 'note', was: 'note', type: 'text', nullable: true, default: null, autoIncrement: false, comment: '', extra: '' },
  ],
  indexes: [
    { name: '', was: 'PRIMARY', kind: 'primary', parts: [{ column: 'id' }], extra: '' },
    { name: 'by_customer', was: 'by_customer', kind: 'index', parts: [{ column: 'customer_id' }, { column: 'status', length: 5, descending: true }], extra: 'USING BTREE' },
    { name: 'by_status', was: 'by_status', kind: 'unique', parts: [{ column: 'status' }], extra: '' },
    { name: 'by_note', was: 'by_note', kind: 'index', parts: [{ expression: 'lower(`note`)' }], extra: '' },
  ],
  foreignKeys: [
    {
      name: 'orders_customer',
      was: 'orders_customer',
      columns: ['customer_id'],
      references: { database: 'shop', table: 'customers', columns: ['id'] },
      onDelete: 'CASCADE',
      onUpdate: 'NO ACTION',
    },
  ],
}

const columnId = (draft: TableDraft, name: string) => draft.columns.find((column) => column.name === name)!.id

describe('a table while it is edited', () => {
  it('comes back as it was when nothing is changed', () => {
    expect(definitionOf(draftOf(ORDERS))).toEqual(ORDERS)
  })

  it('follows a column by its number, whatever it is called', () => {
    const draft = draftOf(ORDERS)
    draft.columns[1].name = '  buyer_id '
    draft.columns[2].name = 'state'
    const after = definitionOf(draft)
    expect(after.columns.map((column) => [column.name, column.was])).toEqual([
      ['id', 'id'],
      ['buyer_id', 'customer_id'],
      ['state', 'status'],
      ['note', 'note'],
    ])
    expect(after.indexes[1].parts).toEqual([{ column: 'buyer_id' }, { column: 'state', length: 5, descending: true }])
    expect(after.indexes[2].parts).toEqual([{ column: 'state' }])
    expect(after.foreignKeys[0].columns).toEqual(['buyer_id'])
  })

  it('takes an empty default for none, and keeps one that is typed', () => {
    const draft = draftOf(ORDERS)
    expect(draft.columns.map((column) => column.default)).toEqual(['', '', "'new'", ''])
    draft.columns[3].default = '  '
    draft.columns[1].default = ' 0 '
    expect(definitionOf(draft).columns.map((column) => column.default)).toEqual([null, '0', "'new'", null])
  })

  it('marks a column the table has instead of removing it, and takes the mark off again', () => {
    const start = draftOf(ORDERS)
    const marked = removeColumn(start, columnId(start, 'status'))
    expect(marked.columns.map((column) => [column.name, column.dropped])).toEqual([
      ['id', false],
      ['customer_id', false],
      ['status', true],
      ['note', false],
    ])
    const after = definitionOf(marked)
    expect(after.columns.map((column) => column.name)).toEqual(['id', 'customer_id', 'note'])
    // An index loses the column, and the one that had no other is left out: the server drops it with the column.
    expect(after.indexes.map((index) => [index.was, index.parts])).toEqual([
      ['PRIMARY', [{ column: 'id' }]],
      ['by_customer', [{ column: 'customer_id' }]],
      ['by_note', [{ expression: 'lower(`note`)' }]],
    ])
    expect(definitionOf(removeColumn(marked, columnId(marked, 'status')))).toEqual(ORDERS)
  })

  it('leaves out a foreign key whose only column is dropped', () => {
    const start = draftOf(ORDERS)
    const after = definitionOf(removeColumn(start, columnId(start, 'customer_id')))
    expect(after.foreignKeys).toEqual([])
    expect(after.indexes.find((index) => index.was === 'by_customer')!.parts).toEqual([{ column: 'status', length: 5, descending: true }])
  })

  it('removes a new column outright, with every mention of it', () => {
    let draft = draftOf(ORDERS)
    const added = { ...newColumn('int'), name: 'tenant' }
    draft = {
      ...draft,
      columns: [...draft.columns, added],
      indexes: [
        ...draft.indexes.map((index) => (index.name === 'by_customer' ? { ...index, parts: [...index.parts, { column: added.id }] } : index)),
        { id: -1, name: 'by_tenant', kind: 'index', parts: [{ column: added.id }], extra: '', dropped: false },
        { id: -2, name: 'empty', kind: 'index', parts: [], extra: '', dropped: false },
      ],
      foreignKeys: [
        { id: -3, name: 'fk', columns: [columnId(draft, 'id'), added.id], database: 'shop', table: 'tenants', referenced: ['a', 'b'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', dropped: false },
      ],
    }
    const without = removeColumn(draft, added.id)
    expect(without.columns.map((column) => column.name)).toEqual(['id', 'customer_id', 'status', 'note'])
    // The new index that was only that column goes. One that was empty anyway, and the ones the table has, stay.
    expect(without.indexes.map((index) => index.name)).toEqual(['', 'by_customer', 'by_status', 'by_note', 'empty'])
    expect(without.indexes[1].parts).toHaveLength(2)
    // And in a foreign key, the column it pointed at goes with it.
    expect(without.foreignKeys[0]).toMatchObject({ columns: [columnId(draft, 'id')], referenced: ['a'] })
  })

  it('leaves a new index with no columns in, for the driver to say what is missing', () => {
    const draft = draftOf(ORDERS)
    draft.indexes.push({ id: -1, name: 'later', kind: 'index', parts: [], extra: '', dropped: false })
    expect(definitionOf(draft).indexes.at(-1)).toEqual({ name: 'later', kind: 'index', parts: [], extra: '' })
    // And one the table has, emptied by hand, stays too: that is not the same as dropping its column.
    draft.indexes[2].parts = []
    expect(definitionOf(draft).indexes[2]).toMatchObject({ was: 'by_status', parts: [] })
  })

  it('leaves out what is marked to be dropped', () => {
    const draft = draftOf(ORDERS)
    draft.indexes[1].dropped = true
    draft.foreignKeys[0].dropped = true
    const after = definitionOf(draft)
    expect(after.indexes.map((index) => index.was)).toEqual(['PRIMARY', 'by_status', 'by_note'])
    expect(after.foreignKeys).toEqual([])
  })

  it('moves a column past its neighbour, and not past the ends', () => {
    const draft = draftOf(ORDERS)
    const names = (each: TableDraft) => each.columns.map((column) => column.name)
    expect(names(moveColumn(draft, columnId(draft, 'note'), -1))).toEqual(['id', 'customer_id', 'note', 'status'])
    expect(names(moveColumn(draft, columnId(draft, 'id'), 1))).toEqual(['customer_id', 'id', 'status', 'note'])
    expect(moveColumn(draft, columnId(draft, 'id'), -1)).toBe(draft)
    expect(moveColumn(draft, columnId(draft, 'note'), 1)).toBe(draft)
  })

  it('names the parts of an index as they read', () => {
    const draft = draftOf(ORDERS)
    expect(draft.indexes[1].parts.map((part) => partLabel(part, draft.columns))).toEqual(['customer_id', 'status(5) ↓'])
    expect(partLabel(draft.indexes[3].parts[0], draft.columns)).toBe('(lower(`note`))')
    draft.columns[1].name = ' '
    expect(partLabel(draft.indexes[1].parts[0], draft.columns)).toBe('unnamed')
  })
})

describe('the primary key', () => {
  it('takes a column in and lets it go', () => {
    let draft = draftOf(ORDERS)
    const customer = columnId(draft, 'customer_id')
    expect(inPrimaryKey(draft, columnId(draft, 'id'))).toBe(true)
    expect(inPrimaryKey(draft, customer)).toBe(false)
    draft = togglePrimaryKey(draft, customer)
    expect(definitionOf(draft).indexes[0]).toMatchObject({ kind: 'primary', was: 'PRIMARY', parts: [{ column: 'id' }, { column: 'customer_id' }] })
    draft = togglePrimaryKey(draft, customer)
    expect(definitionOf(draft).indexes[0].parts).toEqual([{ column: 'id' }])
  })

  it('is marked to be dropped when its last column goes, and picked up again', () => {
    let draft = draftOf(ORDERS)
    draft = togglePrimaryKey(draft, columnId(draft, 'id'))
    expect(draft.indexes[0]).toMatchObject({ kind: 'primary', dropped: true })
    expect(definitionOf(draft).indexes.some((index) => index.kind === 'primary')).toBe(false)
    expect(inPrimaryKey(draft, columnId(draft, 'id'))).toBe(false)

    draft = togglePrimaryKey(draft, columnId(draft, 'status'))
    // The same key, with what it said beyond its columns, and not a second one.
    expect(draft.indexes.filter((index) => index.kind === 'primary')).toHaveLength(1)
    expect(definitionOf(draft).indexes[0]).toEqual({ name: '', was: 'PRIMARY', kind: 'primary', parts: [{ column: 'status' }], extra: '' })
  })

  it('is made when a table has none, and removed again when it was only just made', () => {
    let draft = draftOf({ ...ORDERS, indexes: ORDERS.indexes.slice(1) })
    const id = columnId(draft, 'id')
    draft = togglePrimaryKey(draft, id)
    expect(definitionOf(draft).indexes[0]).toEqual({ name: '', kind: 'primary', parts: [{ column: 'id' }], extra: '' })
    draft = togglePrimaryKey(draft, id)
    expect(draft.indexes.some((index) => index.kind === 'primary')).toBe(false)
  })
})

describe('a new table', () => {
  it('starts with a numbered column as its primary key', () => {
    const draft = newTableDraft(hints)
    expect(definitionOf({ ...draft, name: 'returns' })).toEqual({
      name: 'returns',
      comment: '',
      columns: [{ name: 'id', type: hints.keyType, nullable: false, default: null, autoIncrement: true, comment: '', extra: '' }],
      indexes: [{ name: '', kind: 'primary', parts: [{ column: 'id' }], extra: '' }],
      foreignKeys: [],
    })
  })

  it('gives every new column a number of its own', () => {
    const one = newColumn(hints.columnType)
    const two = newColumn(hints.columnType)
    expect(one.id).not.toBe(two.id)
    expect(one).toMatchObject({ name: '', type: hints.columnType, nullable: true, default: '', dropped: false })
    expect('was' in one).toBe(false)
  })
})
