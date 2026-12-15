import { describe, expect, it } from 'vitest'
import type { ParameterInfo, ProgramRef } from '@shared/driver'
import {
  callScript,
  definerOf,
  dropProgramPlan,
  eventSchedule,
  qualifiedDefinition,
  sameSqlMode,
  sourceScript,
  type SourceContext,
} from './programs'

const procedure: ProgramRef = { database: 'shop', kind: 'procedure', name: 'customer_orders' }

/** What MySQL 8.4 answers to SHOW CREATE PROCEDURE, in part. */
const PROCEDURE = `CREATE DEFINER=\`root\`@\`localhost\` PROCEDURE \`customer_orders\`(IN p_customer_id INT UNSIGNED)
    READS SQL DATA
BEGIN
  SELECT id FROM orders WHERE customer_id = p_customer_id;
END`

const quiet: SourceContext = {
  sqlMode: { program: 'STRICT_TRANS_TABLES', session: 'STRICT_TRANS_TABLES' },
  mode: { backslashEscapes: true },
}

describe('putting the database into a definition', () => {
  it('writes the name in full, and leaves the rest as the server wrote it', () => {
    expect(qualifiedDefinition(PROCEDURE, procedure)).toBe(
      PROCEDURE.replace('PROCEDURE `customer_orders`', 'PROCEDURE `shop`.`customer_orders`'),
    )
  })

  it('does it for each kind, with or without a definer', () => {
    const trigger: ProgramRef = { database: 'shop', kind: 'trigger', name: 'price_check' }
    expect(
      qualifiedDefinition('CREATE TRIGGER price_check BEFORE UPDATE ON `products` FOR EACH ROW SET @a = 1', trigger),
    ).toBe('CREATE TRIGGER `shop`.`price_check` BEFORE UPDATE ON `products` FOR EACH ROW SET @a = 1')
    const event: ProgramRef = { database: 'shop', kind: 'event', name: 'nightly' }
    expect(
      qualifiedDefinition("CREATE DEFINER='ops'@'10.0.0.%' EVENT `nightly` ON SCHEDULE EVERY 1 DAY DO DO 1", event),
    ).toBe("CREATE DEFINER='ops'@'10.0.0.%' EVENT `shop`.`nightly` ON SCHEDULE EVERY 1 DAY DO DO 1")
  })

  it('quotes names that hold a backtick, or a dot', () => {
    const odd: ProgramRef = { database: 'my.db', kind: 'function', name: 'a`b' }
    expect(qualifiedDefinition('CREATE FUNCTION `a``b`() RETURNS int RETURN 1', odd)).toBe(
      'CREATE FUNCTION `my.db`.`a``b`() RETURNS int RETURN 1',
    )
  })

  it('keeps a name that is in full already, when it is the right one', () => {
    const inFull = 'CREATE PROCEDURE `shop`.`customer_orders`() SELECT 1'
    expect(qualifiedDefinition(inFull, procedure)).toBe(inFull)
    expect(qualifiedDefinition('CREATE PROCEDURE `other`.`customer_orders`() SELECT 1', procedure)).toBeNull()
  })

  it('will not guess at a definition of something else, or of another kind', () => {
    expect(qualifiedDefinition('CREATE PROCEDURE `refund`() SELECT 1', procedure)).toBeNull()
    expect(qualifiedDefinition('CREATE FUNCTION `customer_orders`() RETURNS int RETURN 1', procedure)).toBeNull()
    expect(qualifiedDefinition('SELECT 1', procedure)).toBeNull()
  })
})

describe('the definer of a definition', () => {
  it('reads it the way CURRENT_USER() writes one', () => {
    expect(definerOf(PROCEDURE)).toBe('root@localhost')
    expect(definerOf("CREATE DEFINER='o''neil'@'%' PROCEDURE p() SELECT 1")).toBe("o'neil@%")
    expect(definerOf('CREATE DEFINER=`we``ird`@`%` EVENT e ON SCHEDULE EVERY 1 DAY DO DO 1')).toBe('we`ird@%')
    expect(definerOf('CREATE PROCEDURE p() SELECT 1')).toBeNull()
  })
})

