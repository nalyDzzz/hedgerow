import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  ColumnDefinition,
  ForeignKeyDefinition,
  IndexDefinition,
  SchemaChange,
  TableDefinition,
} from '@shared/driver'
import {
  columnDeclaration,
  parseCreateTable,
  plainType,
  renamesColumns,
  schemaPlan,
  typeChangeRisk,
  type DdlContext,
} from './ddl'

/** What MySQL 8.4 answers to SHOW CREATE TABLE for a table with a bit of everything in it. */
const KITCHEN_SINK = readFileSync(join(import.meta.dirname, 'testdata/kitchen-sink.sql'), 'utf8')

const context: DdlContext = { mode: { backslashEscapes: true }, renamesColumns: true }
const literal: DdlContext = { mode: { backslashEscapes: false }, renamesColumns: true }

function column(name: string, type: string, more: Partial<ColumnDefinition> = {}): ColumnDefinition {
  return { name, was: name, type, nullable: true, default: null, autoIncrement: false, comment: '', extra: '', ...more }
}

function index(name: string, columns: string[], more: Partial<IndexDefinition> = {}): IndexDefinition {
  return { name, was: name, kind: 'index', parts: columns.map((each) => ({ column: each })), extra: '', ...more }
}

const PRIMARY = (columns: string[]): IndexDefinition => index('', columns, { was: 'PRIMARY', kind: 'primary' })

function foreignKey(name: string, columns: string[], more: Partial<ForeignKeyDefinition> = {}): ForeignKeyDefinition {
  return {
    name,
    was: name,
    columns,
    references: { database: 'shop', table: 'customers', columns: ['id'] },
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
    ...more,
  }
}

/** A column, index or foreign key that is not in the table yet. */
function added<T extends { was?: string }>(item: T): T {
  const { was: _was, ...rest } = item
  return rest as T
}

function table(columns: ColumnDefinition[], more: Partial<TableDefinition> = {}): TableDefinition {
  return { name: 'orders', comment: '', columns, indexes: [], foreignKeys: [], ...more }
}

/** The clauses of the one ALTER TABLE a change comes to, or the statements when it is not one. */
function alter(before: TableDefinition, after: TableDefinition, how = context) {
  const plan = schemaPlan({ kind: 'alter', table: { database: 'shop', table: before.name }, before, after }, how)
  const [first, ...rest] = plan.statements
  if (first === undefined) return { clauses: [], rest, warnings: plan.warnings }
  const lines = first.split('\n')
  expect(lines[0]).toBe(`ALTER TABLE \`shop\`.\`${before.name}\``)
  return { clauses: lines.slice(1).map((line) => line.trim().replace(/,$/, '')), rest, warnings: plan.warnings }
}

