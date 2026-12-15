/** How statements are written. These need no server; `mysql.test.ts` runs the same statements against one. */
import { describe, expect, it } from 'vitest'
import type { CellValue, EditRequest, ResultColumn } from '@shared/driver'
import {
  andCondition,
  carriesPassword,
  changedView,
  changesEveryRow,
  columnTest,
  editStatements,
  fillBatchParameters,
  fillParameters,
  givesNameAway,
  importLiteral,
  importStatements,
  isEditStatement,
  isInsert,
  isQuery,
  locksRows,
  lineCommentStart,
  literal,
  pagedQuery,
  parameterNames,
  parameterPlaces,
  quoteIdentifier,
  quoteString,
  readOnlyRefusal,
  rowsAsSql,
  tableQuery,
  tokenize,
  writesFile,
} from './sql'

const usual = { backslashEscapes: true }
const literalBackslash = { backslashEscapes: false }

function column(name: string, kind: ResultColumn['kind'], dbType: string, stored = name): ResultColumn {
  return {
    name,
    kind,
    dbType,
    primaryKey: false,
    nullable: true,
    source: { database: 'shop', table: 'items', column: stored },
  }
}

const id = column('id', 'number', 'BIGINT UNSIGNED')
const title = column('title', 'text', 'VARCHAR')
const price = column('price', 'number', 'DECIMAL')

describe('names', () => {
  it('doubles a backtick inside a name', () => {
    expect(quoteIdentifier('order')).toBe('`order`')
    expect(quoteIdentifier('we`ird')).toBe('`we``ird`')
  })

  it('names a table in full', () => {
    expect(tableQuery({ database: 'my db', table: 'we`ird' })).toBe('SELECT * FROM `my db`.`we``ird`')
  })
})

describe('text', () => {
  it('doubles quotes and backslashes', () => {
    expect(quoteString("it's", usual)).toBe("'it''s'")
    expect(quoteString('C:\\temp', usual)).toBe("'C:\\\\temp'")
    expect(quoteString('{"a": "say \\"hi\\""}', usual)).toBe('\'{"a": "say \\\\"hi\\\\""}\'')
  })

  it('leaves a backslash alone when the session treats it as an ordinary character', () => {
    expect(quoteString('C:\\temp', literalBackslash)).toBe("'C:\\temp'")
    expect(quoteString("it's", literalBackslash)).toBe("'it''s'")
  })

  it('keeps line breaks and tabs as typed', () => {
    expect(quoteString('one\n\ttwo', usual)).toBe("'one\n\ttwo'")
  })

  it('writes an empty string and NULL differently', () => {
    expect(literal('', title, usual)).toBe("''")
    expect(literal(null, title, usual)).toBe('NULL')
  })
})

describe('numbers', () => {
  it('writes them bare, with every digit', () => {
    expect(literal('9007199254740993', id, usual)).toBe('9007199254740993')
    expect(literal('12345678901234.5678', price, usual)).toBe('12345678901234.5678')
    expect(literal(' -0.50 ', price, usual)).toBe('-0.50')
    expect(literal(42, id, usual)).toBe('42')
  })

  it('refuses text for a number column instead of letting the server guess', () => {
    expect(() => literal('twelve', price, usual)).toThrow(/“twelve” is not a number/)
    expect(() => literal('', price, usual)).toThrow(/is not a number/)
    expect(() => literal('1; DROP TABLE items', id, usual)).toThrow(/is not a number/)
  })

  it('quotes digits that belong to a text column', () => {
    expect(literal('007', title, usual)).toBe("'007'")
  })
})

describe('binary values', () => {
  const token = column('token', 'binary', 'BINARY')

  it('writes one that was loaded whole as hex', () => {
    expect(literal({ type: 'binary', bytes: 4, preview: 'deadbeef' }, token, usual)).toBe("X'DEADBEEF'")
  })

  it('refuses one that was only loaded in part', () => {
    expect(() => literal({ type: 'binary', bytes: 64, preview: 'deadbeef' }, token, usual)).toThrow(
      /longer than was loaded/,
    )
  })

  it('refuses anything that is not hex', () => {
    expect(() => literal({ type: 'binary', bytes: 4, preview: "00' OR '" }, token, usual)).toThrow(
      /cannot be written/,
    )
  })
})

describe('statements for staged changes', () => {
  const request = (changes: EditRequest['changes'], over: Partial<EditRequest['editing']> = {}): EditRequest => ({
    columns: [id, title, price],
    editing: {
      table: { database: 'shop', table: 'items' },
      key: [0],
      editable: [0, 1, 2],
      nullable: [1],
      adding: { required: [2], auto: [0] },
      ...over,
    },
    changes,
  })

  it('writes one UPDATE per row, naming the row by its key', () => {
    const statements = editStatements(
      request([
        {
          kind: 'update',
          key: ['9007199254740993'],
          set: [
            { column: 1, value: "it's" },
            { column: 2, value: '9.50' },
          ],
        },
        { kind: 'update', key: [2], set: [{ column: 1, value: null }] },
      ]),
      usual,
    )
    expect(statements).toEqual([
      "UPDATE `shop`.`items` SET `title` = 'it''s', `price` = 9.50 WHERE `id` = 9007199254740993",
      'UPDATE `shop`.`items` SET `title` = NULL WHERE `id` = 2',
    ])
  })

  it('writes a DELETE for a row marked to be deleted', () => {
    expect(editStatements(request([{ kind: 'delete', key: [7] }]), usual)).toEqual([
      'DELETE FROM `shop`.`items` WHERE `id` = 7',
    ])
  })

  it('uses every column of a key made of several', () => {
    const statements = editStatements(
      request([{ kind: 'delete', key: [7, 'a b'] }], { key: [0, 1] }),
      usual,
    )
    expect(statements).toEqual(["DELETE FROM `shop`.`items` WHERE `id` = 7 AND `title` = 'a b'"])
  })

  it('uses the name a column has in the table, not the one the query gave it', () => {
    const renamed: EditRequest = {
      columns: [id, column('label', 'text', 'VARCHAR', 'title')],
      editing: { table: { database: 'shop', table: 'items' }, key: [0], editable: [1], nullable: [] },
      changes: [{ kind: 'update', key: [1], set: [{ column: 1, value: 'x' }] }],
    }
    expect(editStatements(renamed, usual)).toEqual(["UPDATE `shop`.`items` SET `title` = 'x' WHERE `id` = 1"])
  })

  it('refuses a row it could not find again', () => {
    expect(() => editStatements(request([{ kind: 'delete', key: [null] }]), usual)).toThrow(/is NULL/)
    expect(() => editStatements(request([{ kind: 'delete', key: [] }]), usual)).toThrow(/which row/)
  })

  it('refuses two changes to the same row', () => {
    const twice = request([
      { kind: 'update', key: [1], set: [{ column: 1, value: 'first' }] },
      { kind: 'update', key: [1], set: [{ column: 1, value: 'second' }] },
    ])
    expect(() => editStatements(twice, usual)).toThrow(/same row of `items`/)
  })

  it('writes an INSERT that names only the columns that were given a value', () => {
    const statements = editStatements(
      request([
        {
          kind: 'insert',
          set: [
            { column: 1, value: "it's" },
            { column: 2, value: '9.50' },
          ],
        },
        { kind: 'insert', set: [{ column: 0, value: '9007199254740993' }, { column: 1, value: null }] },
      ]),
      usual,
    )
    expect(statements).toEqual([
      "INSERT INTO `shop`.`items` (`title`, `price`) VALUES ('it''s', 9.50)",
      'INSERT INTO `shop`.`items` (`id`, `title`) VALUES (9007199254740993, NULL)',
    ])
  })

  it('writes a row that was given no values at all, which takes every default', () => {
    expect(editStatements(request([{ kind: 'insert', set: [] }]), usual)).toEqual([
      'INSERT INTO `shop`.`items` () VALUES ()',
    ])
  })

  it('keeps the order the changes were given in', () => {
    const statements = editStatements(
      request([
        { kind: 'delete', key: [7] },
        { kind: 'insert', set: [{ column: 1, value: 'new' }] },
      ]),
      usual,
    )
    expect(statements.map((statement) => statement.split(' ')[0])).toEqual(['DELETE', 'INSERT'])
  })

  it('refuses a new row the result does not allow', () => {
    const add = (column: number, value: string | null): EditRequest['changes'] => [
      { kind: 'insert', set: [{ column, value }] },
    ]
    expect(() => editStatements(request(add(2, '1'), { editable: [1] }), usual)).toThrow(/`price` cannot be changed/)
    expect(() => editStatements(request(add(2, null)), usual)).toThrow(/`price` does not accept NULL/)
    expect(() => editStatements(request(add(2, 'cheap')), usual)).toThrow(/is not a number/)
    expect(() =>
      editStatements(
        request(
          [
            {
              kind: 'insert',
              set: [
                { column: 1, value: 'a' },
                { column: 1, value: 'b' },
              ],
            },
          ],
        ),
        usual,
      ),
    ).toThrow(/`title` is given a value twice/)
    // A result that cannot add rows says why, and the driver holds to it.
    const closed = { adding: undefined, cannotAdd: 'To add rows here, add `sku` to the query.' }
    expect(() => editStatements(request(add(1, 'x'), closed), usual)).toThrow(/add `sku` to the query/)
  })

  it('refuses a change the result does not allow', () => {
    const change = (column: number, value: string | null): EditRequest['changes'] => [
      { kind: 'update', key: [1], set: [{ column, value }] },
    ]
    expect(() => editStatements(request(change(2, '1'), { editable: [1] }), usual)).toThrow(/`price` cannot be changed/)
    expect(() => editStatements(request(change(2, null)), usual)).toThrow(/`price` does not accept NULL/)
    expect(() => editStatements(request(change(2, 'cheap')), usual)).toThrow(/is not a number/)
  })
})