describe('the statements that make a program again', () => {
  it('drops it, then makes it, both in full', () => {
    const script = sourceScript(procedure, PROCEDURE, quiet)
    expect(script.statements).toEqual([
      'DROP PROCEDURE IF EXISTS `shop`.`customer_orders`',
      qualifiedDefinition(PROCEDURE, procedure),
    ])
    expect(script.notes).toEqual([
      'MySQL cannot change a procedure in place, so it is dropped and made again.',
      'If the CREATE fails, the procedure is gone until it runs.',
    ])
  })

  it('moves the session to the database first when the name cannot be put into the definition', () => {
    const odd = 'CREATE /* hand-written */ PROCEDURE customer_orders() SELECT 1'
    expect(sourceScript(procedure, odd, quiet).statements).toEqual([
      'USE `shop`',
      'DROP PROCEDURE IF EXISTS `shop`.`customer_orders`',
      odd,
    ])
  })

  it('says an event is dropped so that all of it can be changed, since MySQL could alter some of it', () => {
    const event: ProgramRef = { database: 'shop', kind: 'event', name: 'nightly' }
    const script = sourceScript(event, 'CREATE EVENT `nightly` ON SCHEDULE EVERY 1 DAY DO DO 1', {
      ...quiet,
      timeZone: { program: 'SYSTEM', session: 'SYSTEM' },
    })
    expect(script.statements[0]).toBe('DROP EVENT IF EXISTS `shop`.`nightly`')
    expect(script.notes[0]).toBe('The event is dropped and made again, so that any part of it can be changed.')
  })

  it('says what making it again in this session would not keep', () => {
    const script = sourceScript(procedure, PROCEDURE, {
      sqlMode: { program: "ANSI_QUOTES,IT'S", session: 'STRICT_TRANS_TABLES' },
      timeZone: { program: '+02:00', session: 'SYSTEM' },
      foreignDefiner: 'root@localhost',
      triggersAfter: { table: 'products', timing: 'after', event: 'insert' },
      mode: { backslashEscapes: true },
    })
    expect(script.notes.slice(2)).toEqual([
      'Its definer is root@localhost. Making it again with that definer takes the SET_ANY_DEFINER privilege ' +
        '(SET_USER_ID before MySQL 8.2), which this user does not appear to have, and without it the CREATE ' +
        'fails after the DROP has run. Take DEFINER out of the CREATE to make it with this user as its definer.',
      "It was made under another sql_mode than this connection's. To make it again the same way, run this first:\n" +
        "SET SESSION sql_mode = 'ANSI_QUOTES,IT''S';",
      "Its times are in the time zone '+02:00', not this connection's. To make it again with the same times, " +
        "run this first:\nSET SESSION time_zone = '+02:00';",
      'Another trigger runs after an insert into `products` after this one. Made again, this one runs last of ' +
        'them. FOLLOWS or PRECEDES in the CREATE puts it back in its place.',
    ])
  })
})

describe('comparing sql_modes', () => {
  it('ignores their order, and the IGNORE_SPACE that every session of this driver has', () => {
    expect(sameSqlMode('STRICT_TRANS_TABLES,NO_ZERO_DATE', 'IGNORE_SPACE,NO_ZERO_DATE,STRICT_TRANS_TABLES')).toBe(true)
    expect(sameSqlMode('', 'IGNORE_SPACE')).toBe(true)
    expect(sameSqlMode('ANSI_QUOTES,STRICT_TRANS_TABLES', 'IGNORE_SPACE,STRICT_TRANS_TABLES')).toBe(false)
  })
})