function problem(change: SchemaChange): string {
  try {
    schemaPlan(change, context)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('The change was written, and should have been refused.')
}

describe('reading what SHOW CREATE TABLE answers', () => {
  const { definition, notes } = parseCreateTable(KITCHEN_SINK, 'shop', context.mode)
  const named = (name: string) => definition.columns.find((each) => each.name === name)!

  it('reads the table itself', () => {
    expect(definition.name).toBe('kitchen_sink')
    expect(definition.comment).toBe("a 'table' \\ comment")
    expect(definition.columns.map((each) => each.name)).toEqual([
      'id',
      'odd ` name',
      'plain',
      'n',
      'price',
      'low_n',
      'flag',
      'made',
      'made2',
      'uid',
      'kind',
      'doc',
      'total',
      'low',
      'hidden',
      'pt',
      'width',
      'parent_id',
      'parent_code',
      'body',
    ])
    expect(definition.columns.every((each) => each.was === each.name)).toBe(true)
  })

  it('picks out the parts of a column that can be edited', () => {
    expect(named('id')).toEqual(
      column('id', 'bigint unsigned', { nullable: false, autoIncrement: true, comment: 'the key' }),
    )
    expect(named('plain')).toEqual(column('plain', 'varchar(20)'))
    expect(named('n')).toEqual(column('n', 'int', { nullable: false, default: "'0'" }))
    expect(named('price')).toEqual(column('price', 'decimal(10,2)', { default: "'1.50'" }))
    expect(named('low_n').default).toBe("'-5'")
    expect(named('flag')).toEqual(column('flag', 'bit(1)', { nullable: false, default: "b'1'" }))
    expect(named('made2')).toEqual(column('made2', 'datetime', { nullable: false, default: 'CURRENT_TIMESTAMP' }))
    expect(named('uid').default).toBe('(uuid())')
    expect(named('kind')).toEqual(column('kind', "enum('a','b,c','d''e')", { nullable: false, default: "'a'" }))
    expect(named('width').type).toBe('int(10) unsigned zerofill')
    // A text column has no DEFAULT NULL written, and a column that takes NULL needs none.
    expect(named('body')).toEqual(column('body', 'text'))
    expect(named('doc')).toEqual(column('doc', 'json'))
  })

  it('reads a string as the text it holds', () => {
    const odd = named('odd ` name')
    expect(odd.comment).toBe("has 'quotes', a \\ and a\nnew line")
    // The default stays SQL: it can as well be an expression.
    expect(odd.default).toBe("'it''s \\\\ here'")
  })

  it('keeps the rest of a declaration as the server wrote it', () => {
    expect(named('odd ` name').extra).toBe('CHARACTER SET latin1 COLLATE latin1_bin')
    expect(named('made')).toEqual(
      column('made', 'timestamp(3)', { default: 'CURRENT_TIMESTAMP(3)', extra: 'ON UPDATE CURRENT_TIMESTAMP(3)' }),
    )
    expect(named('total')).toEqual(
      column('total', 'decimal(12,2)', {
        nullable: false,
        comment: 'worked out',
        extra: 'GENERATED ALWAYS AS ((`price` * `n`)) STORED',
      }),
    )
    expect(named('low').extra).toBe('GENERATED ALWAYS AS (lower(`plain`)) VIRTUAL')
    expect(named('hidden')).toEqual(column('hidden', 'int', { extra: '/*!80023 INVISIBLE */' }))
    expect(named('pt')).toEqual(column('pt', 'point', { nullable: false, extra: '/*!80003 SRID 4326 */' }))
  })

  it('writes every column back the way the server wrote it', () => {
    const lines = KITCHEN_SINK.split('\n').filter((line) => line.startsWith('  `'))
    expect(lines).toHaveLength(definition.columns.length)
    definition.columns.forEach((each, at) => {
      const name = `\`${each.name.replaceAll('`', '``')}\` `
      const server = lines[at].trim().replace(/,$/, '').slice(name.length)
      // Saying DEFAULT NULL changes nothing, and the server writes a line break in a comment as \n.
      expect(columnDeclaration(each, context).replaceAll('\n', '\\n')).toBe(server.replace(' DEFAULT NULL', ''))
    })
  })

  it('reads the indexes', () => {
    expect(definition.indexes).toEqual([
      PRIMARY(['id']),
      index('sink_uid', ['uid'], { kind: 'unique' }),
      index('sink_plain', [], { parts: [{ column: 'plain', length: 10, descending: true }, { column: 'n' }] }),
      index('sink_hidden', ['hidden'], { extra: '/*!80000 INVISIBLE */' }),
      index('sink_pt', ['pt'], { kind: 'spatial' }),
      index('sink_n', ['n'], { extra: 'USING BTREE' }),
      index('sink_parent_fk', ['parent_id']),
      index('sink_code_fk', ['parent_code']),
      index('sink_fn', [], { parts: [{ expression: 'lower(`plain`)' }, { column: 'n' }], extra: "COMMENT 'by lower'" }),
      index('sink_body', ['body'], { kind: 'fulltext' }),
    ])
  })

  it('reads the foreign keys, and takes a table named alone to be in the same database', () => {
    expect(definition.foreignKeys).toEqual([
      foreignKey('sink_code_fk', ['parent_code'], {
        references: { database: 'shop', table: 'kitchen_parent', columns: ['code'] },
        onDelete: 'SET NULL',
      }),
      foreignKey('sink_parent_fk', ['parent_id'], {
        references: { database: 'shop', table: 'kitchen_parent', columns: ['id'] },
        onDelete: 'CASCADE',
        onUpdate: 'RESTRICT',
      }),
    ])
  })

  it('says what it leaves alone', () => {
    expect(notes).toEqual(['This table has 2 check constraints. They are kept as they are.'])
  })

  it('reads a foreign key into another database, and a table cut into partitions', () => {
    const { definition: other, notes: said } = parseCreateTable(
      [
        'CREATE TABLE `t` (',
        '  `id` int NOT NULL,',
        '  `a` int DEFAULT NULL,',
        '  `b` int DEFAULT NULL,',
        '  PRIMARY KEY (`id`),',
        '  CONSTRAINT `t_fk` FOREIGN KEY (`a`, `b`) REFERENCES `far`.`away` (`x`, `y`) ON UPDATE NO ACTION,',
        '  CONSTRAINT `one` CHECK ((`a` > 0))',
        ') ENGINE=InnoDB AUTO_INCREMENT=50 DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC',
        '/*!50100 PARTITION BY HASH (`id`)',
        'PARTITIONS 2 */',
      ].join('\n'),
      'near',
      context.mode,
    )
    expect(other.foreignKeys).toEqual([
      foreignKey('t_fk', ['a', 'b'], { references: { database: 'far', table: 'away', columns: ['x', 'y'] } }),
    ])
    expect(other.comment).toBe('')
    expect(said).toEqual([
      'This table has a check constraint. It is kept as it is.',
      'This table is partitioned. Its partitions are kept as they are.',
    ])
  })

  it('reads names quoted the ANSI way', () => {
    const { definition: ansi } = parseCreateTable(
      [
        'CREATE TABLE "esc" (',
        '  "a ""b""" varchar(60) NOT NULL DEFAULT \'x\' COMMENT \'say "hi"\',',
        '  "n" int DEFAULT NULL,',
        '  PRIMARY KEY ("a ""b"""),',
        '  KEY "by_n" ("n")',
        ') ENGINE=InnoDB',
      ].join('\n'),
      'shop',
      context.mode,
    )
    expect(ansi.name).toBe('esc')
    expect(ansi.columns[0]).toEqual(column('a "b"', 'varchar(60)', { nullable: false, default: "'x'", comment: 'say "hi"' }))
    expect(ansi.indexes).toEqual([PRIMARY(['a "b"']), index('by_n', ['n'])])
  })

  it('reads what MariaDB writes differently', () => {
    const { definition: maria } = parseCreateTable(
      [
        'CREATE TABLE `m` (',
        '  `id` int(11) NOT NULL AUTO_INCREMENT,',
        '  `n` int(11) DEFAULT -5,',
        '  `made` timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),',
        '  `sum` int(11) GENERATED ALWAYS AS (`n` + 1) VIRTUAL,',
        '  `note` varchar(10) DEFAULT concat(\'a\',\'b\'),',
        '  PRIMARY KEY (`id`)',
        ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci',
      ].join('\n'),
      'shop',
      context.mode,
    )
    expect(maria.columns).toEqual([
      column('id', 'int(11)', { nullable: false, autoIncrement: true }),
      column('n', 'int(11)', { default: '-5' }),
      column('made', 'timestamp', {
        nullable: false,
        default: 'current_timestamp()',
        extra: 'ON UPDATE current_timestamp()',
      }),
      column('sum', 'int(11)', { extra: 'GENERATED ALWAYS AS (`n` + 1) VIRTUAL' }),
      column('note', 'varchar(10)', { default: "concat('a','b')" }),
    ])
  })

  it('writes strings again for a session that takes a backslash as it stands', () => {
    const { definition: plain } = parseCreateTable(KITCHEN_SINK, 'shop', literal.mode)
    const odd = plain.columns[1]
    // The server writes a backslash as two whatever the mode. Read back as written, that would be two.
    expect(odd.default).toBe("'it''s \\ here'")
    expect(odd.comment).toBe("has 'quotes', a \\ and a\nnew line")
    expect(columnDeclaration(odd, literal)).toBe(
      "varchar(40) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'it''s \\ here' " +
        "COMMENT 'has ''quotes'', a \\ and a\nnew line'",
    )
    // The members of an ENUM are strings too, and so is what an index or a generated column may hold.
    const written = [
      'CREATE TABLE `t` (',
      "  `kind` enum('a\\\\b','c') NOT NULL,",
      "  `made` varchar(9) GENERATED ALWAYS AS (concat(`kind`,_utf8mb4'\\\\')) VIRTUAL,",
      "  KEY `k` (`kind`) COMMENT 'a \\\\ here'",
      ') ENGINE=InnoDB',
    ].join('\n')
    const read = (mode: DdlContext['mode']) => parseCreateTable(written, 'shop', mode).definition
    expect(read(context.mode).columns[0].type).toBe("enum('a\\\\b','c')")
    expect(read(literal.mode).columns[0].type).toBe("enum('a\\b','c')")
    expect(read(literal.mode).columns[1].extra).toBe("GENERATED ALWAYS AS (concat(`kind`,_utf8mb4'\\')) VIRTUAL")
    expect(read(literal.mode).indexes[0].extra).toBe("COMMENT 'a \\ here'")
  })

  it('refuses a definition it does not understand, instead of guessing', () => {
    const odd = (line: string) => () =>
      parseCreateTable(`CREATE TABLE \`t\` (\n  \`id\` int NOT NULL,\n  ${line}\n) ENGINE=InnoDB`, 'shop', context.mode)
    expect(odd('PERIOD FOR SYSTEM_TIME (`a`, `b`)')).toThrow(/not understood here \(PERIOD FOR SYSTEM_TIME/)
    expect(odd('CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `p` (`id`) MATCH FULL')).toThrow(/not understood/)
    expect(odd('KEY `k` (`id`(x))')).toThrow(/not understood/)
    expect(() => parseCreateTable('CREATE VIEW `v` AS select 1', 'shop', context.mode)).toThrow(/not understood/)
    expect(() => parseCreateTable("CREATE TABLE `t` (\n  `a` int COMMENT 'open\n)", 'shop', context.mode)).toThrow(
      /not understood/,
    )
  })
})

describe('writing a column', () => {
  it('writes the parts in an order the server takes', () => {
    expect(
      columnDeclaration(
        column('name', 'varchar(40)', {
          nullable: false,
          default: "'x'",
          comment: "it's",
          extra: 'INVISIBLE COLLATE utf8mb4_bin',
        }),
        context,
      ),
    ).toBe("varchar(40) COLLATE utf8mb4_bin NOT NULL DEFAULT 'x' INVISIBLE COMMENT 'it''s'")
    expect(columnDeclaration(column('total', 'int', { extra: 'AS (a + b) STORED', nullable: false }), context)).toBe(
      'int AS (a + b) STORED NOT NULL',
    )
    expect(columnDeclaration(column('id', 'int', { nullable: false, autoIncrement: true }), context)).toBe(
      'int NOT NULL AUTO_INCREMENT',
    )
  })

  it('says NULL out loud only for a TIMESTAMP', () => {
    expect(columnDeclaration(column('at', 'timestamp'), context)).toBe('timestamp NULL')
    expect(columnDeclaration(column('at', 'TIMESTAMP(6)'), context)).toBe('TIMESTAMP(6) NULL')
    expect(columnDeclaration(column('at', 'datetime'), context)).toBe('datetime')
  })

  it('leaves out a default of NULL, which a NOT NULL column cannot have', () => {
    expect(columnDeclaration(column('n', 'int', { default: 'NULL' }), context)).toBe('int')
    expect(columnDeclaration(column('n', 'int', { default: ' null ', nullable: false }), context)).toBe('int NOT NULL')
    expect(columnDeclaration(column('n', 'int', { default: '  ' }), context)).toBe('int')
  })

  it('drops a character set from a column that no longer holds text', () => {
    const extra = 'CHARACTER SET latin1 COLLATE latin1_bin ON UPDATE CURRENT_TIMESTAMP'
    expect(columnDeclaration(column('c', 'varchar(9)', { extra }), context)).toBe(
      'varchar(9) CHARACTER SET latin1 COLLATE latin1_bin ON UPDATE CURRENT_TIMESTAMP',
    )
    expect(columnDeclaration(column('c', 'int', { extra }), context)).toBe('int ON UPDATE CURRENT_TIMESTAMP')
    for (const type of ['CHAR(3)', 'text', 'LONGTEXT', "enum('a')", "set('a')", 'character varying(9)', 'nvarchar(9)']) {
      expect(columnDeclaration(column('c', type, { extra: 'CHARSET latin1' }), context)).toBe(`${type} CHARSET latin1`)
    }
  })

  it('writes a comment for the way the session reads a string', () => {
    const noted = column('c', 'int', { comment: "a \\ and a '" })
    expect(columnDeclaration(noted, context)).toBe("int COMMENT 'a \\\\ and a '''")
    expect(columnDeclaration(noted, literal)).toBe("int COMMENT 'a \\ and a '''")
  })

  it('refuses what cannot be written', () => {
    expect(() => columnDeclaration(column('c', '  '), context)).toThrow('`c` has no type.')
    expect(() => columnDeclaration(column('c', 'int', { extra: 'AS (a + 1' }), context)).toThrow(/Extra for `c`/)
    expect(() => columnDeclaration(column('c', 'int', { extra: "COMMENT 'x" }), context)).toThrow(/Extra for `c`/)
  })
})

describe('creating a table', () => {
  it('writes one statement with its columns, keys and foreign keys', () => {
    const plan = schemaPlan(
      {
        kind: 'create',
        database: 'shop',
        table: table(
          [
            added(column('id', 'int unsigned', { nullable: false, autoIncrement: true })),
            added(column('customer_id', 'int unsigned', { nullable: false })),
            added(column('note', 'varchar(255)', { default: "''", comment: 'free text' })),
          ],
          {
            name: ' returns ',
            comment: "what came back, and why it's here",
            indexes: [
              added(PRIMARY(['id'])),
              added(index('', ['customer_id', 'note'], { kind: 'unique' })),
              added(index('returns_note', [], { parts: [{ column: 'note', length: 20, descending: true }] })),
            ],
            foreignKeys: [added(foreignKey('returns_customer', ['customer_id'], { onDelete: 'CASCADE' })), added(foreignKey('', ['id']))],
          },
        ),
      },
      context,
    )
    expect(plan.warnings).toEqual([])
    expect(plan.statements).toEqual([
      [
        'CREATE TABLE `shop`.`returns` (',
        '  `id` int unsigned NOT NULL AUTO_INCREMENT,',
        '  `customer_id` int unsigned NOT NULL,',
        "  `note` varchar(255) DEFAULT '' COMMENT 'free text',",
        '  PRIMARY KEY (`id`),',
        '  UNIQUE INDEX (`customer_id`, `note`),',
        '  INDEX `returns_note` (`note`(20) DESC),',
        '  CONSTRAINT `returns_customer` FOREIGN KEY (`customer_id`) REFERENCES `shop`.`customers` (`id`) ON DELETE CASCADE,',
        '  FOREIGN KEY (`id`) REFERENCES `shop`.`customers` (`id`)',
        ") COMMENT='what came back, and why it''s here'",
      ].join('\n'),
    ])
  })

  it('says what is missing in words for the person editing', () => {
    const create = (definition: TableDefinition): SchemaChange => ({ kind: 'create', database: 'shop', table: definition })
    expect(problem(create(table([column('id', 'int')], { name: ' ' })))).toBe('Give the table a name.')
    expect(problem(create(table([])))).toBe('A table needs at least one column.')
    expect(problem(create(table([column('id', 'int'), column(' ', 'int')])))).toBe('Column 2 has no name.')
    expect(problem(create(table([column('id', 'int'), column('ID', 'int')])))).toBe('Two columns are named `ID`.')
    expect(problem(create(table([column('id', '')])))).toBe('`id` has no type.')
    expect(problem(create(table([column('id', 'int')], { indexes: [PRIMARY(['id']), PRIMARY(['id'])] })))).toBe(
      'A table has one primary key. It can span several columns.',
    )
    expect(problem(create(table([column('id', 'int')], { indexes: [index('by_x', ['x'])] })))).toBe(
      'The index `by_x` uses `x`, which is not a column of this table.',
    )
    expect(problem(create(table([column('id', 'int')], { indexes: [index('', [])] })))).toBe('A new index has no columns.')
    expect(problem(create(table([column('id', 'int')], { indexes: [PRIMARY([])] })))).toBe('The primary key has no columns.')
    expect(problem(create(table([column('id', 'int')], { indexes: [index('a', ['id']), index('A', ['id'])] })))).toBe(
      'Two indexes are named `A`.',
    )
    const key = (more: Partial<ForeignKeyDefinition>) =>
      create(table([column('id', 'int'), column('b', 'int')], { foreignKeys: [foreignKey('fk', ['id'], more)] }))
    expect(problem(key({ columns: [] }))).toBe('The foreign key `fk` has no columns.')
    expect(problem(key({ columns: ['nope'] }))).toBe('The foreign key `fk` uses `nope`, which is not a column of this table.')
    expect(problem(key({ references: { database: 'shop', table: ' ', columns: ['id'] } }))).toBe(
      'The foreign key `fk` has no table to point at.',
    )
    expect(problem(key({ columns: ['id', 'b'] }))).toBe(
      "The foreign key `fk` names 2 of this table's columns and 1 of `customers`. Each column needs the one it points at.",
    )
  })
})

describe('changing a table', () => {
  const before = table(
    [
      column('id', 'int unsigned', { nullable: false, autoIncrement: true }),
      column('customer_id', 'int unsigned', { nullable: false }),
      column('status', 'varchar(20)', { nullable: false, default: "'new'" }),
      column('total', 'decimal(12,2)'),
      column('note', 'text'),
    ],
    {
      indexes: [PRIMARY(['id']), index('by_customer', ['customer_id', 'status']), index('by_status', ['status'], { kind: 'unique' })],
      foreignKeys: [foreignKey('orders_customer', ['customer_id'])],
    },
  )
  /** The table with some of it changed. Every part is a copy, so the original stays as it was. */
  const changed = (change: (draft: TableDefinition) => void): TableDefinition => {
    const draft = structuredClone(before)
    change(draft)
    return draft
  }

  it('writes nothing when nothing changed', () => {
    expect(schemaPlan({ kind: 'alter', table: { database: 'shop', table: 'orders' }, before, after: structuredClone(before) }, context)).toEqual({
      statements: [],
      warnings: [],
    })
    // The same type typed another way is not a change either.
    expect(alter(before, changed((draft) => (draft.columns[3].default = 'NULL'))).clauses).toEqual([])
  })

  it('adds a column at the end, in the middle and at the start', () => {
    const after = changed((draft) => {
      draft.columns.push(added(column('placed_at', 'datetime', { nullable: false })), added(column('last', 'int')))
      draft.columns.splice(2, 0, added(column('channel', 'varchar(10)')))
      draft.columns.unshift(added(column('tenant', 'int')))
    })
    expect(alter(before, after)).toEqual({
      clauses: [
        'ADD COLUMN `tenant` int FIRST',
        'ADD COLUMN `channel` varchar(10) AFTER `customer_id`',
        // New columns at the end go there by themselves.
        'ADD COLUMN `placed_at` datetime NOT NULL',
        'ADD COLUMN `last` int',
      ],
      rest: [],
      warnings: [],
    })
  })

  it('drops a column and says what goes with it', () => {
    const after = changed((draft) => {
      draft.columns.splice(4, 1)
    })
    expect(alter(before, after)).toEqual({
      clauses: ['DROP COLUMN `note`'],
      rest: [],
      warnings: ['Dropping `note` deletes every value it holds.'],
    })
  })

  it('renames a column without telling the server the rest of it again', () => {
    const after = changed((draft) => (draft.columns[4].name = 'remark'))
    expect(alter(before, after).clauses).toEqual(['RENAME COLUMN `note` TO `remark`'])
    // A server too old for that is told the whole column.
    expect(alter(before, after, { ...context, renamesColumns: false }).clauses).toEqual(['CHANGE COLUMN `note` `remark` text'])
  })

  it('changes a column, keeping what was not touched', () => {
    const table2 = table([column('name', 'varchar(20)', { nullable: false, comment: 'who', extra: 'COLLATE utf8mb4_bin' })])
    const after = structuredClone(table2)
    after.columns[0].type = 'varchar(50)'
    expect(alter(table2, after).clauses).toEqual(["MODIFY COLUMN `name` varchar(50) COLLATE utf8mb4_bin NOT NULL COMMENT 'who'"])
    after.columns[0].name = 'full_name'
    expect(alter(table2, after).clauses).toEqual([
      "CHANGE COLUMN `name` `full_name` varchar(50) COLLATE utf8mb4_bin NOT NULL COMMENT 'who'",
    ])
  })

  it('moves only the columns that have to move', () => {
    const letters = table(['a', 'b', 'c', 'd', 'e'].map((name) => column(name, 'int')))
    const order = (names: string[]) => table(names.map((name) => letters.columns.find((each) => each.name === name)!))
    // One column taken from the front to the back is one move, not four.
    expect(alter(letters, order(['b', 'c', 'd', 'e', 'a'])).clauses).toEqual(['MODIFY COLUMN `a` int AFTER `e`'])
    expect(alter(letters, order(['e', 'a', 'b', 'c', 'd'])).clauses).toEqual(['MODIFY COLUMN `e` int FIRST'])
    expect(alter(letters, order(['a', 'c', 'b', 'd', 'e'])).clauses).toHaveLength(1)
    // Turned right round, one column can stay and the other four go behind it.
    expect(alter(letters, order(['e', 'd', 'c', 'b', 'a'])).clauses).toEqual([
      'MODIFY COLUMN `d` int AFTER `e`',
      'MODIFY COLUMN `c` int AFTER `d`',
      'MODIFY COLUMN `b` int AFTER `c`',
      'MODIFY COLUMN `a` int AFTER `b`',
    ])
  })

  it('ends with the columns in the order asked for, whatever that order is', () => {
    /** Does to a list of names what MySQL does with the clauses, one after the other. */
    const carriedOut = (names: string[], clauses: string[]) => {
      const list = [...names]
      for (const clause of clauses) {
        const match = /^(ADD|MODIFY) COLUMN `(\w+)` int(?: (FIRST)| AFTER `(\w+)`)?$/.exec(clause)
        if (!match) throw new Error(`Not a clause this test knows: ${clause}`)
        const [, verb, name, first, after] = match
        if (verb === 'MODIFY') list.splice(list.indexOf(name), 1)
        if (first) list.unshift(name)
        else if (after) list.splice(list.indexOf(after) + 1, 0, name)
        else list.push(name)
      }
      return list
    }
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const start = table(names.map((name) => column(name, 'int')))
    // A fixed sequence that looks random, so a failure can be run again.
    let seed = 7
    const next = (below: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % below
    for (let round = 0; round < 300; round++) {
      const wanted = names.filter(() => next(5) > 0)
      for (let at = wanted.length - 1; at > 0; at--) {
        const other = next(at + 1)
        ;[wanted[at], wanted[other]] = [wanted[other], wanted[at]]
      }
      for (let extra = next(3); extra > 0; extra--) wanted.splice(next(wanted.length + 1), 0, `n${round}x${extra}`)
      if (wanted.length === 0) continue
      const after = table(wanted.map((name) => (names.includes(name) ? column(name, 'int') : added(column(name, 'int')))))
      const { clauses } = alter(start, after)
      const drops = clauses.filter((clause) => clause.startsWith('DROP COLUMN'))
      const kept = names.filter((name) => !drops.includes(`DROP COLUMN \`${name}\``))
      expect(carriedOut(kept, clauses.slice(drops.length)), `asked for ${wanted.join(' ')}`).toEqual(wanted)
    }
  })

  it('places a column after another by the name that one will have', () => {
    const letters = table(['a', 'b', 'c'].map((name) => column(name, 'int')))
    const after = table([
      column('b', 'int'),
      column('first', 'int', { was: 'a' }),
      added(column('new', 'int')),
      column('c', 'bigint'),
    ])
    expect(alter(letters, after).clauses).toEqual([
      'CHANGE COLUMN `a` `first` int AFTER `b`',
      'ADD COLUMN `new` int AFTER `first`',
      'MODIFY COLUMN `c` bigint',
    ])
  })

  it('warns when a change of type can lose what the column holds', () => {
    const after = changed((draft) => {
      draft.columns[2].type = 'varchar(5)'
      draft.columns[3].type = 'int'
      draft.columns[3].nullable = false
    })
    expect(alter(before, after)).toEqual({
      clauses: ["MODIFY COLUMN `status` varchar(5) NOT NULL DEFAULT 'new'", 'MODIFY COLUMN `total` int NOT NULL'],
      rest: [],
      warnings: [
        '`status` goes from varchar(20) to varchar(5), which holds less. A value that does not fit is cut short, ' +
          'changed or refused, depending on how strict the server is set to be.',
        '`total` changes from decimal(12,2) to int. Every value is converted, and one that does not fit is cut ' +
          'short, changed or refused, depending on how strict the server is set to be.',
        '`total` will no longer take NULL. If a row holds NULL there, the change is refused or the NULL is ' +
          'replaced, depending on how strict the server is set to be.',
      ],
    })
    expect(alter(before, changed((draft) => (draft.columns[2].type = 'VARCHAR( 60 )'))).warnings).toEqual([])
  })

  it('warns when text is put into a character set that may not hold it', () => {
    /** What is said of a text column whose Extra goes from one thing to another. */
    const said = (from: string, to: string, type = 'varchar(20)') => {
      const start = table([column('name', 'varchar(20)', { extra: from })])
      return alter(start, table([column('name', type, { extra: to })])).warnings
    }
    const lost = 'A character the new one cannot hold is replaced with a question mark or the change is refused, depending on how strict the server is set to be.'
    expect(said('CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', 'CHARACTER SET latin1')).toEqual([
      `\`name\` changes its character set from utf8mb4 to latin1. ${lost}`,
    ])
    // A collation says which set it belongs to. With neither, the column has the table's.
    expect(said('', 'COLLATE latin1_bin')).toEqual([`\`name\` changes its character set from the table's own to latin1. ${lost}`])
    expect(said('CHARSET utf8mb4', '')).toEqual([`\`name\` changes its character set from utf8mb4 to the table's own. ${lost}`])
    expect(said('COLLATE utf8mb4_bin', 'CHARACTER SET utf8')).toEqual([
      `\`name\` changes its character set from utf8mb4 to utf8mb3. ${lost}`,
    ])

    // Nothing is lost going to the set that holds every character, or staying in the same one.
    expect(said('CHARACTER SET latin1', 'CHARACTER SET utf8mb4')).toEqual([])
    expect(said('', 'COLLATE utf8mb4_unicode_ci')).toEqual([])
    expect(said('COLLATE utf8mb4_bin', 'COLLATE utf8mb4_unicode_ci')).toEqual([])
    expect(said('CHARACTER SET utf8 COLLATE utf8_bin', 'CHARACTER SET `utf8mb3`')).toEqual([])
    expect(said('COLLATE latin1_bin', 'COLLATE latin1_bin ON UPDATE CURRENT_TIMESTAMP')).toEqual([])
    // A change of type says what it does by itself, once.
    expect(said('CHARACTER SET latin1', 'CHARACTER SET latin1', 'int')).toEqual([expect.stringContaining('Every value is converted')])
    expect(said('CHARACTER SET utf8mb4', 'CHARACTER SET latin1', 'varchar(5)')).toEqual([expect.stringContaining('holds less')])
  })

  it('renames columns in a chain, a swap or a ring, which the server takes in one statement', () => {
    const letters = table(['a', 'b', 'c'].map((name) => column(name, 'int')), { indexes: [index('by_b', ['b'])] })
    const renamed = (names: Record<string, string>, indexed: string) =>
      table(
        letters.columns.map((each) => ({ ...each, name: names[each.name] ?? each.name })),
        { indexes: [index('by_b', [indexed])] },
      )
    // Each name is the one the column has now, whatever another column is about to be called.
    expect(alter(letters, renamed({ a: 'b', b: 'd' }, 'd')).clauses).toEqual(['RENAME COLUMN `a` TO `b`', 'RENAME COLUMN `b` TO `d`'])
    expect(alter(letters, renamed({ a: 'b', b: 'a' }, 'a')).clauses).toEqual(['RENAME COLUMN `a` TO `b`', 'RENAME COLUMN `b` TO `a`'])
    expect(alter(letters, renamed({ a: 'b', b: 'c', c: 'a' }, 'c')).clauses).toEqual([
      'RENAME COLUMN `a` TO `b`',
      'RENAME COLUMN `b` TO `c`',
      'RENAME COLUMN `c` TO `a`',
    ])
    // The index on what was `b` is the server's to follow, and is not written again.
    expect(alter(letters, renamed({ a: 'b', b: 'a' }, 'a'), { ...context, renamesColumns: false }).clauses).toEqual([
      'CHANGE COLUMN `a` `b` int',
      'CHANGE COLUMN `b` `a` int',
    ])
  })

  it('leaves an index alone that the server keeps up by itself', () => {
    // A renamed column is followed, and a dropped one is taken out of its indexes.
    const after = changed((draft) => {
      draft.columns[2].name = 'state'
      draft.indexes[1].parts = [{ column: 'customer_id' }, { column: 'state' }]
      draft.indexes[2].parts = [{ column: 'state' }]
    })
    expect(alter(before, after).clauses).toEqual(['RENAME COLUMN `status` TO `state`'])

    const dropped = changed((draft) => {
      draft.columns.splice(2, 1)
      draft.indexes[1].parts = [{ column: 'customer_id' }]
      // The index that only had the dropped column is gone with it.
      draft.indexes.splice(2, 1)
    })
    expect(alter(before, dropped).clauses).toEqual(['DROP COLUMN `status`'])
  })

  it('adds, drops, renames and replaces indexes', () => {
    const after = changed((draft) => {
      draft.indexes[1].name = 'customer_status'
      draft.indexes[2].kind = 'index'
      draft.indexes.push(added(index('by_total', ['total'])))
    })
    expect(alter(before, after).clauses).toEqual([
      'DROP INDEX `by_status`',
      'RENAME INDEX `by_customer` TO `customer_status`',
      'ADD INDEX `by_status` (`status`)',
      'ADD INDEX `by_total` (`total`)',
    ])
    expect(alter(before, changed((draft) => draft.indexes.splice(1, 2))).clauses).toEqual([
      'DROP INDEX `by_customer`',
      'DROP INDEX `by_status`',
    ])
  })

  it('changes the primary key', () => {
    const after = changed((draft) => (draft.indexes[0].parts = [{ column: 'id' }, { column: 'customer_id' }]))
    expect(alter(before, after).clauses).toEqual(['DROP PRIMARY KEY', 'ADD PRIMARY KEY (`id`, `customer_id`)'])
    expect(alter(before, changed((draft) => draft.indexes.shift())).clauses).toEqual(['DROP PRIMARY KEY'])
    const none = changed((draft) => draft.indexes.shift())
    const given = changed((draft) => (draft.indexes[0] = added(PRIMARY(['id']))))
    expect(alter(none, given).clauses).toEqual(['ADD PRIMARY KEY (`id`)'])
  })

  it('keeps what an index says beyond its columns when it is replaced', () => {
    const start = table([column('a', 'int'), column('b', 'int')], {
      indexes: [index('k', ['a'], { extra: "USING BTREE COMMENT 'why'" })],
    })
    const after = structuredClone(start)
    after.indexes[0].parts.push({ column: 'b' })
    expect(alter(start, after).clauses).toEqual(['DROP INDEX `k`', "ADD INDEX `k` (`a`, `b`) USING BTREE COMMENT 'why'"])
  })

  it('adds and drops foreign keys in the one statement', () => {
    const after = changed((draft) => {
      draft.foreignKeys = [added(foreignKey('orders_status', ['status'], { references: { database: 'ref', table: 'states', columns: ['code'] }, onUpdate: 'CASCADE' }))]
    })
    expect(alter(before, after)).toEqual({
      clauses: [
        'DROP FOREIGN KEY `orders_customer`',
        'ADD CONSTRAINT `orders_status` FOREIGN KEY (`status`) REFERENCES `ref`.`states` (`code`) ON UPDATE CASCADE',
      ],
      rest: [],
      warnings: [],
    })
  })

  it('takes two statements to replace a foreign key under its own name, and says so', () => {
    const after = changed((draft) => {
      draft.foreignKeys[0].onDelete = 'CASCADE'
      draft.columns.push(added(column('extra', 'int')))
    })
    expect(alter(before, after)).toEqual({
      clauses: ['DROP FOREIGN KEY `orders_customer`', 'ADD COLUMN `extra` int'],
      rest: [
        'ALTER TABLE `shop`.`orders`\n' +
          '  ADD CONSTRAINT `orders_customer` FOREIGN KEY (`customer_id`) REFERENCES `shop`.`customers` (`id`) ON DELETE CASCADE',
      ],
      warnings: [
        'MySQL cannot replace a foreign key in one statement, so `orders_customer` is dropped by the first ' +
          'statement and added again by the second. If the second is refused, the table is left without it.',
      ],
    })
    // Under a new name there is nothing in the way of one statement.
    const renamed = changed((draft) => (draft.foreignKeys[0].name = 'orders_buyer'))
    expect(alter(before, renamed)).toEqual({
      clauses: [
        'DROP FOREIGN KEY `orders_customer`',
        'ADD CONSTRAINT `orders_buyer` FOREIGN KEY (`customer_id`) REFERENCES `shop`.`customers` (`id`)',
      ],
      rest: [],
      warnings: [],
    })
  })

  it('leaves a foreign key alone when only its column was renamed', () => {
    const after = changed((draft) => {
      draft.columns[1].name = 'buyer_id'
      draft.indexes[1].parts = [{ column: 'buyer_id' }, { column: 'status' }]
      draft.foreignKeys[0].columns = ['buyer_id']
    })
    expect(alter(before, after).clauses).toEqual(['RENAME COLUMN `customer_id` TO `buyer_id`'])
  })

  it('renames the table and changes its comment last, and the second statement uses the new name', () => {
    const after = changed((draft) => {
      draft.name = 'purchases'
      draft.comment = "everything that's bought"
      draft.foreignKeys[0].onDelete = 'SET NULL'
    })
    expect(alter(before, after)).toEqual({
      clauses: ['DROP FOREIGN KEY `orders_customer`', "COMMENT = 'everything that''s bought'", 'RENAME TO `shop`.`purchases`'],
      rest: [
        'ALTER TABLE `shop`.`purchases`\n' +
          '  ADD CONSTRAINT `orders_customer` FOREIGN KEY (`customer_id`) REFERENCES `shop`.`customers` (`id`) ON DELETE SET NULL',
      ],
      warnings: [
        expect.stringContaining('MySQL cannot replace a foreign key'),
        'Views and stored code that name `orders` are not changed, and fail until they name `purchases`.',
      ],
    })
  })

  it('refuses a change that names something the table does not have', () => {
    const lost = (change: (draft: TableDefinition) => void) =>
      problem({ kind: 'alter', table: { database: 'shop', table: 'orders' }, before, after: changed(change) })
    expect(lost((draft) => (draft.columns[0].was = 'nope'))).toMatch(/said to have been `nope`/)
    expect(lost((draft) => (draft.indexes[1].was = 'nope'))).toMatch(/has no index called/)
    expect(lost((draft) => (draft.foreignKeys[0].was = 'nope'))).toMatch(/has no foreign key called/)
    expect(lost((draft) => (draft.indexes[1].name = ' '))).toBe('The index that was `by_customer` has no name.')
  })
})

describe('renaming, emptying and dropping', () => {
  const orders = { database: 'shop', table: 'orders' }

  it('writes the statement and says what it costs', () => {
    expect(schemaPlan({ kind: 'rename', table: orders, to: ' purchases ' }, context)).toEqual({
      statements: ['RENAME TABLE `shop`.`orders` TO `shop`.`purchases`'],
      warnings: ['Views and stored code that name `orders` are not changed, and fail until they name `purchases`.'],
    })
    expect(schemaPlan({ kind: 'truncate', table: orders }, context)).toEqual({
      statements: ['TRUNCATE TABLE `shop`.`orders`'],
      warnings: [
        'Every row of `orders` is deleted, and that cannot be undone. Triggers do not run for it, and the ' +
          'numbering of new rows starts over.',
      ],
    })
    expect(schemaPlan({ kind: 'drop', table: orders, view: false }, context)).toEqual({
      statements: ['DROP TABLE `shop`.`orders`'],
      warnings: ['`orders` is deleted with every row in it, and that cannot be undone.'],
    })
    expect(schemaPlan({ kind: 'drop', table: { database: 'shop', table: 'totals' }, view: true }, context)).toEqual({
      statements: ['DROP VIEW `shop`.`totals`'],
      warnings: [],
    })
  })

  it('has nothing to do for a name that is the same, and refuses none', () => {
    expect(schemaPlan({ kind: 'rename', table: orders, to: 'orders' }, context).statements).toEqual([])
    expect(problem({ kind: 'rename', table: orders, to: '  ' })).toBe('Give the table a name.')
  })

  it('quotes a name that needs it', () => {
    expect(schemaPlan({ kind: 'rename', table: { database: 'my db', table: 'a`b' }, to: 'c d' }, context).statements).toEqual([
      'RENAME TABLE `my db`.`a``b` TO `my db`.`c d`',
    ])
  })
})

describe('what a change of type can cost', () => {
  const safe = (before: string, after: string) => expect(typeChangeRisk('c', before, after), `${before} to ${after}`).toBeNull()
  const risky = (before: string, after: string, words: RegExp) =>
    expect(typeChangeRisk('c', before, after), `${before} to ${after}`).toMatch(words)

  it('reads a type however it is typed', () => {
    expect(plainType(' VARCHAR ( 20 ) ')).toBe('varchar(20)')
    expect(plainType('INT  Unsigned')).toBe('int unsigned')
    expect(plainType("ENUM( 'A', 'b c' )")).toBe("enum('A','b c')")
    expect(plainType('decimal(10, 2)')).toBe('decimal(10,2)')
  })

  it('finds nothing to warn of when every value still fits', () => {
    safe('int', 'INT')
    safe('int', 'bigint')
    safe('tinyint(1)', 'int')
    safe('int unsigned', 'bigint')
    safe('smallint unsigned', 'int unsigned')
    safe('varchar(20)', 'varchar(255)')
    safe('char(3)', 'varchar(3)')
    safe('varchar(100)', 'text')
    safe('text', 'longtext')
    safe('varbinary(8)', 'blob')
    safe('decimal(10,2)', 'decimal(12,2)')
    safe('decimal(10,2)', 'decimal(12,4)')
    safe('float', 'double')
    safe('float(7,4)', 'float')
    safe('double', 'double precision')
    safe('datetime', 'datetime(6)')
    safe('date', 'datetime')
    safe("enum('a','b')", "enum('a','b','c')")
    safe('bit(1)', 'bit(8)')
  })

  it('warns when the new type holds less', () => {
    const less = /holds less/
    risky('bigint', 'int', less)
    risky('int', 'int unsigned', less)
    risky('int unsigned', 'int', less)
    risky('varchar(255)', 'varchar(20)', less)
    risky('varchar(10)', 'char(10)', less)
    risky('text', 'varchar(255)', less)
    risky('longtext', 'text', less)
    risky('varchar(20000)', 'text', less)
    risky('decimal(12,2)', 'decimal(10,2)', less)
    risky('decimal(12,4)', 'decimal(12,2)', less)
    risky('double', 'float', less)
    risky('float', 'float(5,2)', less)
    risky('double', 'double(10,2)', less)
    risky('datetime(6)', 'datetime', less)
    risky("enum('a','b')", "enum('a')", less)
    risky('bit(8)', 'bit(1)', less)
  })

  it('warns when the values have to be turned into something else', () => {
    const converted = /Every value is converted/
    risky('varchar(20)', 'int', converted)
    risky('int', 'varchar(20)', converted)
    risky('datetime', 'date', converted)
    risky('datetime', 'timestamp', converted)
    risky('json', 'text', converted)
    risky('int', 'decimal(10,2)', converted)
    risky('something new', 'int', converted)
  })
})

describe('what a server can do', () => {
  it('knows which servers have RENAME COLUMN', () => {
    expect(renamesColumns('8.4.13')).toBe(true)
    expect(renamesColumns('8.0.11')).toBe(true)
    expect(renamesColumns('9.1.0')).toBe(true)
    expect(renamesColumns('5.7.44-log')).toBe(false)
    expect(renamesColumns('10.11.6-MariaDB-1:10.11.6+maria~ubu2204')).toBe(true)
    expect(renamesColumns('5.5.5-10.5.2-MariaDB')).toBe(true)
    expect(renamesColumns('10.5.1-MariaDB')).toBe(false)
    expect(renamesColumns('10.4.32-MariaDB')).toBe(false)
    expect(renamesColumns('11.4.2-MariaDB')).toBe(true)
    expect(renamesColumns('')).toBe(false)
  })
})