describe('the statement that opens a table', () => {
  const items = { database: 'shop', table: 'items' }

  it('reads the table under its own name, with nothing added when there is no view', () => {
    expect(tableQuery(items)).toBe('SELECT * FROM `shop`.`items`')
    expect(tableQuery(items, { where: '  ', orderBy: '' })).toBe('SELECT * FROM `shop`.`items`')
  })

  it('puts each part of a view on a line of its own', () => {
    expect(tableQuery(items, { where: "title LIKE 'a%'", orderBy: 'price DESC, id' })).toBe(
      "SELECT * FROM `shop`.`items`\nWHERE title LIKE 'a%'\nORDER BY price DESC, id",
    )
    expect(tableQuery(items, { where: '', orderBy: 'id' })).toBe('SELECT * FROM `shop`.`items`\nORDER BY id')
  })

  it('keeps a comment typed after a condition from swallowing the order', () => {
    const statement = tableQuery(items, { where: 'price > 5 -- the dear ones', orderBy: 'id' })
    expect(statement.split('\n')).toEqual(['SELECT * FROM `shop`.`items`', 'WHERE price > 5 -- the dear ones', 'ORDER BY id'])
  })

  it('drops a semicolon typed out of habit', () => {
    expect(tableQuery(items, { where: 'price > 5; ', orderBy: 'id;' })).toBe(
      'SELECT * FROM `shop`.`items`\nWHERE price > 5\nORDER BY id',
    )
  })

  it('orders rows that sort alike by a unique key, so they come in one order every time', () => {
    expect(tableQuery(items, { where: '', orderBy: '`price` DESC' }, ['id'])).toBe(
      'SELECT * FROM `shop`.`items`\nORDER BY `price` DESC, `id`',
    )
    expect(tableQuery(items, { where: '', orderBy: 'price -- dear last' }, ['shop', 'line'])).toBe(
      'SELECT * FROM `shop`.`items`\nORDER BY price -- dear last\n, `shop`, `line`',
    )
    // Not when the order names the key already, nor when there is no order.
    expect(tableQuery(items, { where: '', orderBy: 'price, ID DESC' }, ['id'])).toBe(
      'SELECT * FROM `shop`.`items`\nORDER BY price, ID DESC',
    )
    expect(tableQuery(items, { where: '', orderBy: '' }, ['id'])).toBe('SELECT * FROM `shop`.`items`')
    expect(tableQuery(items, { where: '', orderBy: 'LENGTH(id)' }, ['id'])).toBe(
      'SELECT * FROM `shop`.`items`\nORDER BY LENGTH(id), `id`',
    )
  })
})

describe('a condition written from a cell', () => {
  const required: ResultColumn = { ...title, nullable: false }

  it('compares numbers bare and text quoted', () => {
    expect(columnTest(id, '9007199254740993', false, usual)).toBe('`id` = 9007199254740993')
    expect(columnTest(price, '9.50', false, usual)).toBe('`price` = 9.50')
    expect(columnTest(title, "it's", false, usual)).toBe("`title` = 'it''s'")
    expect(columnTest(title, 'C:\\temp', false, literalBackslash)).toBe("`title` = 'C:\\temp'")
  })

  it('uses the name the column has in the table', () => {
    expect(columnTest(column('label', 'text', 'VARCHAR', 'title'), 'x', false, usual)).toBe("`title` = 'x'")
  })

  it('asks for NULL with IS, never with =', () => {
    expect(columnTest(title, null, false, usual)).toBe('`title` IS NULL')
    expect(columnTest(title, null, true, usual)).toBe('`title` IS NOT NULL')
  })

  it('keeps the rows that hold NULL when a value is excluded', () => {
    expect(columnTest(title, 'x', true, usual)).toBe("(`title` <> 'x' OR `title` IS NULL)")
    expect(columnTest(required, 'x', true, usual)).toBe("`title` <> 'x'")
  })

  it('reads the value as JSON for a JSON column', () => {
    const tags = column('tags', 'json', 'JSON')
    expect(columnTest(tags, '["a", "b"]', false, usual)).toBe('`tags` = CAST(\'["a", "b"]\' AS JSON)')
  })

  it('refuses what a row cannot be found by', () => {
    expect(() => columnTest(column('weight', 'number', 'FLOAT'), 1.1, false, usual)).toThrow(/approximate numbers/)
    expect(() => columnTest(column('weight', 'number', 'DOUBLE'), '1.1', true, usual)).toThrow(/approximate numbers/)
    expect(() => columnTest({ ...title, source: undefined }, 'x', false, usual)).toThrow(/not stored in the table/)
    expect(() => columnTest(price, 'cheap', false, usual)).toThrow(/is not a number/)
    expect(() =>
      columnTest(column('token', 'binary', 'BINARY'), { type: 'binary', bytes: 64, preview: 'ab' }, false, usual),
    ).toThrow(/longer than was loaded/)
  })
})

describe('rows written out as INSERT statements', () => {
  const insert = (columns: ResultColumn[], rows: CellValue[][]) => rowsAsSql({ kind: 'insert', columns, rows })

  it('writes one statement for each row, into the table the columns are stored in', () => {
    expect(
      insert(
        [id, title, price],
        [
          [1, "it's", '9.50'],
          ['9007199254740993', null, '12345678901234.5678'],
        ],
      ),
    ).toBe(
      "INSERT INTO `shop`.`items` (`id`, `title`, `price`) VALUES (1, 'it''s', 9.50);\n" +
        'INSERT INTO `shop`.`items` (`id`, `title`, `price`) VALUES (9007199254740993, NULL, 12345678901234.5678);',
    )
  })

  it('names the columns as the table does, whatever the query called them', () => {
    expect(insert([column('label', 'text', 'VARCHAR', 'title')], [['x']])).toBe(
      "INSERT INTO `shop`.`items` (`title`) VALUES ('x');",
    )
  })

  it('writes text so that it reads the same whether or not a session takes a backslash as an escape', () => {
    // Doubled, a quote reads the same either way.
    expect(insert([title], [["it's\nnext"]])).toBe("INSERT INTO `shop`.`items` (`title`) VALUES ('it''s\nnext');")
    // A backslash does not, so text that holds one is written as hex. "C:\" is 43 3A 5C, and é is C3 A9 in UTF-8.
    expect(insert([title], [['C:\\é']])).toBe("INSERT INTO `shop`.`items` (`title`) VALUES (_utf8mb4 X'433A5CC3A9');")
    expect(insert([title], [['a\0b']])).toBe("INSERT INTO `shop`.`items` (`title`) VALUES (_utf8mb4 X'610062');")
  })

  it('writes a binary value as hex, but not one that was only loaded in part', () => {
    const token = column('token', 'binary', 'VARBINARY')
    expect(insert([token], [[{ type: 'binary', bytes: 2, preview: 'beef' }]])).toBe(
      "INSERT INTO `shop`.`items` (`token`) VALUES (X'BEEF');",
    )
    expect(() => insert([token], [[{ type: 'binary', bytes: 64, preview: 'beef' }]])).toThrow(/longer than was loaded/)
  })

  it('refuses columns that are not all stored in one table', () => {
    const elsewhere: ResultColumn = { ...title, source: { database: 'shop', table: 'other', column: 'title' } }
    const inAnotherDatabase: ResultColumn = { ...title, source: { database: 'archive', table: 'items', column: 'title' } }
    expect(() => insert([id, elsewhere], [[1, 'x']])).toThrow(/more than one table/)
    expect(() => insert([id, inAnotherDatabase], [[1, 'x']])).toThrow(/more than one table/)
    expect(() => insert([id, { ...title, source: undefined }], [[1, 'x']])).toThrow(/worked out by the query/)
  })

  it('refuses a column given twice', () => {
    expect(() => insert([id, column('again', 'number', 'BIGINT', 'id')], [[1, 1]])).toThrow(/`id` is there twice/)
  })

  it('refuses text where the column holds numbers', () => {
    expect(() => insert([price], [['cheap']])).toThrow(/is not a number/)
  })

  it('refuses to write nothing', () => {
    expect(() => insert([id], [])).toThrow(/no values/)
  })
})