describe('the statements that run a procedure or a function', () => {
  const parameter = (name: string, mode: ParameterInfo['mode'], dataType: string): ParameterInfo => ({
    name,
    mode,
    dataType,
  })

  it('calls one that takes nothing as it is, with nothing to say', () => {
    expect(callScript(procedure, [])).toEqual({ statements: ['CALL `shop`.`customer_orders`()'], notes: [] })
  })

  it('holds the place of each value with the name of its parameter, and its type beside it', () => {
    const script = callScript(procedure, [parameter('p_customer_id', 'in', 'int unsigned')])
    expect(script.statements).toEqual(['CALL `shop`.`customer_orders`(p_customer_id /* int unsigned */)'])
    expect(script.notes).toEqual(["Put a value in place of each parameter's name, then run it."])
  })

  it('puts each of several on a line of its own, and reads what comes back out into user variables', () => {
    const script = callScript({ ...procedure, name: 'adjust' }, [
      parameter('p_order_id', 'in', 'bigint unsigned'),
      parameter('p_balance', 'inout', 'decimal(12,2)'),
      parameter('p_refunded', 'out', 'decimal(12,2)'),
    ])
    expect(script.statements).toEqual([
      'SET @p_balance = p_balance /* decimal(12,2) */',
      'CALL `shop`.`adjust`(\n  p_order_id /* bigint unsigned */,\n  @p_balance /* INOUT decimal(12,2) */,\n  @p_refunded /* OUT decimal(12,2) */\n)',
      'SELECT @p_balance, @p_refunded',
    ])
    expect(script.notes).toEqual([
      "Put a value in place of each parameter's name, then run it.",
      'What it gives back in @p_balance, @p_refunded is shown by the SELECT after the CALL.',
    ])
  })

  it('needs nothing filled in when every parameter only gives a value back', () => {
    expect(callScript(procedure, [parameter('total', 'out', 'int')]).notes).toEqual([
      'What it gives back in @total is shown by the SELECT after the CALL.',
    ])
  })

  it('selects a function, under its own name', () => {
    const fn: ProgramRef = { database: 'shop', kind: 'function', name: 'order_total' }
    expect(callScript(fn, [parameter('p_order_id', 'in', 'bigint unsigned')]).statements).toEqual([
      'SELECT `shop`.`order_total`(p_order_id /* bigint unsigned */) AS `order_total`',
    ])
  })

  it('quotes a name that is not a plain word, and keeps a type from ending its comment', () => {
    const script = callScript(procedure, [parameter('my value', 'in', "enum('*/','b')"), parameter('2nd', 'out', 'int')])
    expect(script.statements).toEqual([
      "CALL `shop`.`customer_orders`(\n  `my value` /* enum('* /','b') */,\n  @`2nd` /* OUT int */\n)",
      'SELECT @`2nd`',
    ])
  })

  it('quotes a name that MySQL would read as a value, so that it still fails until one is put in', () => {
    const script = callScript(procedure, [
      parameter('null', 'in', 'int'),
      parameter('Current_Date', 'inout', 'date'),
      parameter('nullable', 'in', 'int'),
    ])
    expect(script.statements).toEqual([
      'SET @`Current_Date` = `Current_Date` /* date */',
      'CALL `shop`.`customer_orders`(\n  `null` /* int */,\n  @`Current_Date` /* INOUT date */,\n  nullable /* int */\n)',
      'SELECT @`Current_Date`',
    ])
  })
})

describe('the schedule of an event', () => {
  it('says how often a recurring one runs, or when a one-off one does', () => {
    expect(eventSchedule('RECURRING', null, '1', 'DAY')).toBe('every 1 day')
    expect(eventSchedule('RECURRING', null, '1:30', 'HOUR_MINUTE')).toBe('every 1:30 hour_minute')
    expect(eventSchedule('ONE TIME', '2026-01-01 03:00:00', null, null)).toBe('at 2026-01-01 03:00:00')
  })
})

describe('dropping a program', () => {
  it('drops it by its full name, and says what goes with it', () => {
    expect(dropProgramPlan(procedure)).toEqual({
      statements: ['DROP PROCEDURE `shop`.`customer_orders`'],
      warnings: ['`customer_orders` is deleted, and that cannot be undone. Anything that calls it fails from then on.'],
    })
    expect(dropProgramPlan({ database: 'shop', kind: 'trigger', name: 't' }).warnings[0]).toMatch(
      /Changes to its table no longer set it off/,
    )
    expect(dropProgramPlan({ database: 'shop', kind: 'event', name: 'e' }).statements).toEqual(['DROP EVENT `shop`.`e`'])
  })
})