describe('rows written out as a WHERE clause', () => {
  const where = (columns: ResultColumn[], rows: CellValue[][]) => rowsAsSql({ kind: 'where', columns, rows })

  it('lists the values of one column', () => {
    expect(where([id], [[3], [1], [3], ['9007199254740993']])).toBe('WHERE `id` IN (3, 1, 9007199254740993)')
    expect(where([title], [["it's"]])).toBe("WHERE `title` = 'it''s'")
  })

  it('looks for NULL with IS', () => {
    expect(where([title], [['a'], [null], ['b']])).toBe("WHERE `title` IN ('a', 'b') OR `title` IS NULL")
    expect(where([title], [[null], [null]])).toBe('WHERE `title` IS NULL')
  })

  it('wants every value of a row, and any of the rows', () => {
    expect(
      where(
        [id, title],
        [
          [1, 'a'],
          [2, null],
          [1, 'a'],
        ],
      ),
    ).toBe("WHERE (`id` = 1 AND `title` = 'a')\n   OR (`id` = 2 AND `title` IS NULL)")
    expect(where([id, title], [[1, 'a']])).toBe("WHERE `id` = 1 AND `title` = 'a'")
  })

  it('reads a JSON value as JSON', () => {
    const tags = column('tags', 'json', 'JSON')
    expect(where([tags], [['["a"]'], ['[]']])).toBe(
      'WHERE `tags` = CAST(\'["a"]\' AS JSON)\n   OR `tags` = CAST(\'[]\' AS JSON)',
    )
  })

  it('writes text with a backslash in it as hex, as INSERT statements do', () => {
    expect(where([title], [['C:\\']])).toBe("WHERE `title` = _utf8mb4 X'433A5C'")
  })

  it('names each column by its table when they come from more than one', () => {
    const orderId: ResultColumn = { ...id, table: 'o' }
    const customerName: ResultColumn = { ...title, table: 'c', source: { database: 'shop', table: 'customers', column: 'name' } }
    expect(where([orderId, customerName], [[1, 'Ann']])).toBe("WHERE `o`.`id` = 1 AND `c`.`name` = 'Ann'")
    // Two columns of one table need no table name.
    expect(where([{ ...id, table: 'o' }, { ...title, table: 'o' }], [[1, 'Ann']])).toBe(
      "WHERE `id` = 1 AND `title` = 'Ann'",
    )
  })

  it('names a column by its table when the result has columns of another, even if none of them is chosen', () => {
    // From SELECT o.id, c.id FROM orders o JOIN customers c ..., where `id` alone would be ambiguous.
    const orderId: ResultColumn = { ...id, table: 'o' }
    expect(rowsAsSql({ kind: 'where', columns: [orderId], rows: [[1], [2]], tables: ['o', 'c'] })).toBe(
      'WHERE `o`.`id` IN (1, 2)',
    )
    expect(rowsAsSql({ kind: 'where', columns: [orderId], rows: [[1]], tables: ['o'] })).toBe('WHERE `id` = 1')
  })

  it('refuses what a row cannot be found by', () => {
    expect(() => where([column('weight', 'number', 'DOUBLE')], [[1.1]])).toThrow(/approximate numbers/)
    expect(() => where([{ ...title, source: undefined }], [['x']])).toThrow(/not stored in the table/)
    expect(() =>
      where([column('token', 'binary', 'BINARY')], [[{ type: 'binary', bytes: 64, preview: 'ab' }]]),
    ).toThrow(/longer than was loaded/)
  })
})

describe('adding a condition to a filter', () => {
  const and = (where: string, condition: string) => andCondition(where, condition, usual)

  it('stands alone when there is nothing yet', () => {
    expect(and('', '`a` = 1')).toBe('`a` = 1')
    expect(and('  ; ', '`a` = 1')).toBe('`a` = 1')
  })

  it('goes after what is there', () => {
    expect(and("title LIKE 'a%'", '`a` = 1')).toBe("title LIKE 'a%' AND `a` = 1")
    expect(and('a BETWEEN 1 AND 2', '`b` = 3')).toBe('a BETWEEN 1 AND 2 AND `b` = 3')
  })

  it('brackets what is there when it holds an OR, which would otherwise change meaning', () => {
    expect(and('a = 1 OR b = 2', '`c` = 3')).toBe('(a = 1 OR b = 2) AND `c` = 3')
    expect(and('a = 1 or b = 2', '`c` = 3')).toBe('(a = 1 or b = 2) AND `c` = 3')
    expect(and('a = 1 || b = 2', '`c` = 3')).toBe('(a = 1 || b = 2) AND `c` = 3')
    expect(and('a XOR b', '`c` = 3')).toBe('(a XOR b) AND `c` = 3')
    // Not an OR, only a name that contains one.
    expect(and('floor = 1', '`c` = 3')).toBe('floor = 1 AND `c` = 3')
  })

  it('goes in before a comment at the end, which would swallow it', () => {
    expect(and('a = 1 -- for now', '`c` = 3')).toBe('a = 1 AND `c` = 3 -- for now')
    expect(and('a = 1 # for now', '`c` = 3')).toBe('a = 1 AND `c` = 3 # for now')
    expect(and('a = 1; -- for now', '`c` = 3')).toBe('a = 1 AND `c` = 3 -- for now')
    expect(and('-- everything, for now', '`c` = 3')).toBe('`c` = 3 -- everything, for now')
  })

  it('closes its bracket before that comment too', () => {
    // After the comment, the bracket would be part of it, and the statement would not parse.
    expect(and('a = 1 OR b = 2 -- note', '`c` = 3')).toBe('(a = 1 OR b = 2) AND `c` = 3 -- note')
    expect(and('a = 1 OR b = 2 #note', '`c` = 3')).toBe('(a = 1 OR b = 2) AND `c` = 3 #note')
  })

  it('leaves a comment that ends by itself where it is', () => {
    expect(and('a = 1 /* hm */', '`c` = 3')).toBe('a = 1 /* hm */ AND `c` = 3')
    expect(and('a = 1 /* -- not the end */ OR b = 2', '`c` = 3')).toBe('(a = 1 /* -- not the end */ OR b = 2) AND `c` = 3')
  })

  it('does not say the same thing twice', () => {
    expect(and('`a` = 1 AND `b` = 2', '`b` = 2')).toBe('`a` = 1 AND `b` = 2')
    expect(and('`a` = 1', '`a` = 1')).toBe('`a` = 1')
    expect(and('`a` = 1 -- note', '`a` = 1')).toBe('`a` = 1 -- note')
  })
})

describe('finding a comment that runs to the end of the line', () => {
  it('finds one where MySQL would', () => {
    expect(lineCommentStart('a = 1 -- note', usual)).toBe(6)
    expect(lineCommentStart('a = 1 --', usual)).toBe(6)
    expect(lineCommentStart('a = 1 #note', usual)).toBe(6)
    expect(lineCommentStart('a = 1', usual)).toBe(-1)
  })

  it('is not fooled by the same characters inside text, a name or a closed comment', () => {
    expect(lineCommentStart("note = 'a -- b' AND c = '#fff'", usual)).toBe(-1)
    expect(lineCommentStart('note = "a -- b"', usual)).toBe(-1)
    expect(lineCommentStart('`a#b` = 1 AND `c -- d` = 2', usual)).toBe(-1)
    expect(lineCommentStart('a = 1 /* -- # */ AND b = 2', usual)).toBe(-1)
    expect(lineCommentStart("note = 'it''s -- fine'", usual)).toBe(-1)
    // And finds the real one after them.
    expect(lineCommentStart("note = 'a -- b' -- real", usual)).toBe(16)
  })

  it('reads two minus signs with no space after them as arithmetic', () => {
    expect(lineCommentStart('a = 1 --2', usual)).toBe(-1)
  })

  it('reads a backslash the way the session does', () => {
    // With escapes, the quote after the backslash is text and the string goes on. Without, it ends there.
    expect(lineCommentStart("note = 'it\\'s -- fine'", usual)).toBe(-1)
    expect(lineCommentStart("note = 'a\\' -- note", literalBackslash)).toBe(12)
  })
})

describe('a view changed from the grid', () => {
  const view = { where: "title LIKE 'a%' ", orderBy: 'price DESC' }

  it('narrows the rows and leaves the order alone', () => {
    expect(changedView(view, { kind: 'filter', column: price, value: '9.50', exclude: false }, usual)).toEqual({
      where: "title LIKE 'a%' AND `price` = 9.50",
      orderBy: 'price DESC',
    })
  })

  it('orders by one column, replacing the order there was, and leaves the filter alone', () => {
    const sorted = (direction: 'asc' | 'desc' | null) =>
      changedView(view, { kind: 'sort', column: column('label', 'text', 'VARCHAR', 'ti`tle'), direction }, usual)
    expect(sorted('asc')).toEqual({ where: "title LIKE 'a%'", orderBy: '`ti``tle`' })
    expect(sorted('desc')).toEqual({ where: "title LIKE 'a%'", orderBy: '`ti``tle` DESC' })
    expect(sorted(null)).toEqual({ where: "title LIKE 'a%'", orderBy: '' })
  })
})

describe('telling a planned change from other statements', () => {
  it('knows the statements it writes', () => {
    const request: EditRequest = {
      columns: [id, title],
      editing: {
        table: { database: 'shop', table: 'items' },
        key: [0],
        editable: [1],
        nullable: [],
        adding: { required: [], auto: [] },
      },
      changes: [
        { kind: 'update', key: [1], set: [{ column: 1, value: 'x' }] },
        { kind: 'delete', key: [2] },
        { kind: 'insert', set: [{ column: 1, value: 'x' }] },
        { kind: 'insert', set: [] },
      ],
    }
    const statements = editStatements(request, usual)
    expect(statements.every(isEditStatement)).toBe(true)
    expect(statements.map(isInsert)).toEqual([false, false, true, true])
  })

  it('rejects statements that could do more than change a row', () => {
    expect(isEditStatement('ALTER TABLE items ADD COLUMN x INT')).toBe(false)
    expect(isEditStatement('SELECT * FROM items')).toBe(false)
    expect(isEditStatement('DROP TABLE items')).toBe(false)
    expect(isEditStatement('INSERT IGNORE INTO `items` () VALUES ()')).toBe(false)
    expect(isEditStatement('REPLACE INTO `items` () VALUES ()')).toBe(false)
  })
})

describe('taking a statement apart', () => {
  const texts = (sql: string, mode = usual) => tokenize(sql, mode).map((token) => token.text)

  it('leaves out comments and white space', () => {
    expect(texts('SELECT a, -- one\n b # two\n FROM /* three */ t')).toEqual(['SELECT', 'a', ',', 'b', 'FROM', 't'])
  })

  it('reads two minus signs with nothing after them as arithmetic', () => {
    expect(texts('SELECT 5--3')).toEqual(['SELECT', '5', '-', '-', '3'])
  })

  it('keeps what a comment for the server holds', () => {
    expect(texts('SELECT 1 /*!50000 AS people */ FROM t')).toEqual(['SELECT', '1', 'AS', 'people', 'FROM', 't'])
  })

  it('keeps only the comments a server of a given version runs', () => {
    const sql = 'SELECT 1 /*! + 2 */ /*!50000 + 3 */ /*!99999 + 4 */'
    const at = (version: number | boolean) => tokenize(sql, usual, version).map((token) => token.text)
    expect(at(false)).toEqual(['SELECT', '1'])
    expect(at(0)).toEqual(['SELECT', '1', '+', '2'])
    expect(at(80000)).toEqual(['SELECT', '1', '+', '2', '+', '3'])
    expect(at(99999)).toEqual(['SELECT', '1', '+', '2', '+', '3', '+', '4'])
  })

  it('tells the three kinds of quote apart and takes the quotes off', () => {
    expect(tokenize('`a``b` "c""d" \'e\'\'f\'', usual)).toEqual([
      { kind: 'name', text: 'a`b' },
      { kind: 'text', text: 'c"d' },
      { kind: 'string', text: "e'f" },
    ])
  })

  it('reads a backslash the way the session does', () => {
    const sql = "SELECT 'it\\'s', x"
    expect(texts(sql, usual)).toEqual(['SELECT', "it's", ',', 'x'])
    // Taken literally, the backslash ends nothing, so the string ends at the second quote.
    expect(texts(sql, literalBackslash)).toEqual(['SELECT', 'it\\', 's', ', x'])
  })
})

describe('a table name given to something else', () => {
  it('is a subquery in brackets that is called by it', () => {
    expect(givesNameAway('SELECT * FROM (SELECT ref AS id FROM people) AS people', 'people')).toBe(true)
    expect(givesNameAway('SELECT * FROM (SELECT ref AS id FROM people) people', 'people')).toBe(true)
    expect(givesNameAway('SELECT * FROM (SELECT ref AS id FROM people) AS `People`', 'people')).toBe(true)
    // Under ANSI_QUOTES double quotes hold a name.
    expect(givesNameAway('SELECT * FROM (SELECT ref AS id FROM people) AS "people"', 'people')).toBe(true)
  })

  it('is a WITH clause that is called by it', () => {
    expect(givesNameAway('WITH people AS (SELECT ref AS id FROM people) SELECT * FROM people', 'people')).toBe(true)
    expect(givesNameAway('WITH a AS (SELECT 1), people AS (SELECT 2) SELECT * FROM people', 'people')).toBe(true)
    expect(givesNameAway('WITH RECURSIVE people (id, name) AS (SELECT 1, 2) SELECT * FROM people', 'people')).toBe(true)
  })

  it('is not the table read directly, however often it is named', () => {
    expect(givesNameAway('SELECT * FROM people', 'people')).toBe(false)
    expect(givesNameAway('SELECT people.* FROM shop.people WHERE people.id > 1', 'people')).toBe(false)
    expect(givesNameAway('SELECT * FROM people WHERE id IN (SELECT boss FROM people)', 'people')).toBe(false)
    expect(givesNameAway('SELECT * FROM people AS people JOIN orders o ON (o.person = people.id)', 'people')).toBe(false)
    expect(givesNameAway('WITH others AS (SELECT 1) SELECT * FROM people', 'people')).toBe(false)
  })

  it('is not a name that is only mentioned in a string or a comment', () => {
    expect(givesNameAway("SELECT * FROM people WHERE note = ') AS people'", 'people')).toBe(false)
    expect(givesNameAway('SELECT * FROM people -- ) AS people', 'people')).toBe(false)
  })

  it('is found however the session reads a backslash', () => {
    // Read with backslash escapes, the string runs on and hides the alias. The session may not read it so.
    const sql = "SELECT * FROM (SELECT ref AS id, '\\' AS x FROM people) AS people -- '"
    expect(givesNameAway(sql, 'people')).toBe(true)
  })
})

describe('a query that writes its rows to a file', () => {
  it('is told by the words, wherever they stand', () => {
    expect(writesFile("SELECT * FROM t INTO OUTFILE '/tmp/t.csv'")).toBe(true)
    expect(writesFile("select a into\n  dumpfile '/tmp/a' from t")).toBe(true)
  })

  it('is told with a comment between the words', () => {
    expect(writesFile("SELECT * FROM t INTO /* audit */ OUTFILE '/tmp/t.csv'")).toBe(true)
    expect(writesFile("SELECT * FROM t INTO/**/OUTFILE '/tmp/t.csv'")).toBe(true)
    expect(writesFile("SELECT * FROM t INTO -- to disk\n OUTFILE '/tmp/t.csv'")).toBe(true)
    expect(writesFile("SELECT * FROM t INTO # to disk\n DUMPFILE '/tmp/t.bin'")).toBe(true)
  })

  it('is not one that only mentions them, or that fills variables', () => {
    expect(writesFile('SELECT * FROM t')).toBe(false)
    expect(writesFile('SELECT COUNT(*) INTO @n FROM t')).toBe(false)
    expect(writesFile("SELECT 'INTO OUTFILE' FROM t -- INTO OUTFILE")).toBe(false)
    expect(writesFile('SELECT `into`, outfile FROM t')).toBe(false)
  })
})

describe('telling a query from other statements', () => {
  it('accepts statements that only read', () => {
    expect(isQuery('SELECT 1')).toBe(true)
    expect(isQuery('  select * from t')).toBe(true)
    expect(isQuery('(SELECT 1) UNION (SELECT 2)')).toBe(true)
    expect(isQuery('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true)
    expect(isQuery('TABLE t')).toBe(true)
    expect(isQuery('-- newest first\n/* all of them */ SELECT * FROM t')).toBe(true)
  })

  it('rejects the rest', () => {
    expect(isQuery('CALL report()')).toBe(false)
    expect(isQuery('SHOW TABLES')).toBe(false)
    expect(isQuery('selectively')).toBe(false)
    expect(isQuery('-- SELECT 1\nEXPLAIN SELECT 1')).toBe(false)
  })

  it('reads what a /*! comment holds, as the server runs it', () => {
    expect(isQuery('/*!80000 CALL p */()')).toBe(false)
    expect(isQuery('SELECT /*!40001 SQL_NO_CACHE */ * FROM t')).toBe(true)
    // An old server leaves the comment out and runs the CALL; a new one runs the SELECT. Either may.
    expect(isQuery('(/*!99999 SELECT 1) UNION ( */ CALL p())')).toBe(false)
  })

  it('looks past a WITH clause to what it comes before', () => {
    expect(isQuery('WITH c AS (SELECT 1) UPDATE t SET n = 1')).toBe(false)
    expect(isQuery('WITH c AS (SELECT 1) DELETE FROM t')).toBe(false)
    expect(isQuery('WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5), d AS (SELECT 2) SELECT * FROM c, d')).toBe(true)
    expect(isQuery('WITH c AS (SELECT 1) (SELECT * FROM c)')).toBe(true)
  })

  it('rejects a query that does more than read each time it runs', () => {
    expect(isQuery('SELECT n INTO @n FROM t')).toBe(false)
    expect(isQuery('SELECT @row := @row + 1, t.* FROM t')).toBe(false)
    expect(isQuery("SELECT GET_LOCK('job', 0)")).toBe(false)
    expect(isQuery('SELECT LAST_INSERT_ID(42)')).toBe(false)
    expect(isQuery('SELECT LAST_INSERT_ID()')).toBe(true)
    expect(isQuery("SELECT ':=' AS `into` FROM t")).toBe(true)
  })
})

describe('telling a locking read', () => {
  it('finds FOR UPDATE, FOR SHARE and LOCK IN SHARE MODE, wherever they are', () => {
    expect(locksRows('SELECT * FROM t FOR UPDATE')).toBe(true)
    expect(locksRows('SELECT * FROM t WHERE id IN (SELECT id FROM u FOR SHARE)')).toBe(true)
    expect(locksRows('SELECT * FROM t LOCK IN SHARE MODE')).toBe(true)
    expect(locksRows("SELECT 'for update' AS `lock` FROM t")).toBe(false)
  })
})

describe('what a read-only session refuses before sending it', () => {
  const refused = (sql: string) => readOnlyRefusal(sql) !== null

  it('lets through what reads, and what the server refuses by itself when it writes', () => {
    for (const sql of [
      'SELECT * FROM orders',
      'WITH recent AS (SELECT 1) SELECT * FROM recent',
      'SHOW TABLES',
      'EXPLAIN SELECT 1',
      'USE shop',
      'CALL customer_orders(1, NULL)',
      "UPDATE customers SET name = 'x'",
      'DROP TABLE orders',
      'CREATE TEMPORARY TABLE t (id INT)',
      'START TRANSACTION',
      'START TRANSACTION READ ONLY',
      'START TRANSACTION WITH CONSISTENT SNAPSHOT',
      'BEGIN',
      'COMMIT',
      'ROLLBACK',
      'LOCK TABLES orders READ',
    ]) {
      expect(refused(sql), sql).toBe(false)
    }
  })

  it('lets through settings that last only for this session', () => {
    for (const sql of [
      'SET @x = 1',
      "SET @mode = 'READ WRITE'",
      'SET autocommit = 0',
      'SET SESSION sql_mode = DEFAULT',
      'SET @@SESSION.explain_json_format_version = 2',
      'SET SQL_SELECT_LIMIT = 1001',
      'SET NAMES utf8mb4',
      'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
      'SET TRANSACTION READ ONLY',
      'SET @read_only = @@transaction_read_only',
      'SET @x = IF(1, 2, 3), @y = 4',
    ]) {
      expect(refused(sql), sql).toBe(false)
    }
  })

  it('refuses what would turn read-only off, for the session or for one transaction', () => {
    for (const sql of [
      'START TRANSACTION READ WRITE',
      'start transaction with consistent snapshot, read write',
      'START /* not */ TRANSACTION READ /* yet */ WRITE',
      'SET TRANSACTION READ WRITE',
      'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE',
      'SET LOCAL TRANSACTION READ WRITE',
      'SET transaction_read_only = 0',
      'SET SESSION transaction_read_only = OFF',
      'SET @@transaction_read_only := 0',
      'SET @@session.transaction_read_only = DEFAULT',
      'SET @x = 1, @@local.tx_read_only = 0',
      'SET SESSION `transaction_read_only` = 0',
      // Names in double quotes, as ANSI_QUOTES reads them.
      'SET SESSION "transaction_read_only" = 0',
      'SET @@session."transaction_read_only" = 0',
      'SET "tx_read_only" := 0',
      'SET STATEMENT transaction_read_only = 0 FOR UPDATE t SET a = 1',
      '/*!80000 SET transaction_read_only = 0 */',
    ]) {
      expect(readOnlyRefusal(sql), sql).toMatch(/could turn that off/)
    }
  })

  it('refuses a prepared statement, whose text is read only when it runs', () => {
    expect(readOnlyRefusal("PREPARE s FROM 'SET SESSION TRANSACTION READ WRITE'")).toMatch(/prepared statement/)
    expect(refused('EXECUTE s')).toBe(false)
  })

  it("refuses a change to the server's settings", () => {
    for (const sql of [
      'SET GLOBAL max_connections = 200',
      'SET PERSIST max_connections = 200',
      'SET PERSIST_ONLY max_connections = 200',
      'SET @@GLOBAL.max_connections = 200',
      'SET @@persist.max_connections = 200',
      'SET @x = 1, GLOBAL max_connections = 200',
      'SET @x = (1), @@global.max_connections = 200',
      'SET GLOBAL TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    ]) {
      expect(readOnlyRefusal(sql), sql).toMatch(/server's settings/)
    }
    // Read, not set.
    expect(refused('SET @x = @@GLOBAL.max_connections')).toBe(false)
    expect(refused('SELECT @@GLOBAL.max_connections')).toBe(false)
  })

  it('refuses administering the server, which a read-only transaction does not stop', () => {
    for (const [sql, what] of [
      ['KILL 12', 'KILL'],
      ['KILL QUERY 12', 'KILL'],
      ['FLUSH TABLES WITH READ LOCK', 'FLUSH'],
      ["PURGE BINARY LOGS BEFORE '2026-01-01'", 'PURGE'],
      ['RESET PERSIST max_connections', 'RESET'],
      ['RESET REPLICA ALL', 'RESET'],
      ["CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'elsewhere'", 'CHANGE'],
      ['STOP REPLICA', 'STOP REPLICA'],
      ['start slave', 'START SLAVE'],
      ['START GROUP_REPLICATION', 'START GROUP_REPLICATION'],
      ['LOCK INSTANCE FOR BACKUP', 'LOCK INSTANCE'],
      ['SHUTDOWN', 'SHUTDOWN'],
      ['RESTART', 'RESTART'],
      ["CLONE INSTANCE FROM 'u'@'h':3306 IDENTIFIED BY 'p'", 'CLONE'],
    ]) {
      expect(readOnlyRefusal(sql), sql).toBe(`This connection is read-only, and ${what} acts on the server itself.`)
    }
  })

  it('refuses writing a file on the server', () => {
    expect(readOnlyRefusal("SELECT * FROM orders INTO OUTFILE '/tmp/orders.csv'")).toMatch(/writes a file/)
    expect(refused("SELECT 'INTO OUTFILE' FROM orders")).toBe(false)
  })

  it('reads a string the way either reading of a backslash would', () => {
    // Read with backslashes as escapes, all of it after the first quote is one string. Read without, the
    // string ends at the backslash and the comment takes the last quote, so a global setting is changed.
    expect(refused("SET @a = 'x\\', GLOBAL max_connections = 1 -- '")).toBe(true)
  })
})

describe('a LIMIT for a later page', () => {
  it('goes after a query that has none, on a line of its own', () => {
    expect(pagedQuery('SELECT * FROM t', 1000, 1001)).toBe('SELECT * FROM t\nLIMIT 1000, 1001')
    expect(pagedQuery('SELECT * FROM t ORDER BY id;  \n', 500, 501)).toBe('SELECT * FROM t ORDER BY id\nLIMIT 500, 501')
    expect(pagedQuery('SELECT * FROM t -- newest first', 10, 11)).toBe('SELECT * FROM t -- newest first\nLIMIT 10, 11')
    expect(pagedQuery('(SELECT a FROM t) UNION (SELECT a FROM u)', 10, 11)).toBe(
      '(SELECT a FROM t) UNION (SELECT a FROM u)\nLIMIT 10, 11',
    )
    expect(pagedQuery('TABLE t', 10, 11)).toBe('TABLE t\nLIMIT 10, 11')
  })

  it('is not put where a LIMIT in brackets belongs to something else', () => {
    expect(pagedQuery('WITH x AS (SELECT * FROM t LIMIT 5) SELECT * FROM x', 10, 11)).toBe(
      'WITH x AS (SELECT * FROM t LIMIT 5) SELECT * FROM x\nLIMIT 10, 11',
    )
    expect(pagedQuery('SELECT * FROM t WHERE id IN (SELECT id FROM u ORDER BY id LIMIT 3)', 10, 11)).not.toBeNull()
  })

  it('is left out when the whole query is in brackets, where the server would take it in place of one inside', () => {
    expect(pagedQuery('(SELECT n FROM t ORDER BY n LIMIT 501)', 500, 501)).toBeNull()
    expect(pagedQuery('((SELECT n FROM t))', 500, 501)).toBeNull()
    expect(pagedQuery('WITH c AS (SELECT 1) (SELECT * FROM c LIMIT 1)', 10, 11)).toBeNull()
    expect(pagedQuery('(WITH c AS (SELECT 1) SELECT * FROM c LIMIT 1)', 10, 11)).toBeNull()
  })

  it('is left out where the query has one of its own or must end another way', () => {
    expect(pagedQuery('SELECT * FROM t LIMIT 5000', 1000, 1001)).toBeNull()
    expect(pagedQuery('SELECT * FROM t /*!80000 LIMIT 5000 */', 1000, 1001)).toBeNull()
    expect(pagedQuery('SELECT * FROM t FOR UPDATE', 1000, 1001)).toBeNull()
    expect(pagedQuery('SELECT * FROM t LOCK IN SHARE MODE', 1000, 1001)).toBeNull()
    expect(pagedQuery("SELECT * FROM t INTO OUTFILE '/tmp/t.csv'", 1000, 1001)).toBeNull()
    expect(pagedQuery('SELECT 1; SELECT 2', 10, 11)).toBeNull()
    expect(pagedQuery('SELECT * FROM t /* never closed', 10, 11)).toBeNull()
    expect(pagedQuery('CALL report()', 10, 11)).toBeNull()
  })

  it('is not stopped by a word that is only in a string or a quoted name', () => {
    expect(pagedQuery("SELECT 'limit' AS `for` FROM t", 10, 11)).toBe("SELECT 'limit' AS `for` FROM t\nLIMIT 10, 11")
  })

  it('is left out when a backslash decides whether a word is in a string', () => {
    // Read with backslash escapes, the string runs on and hides the LIMIT; read without, it does not.
    expect(pagedQuery("SELECT 'a\\' LIMIT 5 -- '", 10, 11)).toBeNull()
  })
})

describe('a statement that changes every row of a table', () => {
  const tablesOf = (sql: string) => changesEveryRow(sql)?.tables ?? null

  it('is an UPDATE or a DELETE with no WHERE', () => {
    expect(changesEveryRow('DELETE FROM t')).toEqual({ tables: ['t'], deletes: true, whole: true, reason: 'It has no WHERE.' })
    expect(changesEveryRow('UPDATE t SET a = 1')).toEqual({ tables: ['t'], deletes: false, whole: true, reason: 'It has no WHERE.' })
    expect(tablesOf('update `shop`.`order lines` set qty = qty + 1;')).toEqual(['shop.order lines'])
    expect(tablesOf('DELETE LOW_PRIORITY QUICK IGNORE FROM shop.orders AS o')).toEqual(['shop.orders'])
    expect(tablesOf('UPDATE IGNORE t AS x SET x.a = 1')).toEqual(['t'])
    expect(tablesOf('WITH c AS (SELECT 1) DELETE FROM t')).toEqual(['t'])
    expect(tablesOf('/* tidy up */ DELETE FROM t -- all of it')).toEqual(['t'])
  })

  it('is one with a WHERE that holds for every row', () => {
    expect(changesEveryRow('UPDATE t SET a = 1 WHERE 1')?.reason).toBe('Its WHERE holds for every row.')
    for (const where of ['TRUE', '1 = 1', '(1)', "'a' = 'a'", 'NOT FALSE', '!0', '2 > 1', '-1', '1.5', 'NULL IS NULL', '1 IS TRUE']) {
      expect(tablesOf(`DELETE FROM t WHERE ${where}`), where).toEqual(['t'])
    }
    // One side of an OR that always holds is enough, whatever the other side reads.
    expect(tablesOf('DELETE FROM t WHERE id = 5 OR 1 = 1')).toEqual(['t'])
    expect(tablesOf('DELETE FROM t WHERE (id = 5) || TRUE')).toEqual(['t'])
    expect(tablesOf('DELETE FROM t WHERE TRUE AND 1')).toEqual(['t'])
    expect(tablesOf('DELETE FROM t WHERE 1 ORDER BY id')).toEqual(['t'])
  })

  it('is not one whose WHERE reads the row, or may not hold', () => {
    for (const where of [
      'id = 1',
      'FALSE',
      '0',
      '1 = 2',
      'TRUE AND id = 1',
      'NULL',
      'NULL = NULL',
      "'a' = 'A'",
      "'a' = 1",
      'id',
      'RAND() < 2',
      'EXISTS (SELECT 1)',
      'id IN (1, 2) OR 0',
      '1 BETWEEN 0 AND 2',
      '@all',
      'CASE WHEN 1 THEN 1 END',
      '1 + 1',
    ]) {
      expect(changesEveryRow(`DELETE FROM t WHERE ${where}`), where).toBeNull()
    }
    expect(changesEveryRow('UPDATE t SET a = 1 WHERE id = 1')).toBeNull()
    expect(changesEveryRow('UPDATE t SET a = 1 WHERE (id = 1)')).toBeNull()
  })

  it('is not one whose WHERE is hidden in a string, a quoted name or a comment', () => {
    expect(changesEveryRow("DELETE FROM t WHERE note = 'WHERE 1'")).toBeNull()
    expect(tablesOf("DELETE FROM t -- WHERE id = 1")).toEqual(['t'])
    expect(tablesOf('DELETE FROM t /* WHERE id = 1 */')).toEqual(['t'])
    expect(tablesOf("UPDATE t SET note = 'WHERE id = 1'")).toEqual(['t'])
    expect(tablesOf('UPDATE t SET `where` = 1')).toEqual(['t'])
  })

  it('looks only at the WHERE of the statement, not one in a subquery', () => {
    expect(tablesOf('UPDATE t SET a = (SELECT MAX(b) FROM u WHERE u.id = 1)')).toEqual(['t'])
    expect(changesEveryRow('DELETE FROM t WHERE id IN (SELECT id FROM u WHERE 1)')).toBeNull()
  })

  it('is found however the session reads a backslash', () => {
    // With backslash escapes, the WHERE is in the string. Without them, the string ends at the backslash and
    // what is left holds for every row.
    expect(tablesOf("DELETE FROM t WHERE name = 'a\\' OR 1 -- '")).toEqual(['t'])
    expect(tablesOf("DELETE FROM t WHERE name = 'a\\' OR 1 = 1 OR name = '")).toEqual(['t'])
  })

  it('is found when an older server would leave out a WHERE in a /*! comment', () => {
    expect(tablesOf('DELETE FROM t /*!99999 WHERE id = 1 */')).toEqual(['t'])
    expect(tablesOf('DELETE FROM t WHERE /*!50000 1 OR */ id = 1')).toEqual(['t'])
  })

  it('is found when a server between two /*! versions runs one comment and not the other', () => {
    // MySQL 8.4 runs DELETE FROM t: the FROM is for 5.0 and later, the WHERE only for a version that does not exist.
    expect(tablesOf('DELETE /*!50000 FROM t */ /*!99999 WHERE id = 1 */')).toEqual(['t'])
    expect(tablesOf('DELETE FROM t /*!80000 WHERE 1 */ /*!90000 AND id = 1 */')).toEqual(['t'])
    // Comments for the same version are run together, or not at all.
    expect(tablesOf('DELETE /*!50000 FROM t */ /*!50000 WHERE id = 1 */')).toBeNull()
  })

  it('says when only a LIMIT holds it back', () => {
    expect(changesEveryRow('DELETE FROM t LIMIT 10')?.reason).toBe('It has no WHERE, only a LIMIT on how many rows.')
    expect(changesEveryRow('UPDATE t SET a = 1 ORDER BY id LIMIT 10')?.reason).toBe('It has no WHERE, only a LIMIT on how many rows.')
    expect(changesEveryRow('DELETE FROM t WHERE 1 LIMIT 10')?.reason).toBe('Its WHERE holds for every row, and only a LIMIT says how many.')
    expect(changesEveryRow('DELETE FROM t WHERE id > 5 LIMIT 10')).toBeNull()
    // So it does not reach every row, only some that nothing chooses.
    expect(changesEveryRow('DELETE FROM t LIMIT 10')?.whole).toBe(false)
  })

  it('names the tables a multi-table UPDATE changes', () => {
    const join = changesEveryRow('UPDATE orders o JOIN customers c ON o.customer_id = c.id SET o.status = c.tier')
    expect(join).toEqual({
      tables: ['orders'],
      deletes: false,
      whole: false,
      reason: 'It has no WHERE, so it reaches every row the join finds.',
    })
    expect(tablesOf('UPDATE orders AS o, customers AS c SET o.a = 1, c.b = 2')).toEqual(['orders', 'customers'])
    expect(tablesOf('UPDATE shop.orders JOIN shop.customers USING (id) SET shop.orders.a = 1')).toEqual(['shop.orders'])
    // A column named without its table could be in either.
    expect(tablesOf('UPDATE orders o JOIN customers c ON o.c = c.id SET status = 1')).toEqual(['orders', 'customers'])
    expect(tablesOf('UPDATE (orders o JOIN customers c ON o.c = c.id) SET o.a = 1')).toEqual(['orders'])
    expect(tablesOf('UPDATE orders o FORCE INDEX FOR JOIN (ix) JOIN customers c ON o.c = c.id SET o.a = 1')).toEqual(['orders'])
    expect(changesEveryRow('UPDATE orders o JOIN customers c ON o.c = c.id SET o.a = 1 WHERE c.id = 7')).toBeNull()
    expect(changesEveryRow('UPDATE orders o JOIN customers c ON o.c = c.id SET o.a = 1 WHERE 1')?.reason).toBe(
      'Its WHERE holds for every row the join finds.',
    )
  })

  it('names the tables a multi-table DELETE deletes from', () => {
    expect(tablesOf('DELETE o FROM orders o JOIN customers c ON o.customer_id = c.id')).toEqual(['orders'])
    expect(tablesOf('DELETE o.*, c FROM orders o JOIN customers c ON o.customer_id = c.id')).toEqual(['orders', 'customers'])
    expect(tablesOf('DELETE FROM o USING orders AS o JOIN customers AS c ON o.c = c.id')).toEqual(['orders'])
    expect(tablesOf('DELETE FROM a, b USING a JOIN b USING (id)')).toEqual(['a', 'b'])
    expect(changesEveryRow('DELETE o FROM orders o JOIN customers c ON o.c = c.id WHERE c.id = 7')).toBeNull()
  })

  it('is a TRUNCATE, typed by hand', () => {
    expect(changesEveryRow('TRUNCATE TABLE shop.orders')).toEqual({
      tables: ['shop.orders'],
      deletes: true,
      whole: true,
      reason: 'TRUNCATE empties the table at once, and cannot be rolled back.',
    })
    expect(tablesOf('truncate `orders`')).toEqual(['orders'])
  })

  it('is an UPDATE or a DELETE that EXPLAIN ANALYZE runs', () => {
    expect(tablesOf('EXPLAIN ANALYZE DELETE a FROM a JOIN b')).toEqual(['a'])
    expect(tablesOf('EXPLAIN ANALYZE FORMAT = TREE UPDATE a JOIN b SET a.x = 1')).toEqual(['a'])
    expect(changesEveryRow('EXPLAIN DELETE FROM a')).toBeNull()
  })

  it('is no other statement', () => {
    for (const sql of [
      'SELECT * FROM t',
      "SELECT 'DELETE FROM t'",
      'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
      'REPLACE INTO t VALUES (1)',
      'CREATE TRIGGER x AFTER INSERT ON t FOR EACH ROW DELETE FROM u',
      "PREPARE s FROM 'DELETE FROM t'",
      'UPDATE',
      'DELETE FROM',
    ]) {
      expect(changesEveryRow(sql), sql).toBeNull()
    }
  })
})

describe('a statement that carries a password', () => {
  it('is one that makes a user or gives one a password', () => {
    for (const sql of [
      "CREATE USER 'a'@'%' IDENTIFIED BY 'secret'",
      "CREATE USER IF NOT EXISTS a IDENTIFIED WITH caching_sha2_password BY 'secret' PASSWORD EXPIRE",
      "ALTER USER 'a'@'%' IDENTIFIED BY 'new' REPLACE 'old'",
      "alter user current_user() identified by 'secret'",
      "SET PASSWORD = 'secret'",
      "SET PASSWORD FOR 'a'@'%' = 'secret'",
      "GRANT SELECT ON *.* TO 'a'@'%' IDENTIFIED BY 'secret'",
      "CLONE INSTANCE FROM 'a'@'donor':3306 IDENTIFIED BY 'secret'",
    ]) {
      expect(carriesPassword(sql), sql).toBe(true)
    }
  })

  it('is one that tells a replica or a federated table how to sign in', () => {
    for (const sql of [
      "CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'db1', SOURCE_USER = 'repl', SOURCE_PASSWORD = 'secret'",
      "CHANGE MASTER TO MASTER_PASSWORD = 'secret'",
      "START REPLICA USER = 'repl' PASSWORD = 'secret'",
      "START GROUP_REPLICATION USER = 'repl', PASSWORD = 'secret'",
      "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (USER 'a', PASSWORD 'secret', HOST 'db1')",
      "SELECT PASSWORD('secret')",
    ]) {
      expect(carriesPassword(sql), sql).toBe(true)
    }
  })

  it('is one that sets a column called password, quoted or not', () => {
    expect(carriesPassword("UPDATE users SET password = 'secret' WHERE id = 1")).toBe(true)
    expect(carriesPassword("UPDATE users SET `Password` = 'secret' WHERE id = 1")).toBe(true)
    expect(carriesPassword("INSERT INTO users (name, user_password) VALUES ('a', 'secret')")).toBe(true)
    expect(carriesPassword("UPDATE users SET `用户_password` = 'secret' WHERE id = 1")).toBe(true)
    expect(carriesPassword("UPDATE users SET clé_password = 'secret' WHERE id = 1")).toBe(true)
  })

  it('is found in a /*! comment, which the server runs, and whichever way a backslash is read', () => {
    expect(carriesPassword("CREATE USER a /*!80000 IDENTIFIED BY 'secret' */")).toBe(true)
    // With backslash escapes, the second quote is part of the string and IDENTIFIED with it. Read the other way, it is a word.
    expect(carriesPassword("SELECT 'a\\' IDENTIFIED BY 'secret'")).toBe(true)
  })

  it('is not one that has the word only in a string or a comment', () => {
    for (const sql of [
      "SELECT * FROM notes WHERE body LIKE '%password%'",
      "INSERT INTO notes (body) VALUES ('IDENTIFIED BY the password')",
      'SELECT 1 -- set the password later',
      'SELECT 1 # IDENTIFIED BY',
      'SELECT /* PASSWORD */ 1',
      'SELECT password_hash, password_changed_at FROM users',
      'SELECT * FROM shop.orders WHERE customer_id = ${customer}',
    ]) {
      expect(carriesPassword(sql), sql).toBe(false)
    }
  })
})

describe('parameters in a statement', () => {
  const namesIn = (sql: string, mode = usual) => parameterPlaces(sql, mode).map(({ name }) => name)
  const text = (value: string) => ({ text: value, kind: 'text' as const })
  const number = (value: string) => ({ text: value, kind: 'number' as const })
  const sql = (value: string) => ({ text: value, kind: 'sql' as const })

  it('are ${name}, wherever SQL can stand', () => {
    expect(parameterPlaces('SELECT * FROM t WHERE id = ${id}', usual)).toEqual([{ name: 'id', from: 27, to: 32 }])
    expect(namesIn('SELECT ${a}, ${b_2}, ${Größe} FROM report_${year}')).toEqual(['a', 'b_2', 'Größe', 'year'])
    expect(namesIn('SELECT ${} , ${a b}, $x, {y}, ${$z}')).toEqual([])
  })

  it('are not in a string, a quoted name or a comment', () => {
    expect(namesIn("SELECT '${a}', \"${b}\", `${c}` FROM t -- ${d}\nWHERE x = ${e} # ${f}")).toEqual(['e'])
    expect(namesIn('SELECT /* ${a} */ ${b} /* ${c}')).toEqual(['b'])
    expect(namesIn("SELECT 'it''s ${a}', ${b}")).toEqual(['b'])
  })

  it('are in a /*! comment, which the server runs', () => {
    expect(namesIn('SELECT /*!80000 ${a}, */ ${b}')).toEqual(['a', 'b'])
  })

  it('are found the way the session reads a backslash', () => {
    // With backslash escapes, the quote after the backslash is part of the string, and so is ${x}.
    const statement = "SELECT 'a\\', ${x}, 'b'"
    expect(namesIn(statement, usual)).toEqual([])
    expect(namesIn(statement, literalBackslash)).toEqual(['x'])
    expect(namesIn("SELECT 'C:\\\\', ${y}", usual)).toEqual(['y'])
  })

  it('are named once each, in the order they first appear in a batch', () => {
    expect(parameterNames(['SELECT ${b}, ${a}', "SELECT ${a}, '${c}', ${c}"], usual)).toEqual(['b', 'a', 'c'])
  })

  it('are replaced by their values: text quoted, numbers bare, SQL as typed', () => {
    const filled = fillParameters(
      'SELECT * FROM orders WHERE customer_id = ${customer} AND status = ${status} AND placed_at > ${since} LIMIT ${n}',
      { customer: number(' 9007199254740993 '), status: text("it's"), since: sql('NOW() - INTERVAL 1 DAY'), n: number('5') },
      usual,
    )
    expect(filled).toBe(
      "SELECT * FROM orders WHERE customer_id = 9007199254740993 AND status = 'it''s' AND placed_at > NOW() - INTERVAL 1 DAY LIMIT 5",
    )
  })

  it('write text the way the session reads a backslash', () => {
    expect(fillParameters('SELECT ${p}', { p: text('C:\\temp') }, usual)).toBe("SELECT 'C:\\\\temp'")
    expect(fillParameters('SELECT ${p}', { p: text('C:\\temp') }, literalBackslash)).toBe("SELECT 'C:\\temp'")
  })

  it('give the same value to each place a name appears, and leave the rest of the statement as it is', () => {
    expect(fillParameters("SELECT ${a} -- ${a}\n, '${a}', ${a}", { a: number('1') }, usual)).toBe("SELECT 1 -- ${a}\n, '${a}', 1")
    // A value is not read again for parameters.
    expect(fillParameters('SELECT ${a}, ${b}', { a: sql('${b}'), b: text('x') }, usual)).toBe("SELECT ${b}, 'x'")
    expect(fillParameters('SELECT 1', {}, usual)).toBe('SELECT 1')
  })

  it('refuse a number that is not one, and a parameter with no value', () => {
    expect(() => fillParameters('SELECT ${n}', { n: number('5 OR 1') }, usual)).toThrow(/is not a number/)
    expect(() => fillParameters('SELECT ${n}', {}, usual)).toThrow('`n` has no value.')
    // A name such as constructor is a parameter like any other, not something every object has.
    expect(() => fillParameters('SELECT ${constructor}', {}, usual)).toThrow('`constructor` has no value.')
  })

  it('refuse text with a backslash after a statement that may change how the session reads one', () => {
    const batch = ["SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'", 'INSERT INTO t (path) VALUES (${path})']
    for (const mode of [usual, literalBackslash]) {
      expect(() => fillBatchParameters(batch, { path: text('C:\\temp') }, mode)).toThrow(/has a backslash/)
      expect(() => fillBatchParameters(batch, { path: text('a\0b') }, mode)).toThrow(/has a backslash/)
    }
    // Other text is written the same for either reading, and numbers and SQL have no strings to read.
    expect(fillBatchParameters(batch, { path: text("it's") }, usual)).toEqual([batch[0], "INSERT INTO t (path) VALUES ('it''s')"])
    expect(fillBatchParameters(batch, { path: sql("'C:\\\\temp'") }, usual)[1]).toBe("INSERT INTO t (path) VALUES ('C:\\\\temp')")
    // The statement that changes the mode is itself read in the mode before it, and so is one before it.
    const before = fillBatchParameters(
      ['SELECT ${path}', "SET sql_mode = 'NO_BACKSLASH_ESCAPES', @p = ${path}"],
      { path: text('C:\\temp') },
      usual,
    )
    expect(before).toEqual(["SELECT 'C:\\\\temp'", "SET sql_mode = 'NO_BACKSLASH_ESCAPES', @p = 'C:\\\\temp'"])
  })
})

describe('rows imported from a file', () => {
  const table = { database: 'shop', table: 'items' }
  const of = (type: string) => ({ name: 'c', type })

  it('writes text as a string the column reads as its own kind of value', () => {
    expect(importLiteral('2026-01-02', of('date'), usual)).toBe("'2026-01-02'")
    expect(importLiteral('{"a": 1.50}', of('json'), usual)).toBe(`'{"a": 1.50}'`)
    expect(importLiteral("it's", of('varchar'), usual)).toBe("'it''s'")
    expect(importLiteral('', of('varchar'), usual)).toBe("''")
    expect(importLiteral(null, of('int'), usual)).toBe('NULL')
  })

  it('writes a number for a number column as it stands, with every digit', () => {
    expect(importLiteral('18446744073709551615', of('bigint'), usual)).toBe('18446744073709551615')
    expect(importLiteral(' 12.50 ', of('decimal'), usual)).toBe('12.50')
    expect(importLiteral('5', of('bit'), usual)).toBe('5')
    // Not a number: the server says so, instead of a guess here.
    expect(importLiteral('n/a', of('int'), usual)).toBe("'n/a'")
    expect(importLiteral('', of('int'), usual)).toBe("''")
  })

  it('takes hex as bytes for a binary or BIT column, and as text anywhere else', () => {
    expect(importLiteral('0xbeef', of('varbinary'), usual)).toBe("X'BEEF'")
    expect(importLiteral('0x', of('blob'), usual)).toBe("X''")
    expect(importLiteral('0x0102', of('bit'), usual)).toBe("X'0102'")
    expect(importLiteral('0xbeef', of('varchar'), usual)).toBe("'0xbeef'")
    // Half a byte is not bytes.
    expect(importLiteral('0xabc', of('varbinary'), usual)).toBe("'0xabc'")
  })

  it('quotes a backslash the way the session reads one', () => {
    expect(importLiteral('C:\\temp', of('text'), usual)).toBe("'C:\\\\temp'")
    expect(importLiteral('C:\\temp', of('text'), literalBackslash)).toBe("'C:\\temp'")
  })

  it('puts many rows in one statement, naming only the columns chosen', () => {
    expect(
      importStatements(table, [of('int'), { name: 'na`me', type: 'varchar' }], [['1', 'a'], ['2', null]], usual),
    ).toEqual([{ sql: "INSERT INTO `shop`.`items` (`c`, `na``me`) VALUES\n(1, 'a'),\n(2, NULL)", first: 0, count: 2 }])
  })

  it('starts another statement before one grows too long, and gives a long row one of its own', () => {
    const rows = [['aaaa'], ['bbbb'], ['c'.repeat(100)], ['dddd']]
    const statements = importStatements(table, [of('text')], rows, usual, 55)
    expect(statements.map(({ first, count }) => [first, count])).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
      [3, 1],
    ])
    expect(importStatements(table, [of('text')], rows, usual, 80).map(({ first, count }) => [first, count])).toEqual([
      [0, 2],
      [2, 1],
      [3, 1],
    ])
  })

  it('refuses rows that do not fit the columns, and no columns at all', () => {
    expect(() => importStatements(table, [of('int')], [['1', '2']], usual)).toThrow('Row 1 has 2 values for 1 columns.')
    expect(() => importStatements(table, [], [[]], usual)).toThrow('No column was chosen')
  })
})
