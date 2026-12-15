import { describe, expect, it } from 'vitest'
import type { ProgramInfo } from '@shared/driver'
import { commentLines, programDetail, programSummary, programTabText, treeProgramOrder } from './programs'
import { splitStatements } from './sql'

const customerOrders: ProgramInfo = {
  kind: 'procedure',
  name: 'customer_orders',
  parameters: [
    { name: 'p_customer_id', mode: 'in', dataType: 'int unsigned' },
    { name: 'p_status', mode: 'in', dataType: 'varchar(20)' },
  ],
  comment: 'Orders of one customer.',
}
const orderTotal: ProgramInfo = {
  kind: 'function',
  name: 'order_total',
  parameters: [{ name: 'p_order_id', mode: 'in', dataType: 'bigint unsigned' }],
  returns: 'decimal(12,2)',
  comment: '',
}
const priceCheck: ProgramInfo = { kind: 'trigger', name: 'price_check', table: 'products', timing: 'before', event: 'update' }
const nightly: ProgramInfo = { kind: 'event', name: 'nightly', schedule: 'every 1 day', enabled: false, comment: '' }

describe('programs in the tree', () => {
  it('come group by group, each group in the order the driver gave', () => {
    const order = treeProgramOrder([nightly, orderTotal, { ...customerOrders, name: 'z' }, priceCheck, customerOrders])
    expect(order.map((program) => `${program.kind} ${program.name}`)).toEqual([
      'procedure z',
      'procedure customer_orders',
      'function order_total',
      'trigger price_check',
      'event nightly',
    ])
  })

  it('show what each takes or does beside its name', () => {
    expect(programDetail(customerOrders)).toBe('(p_customer_id, p_status)')
    expect(programDetail(orderTotal)).toBe('decimal(12,2)')
    expect(programDetail(priceCheck)).toBe('before update on products')
    expect(programDetail(nightly)).toBe('switched off')
    expect(programDetail({ ...nightly, enabled: true })).toBe('every 1 day')
  })

  it('describe themselves in full when pointed at', () => {
    expect(programSummary(customerOrders)).toBe(
      'customer_orders(IN p_customer_id int unsigned, IN p_status varchar(20))\nOrders of one customer.',
    )
    expect(programSummary(orderTotal)).toBe('order_total(p_order_id bigint unsigned) RETURNS decimal(12,2)')
    expect(programSummary(priceCheck)).toBe('price_check: runs before each update of a row in products')
    expect(programSummary(nightly)).toBe('nightly: runs every 1 day, but is switched off')
  })
})

describe('comments', () => {
  it('break between words to stay narrow, and keep each paragraph on lines of its own', () => {
    expect(commentLines('one two three four\nfive', 13)).toBe('-- one two\n-- three four\n-- five')
    expect(commentLines('a-very-long-word that', 5)).toBe('-- a-very-long-word\n-- that')
  })
})

/** What MySQL 8.4 answers to SHOW CREATE for each kind, with the name put in full as the driver does. */
const DEFINITIONS = [
  `CREATE DEFINER=\`root\`@\`localhost\` PROCEDURE \`shop\`.\`refund_order\`(IN p_order_id BIGINT UNSIGNED, OUT p_refunded DECIMAL(12, 2))
    MODIFIES SQL DATA
    COMMENT 'Marks an order refunded, and gives back what it came to.'
BEGIN
  DECLARE v_status VARCHAR(20);
  SELECT status, total INTO v_status, p_refunded FROM orders WHERE id = p_order_id FOR UPDATE;
  IF v_status IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'There is no such order.';
  ELSEIF v_status = 'refunded' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'That order was refunded already.';
  END IF;
  UPDATE orders SET status = 'refunded' WHERE id = p_order_id;
END`,
  `CREATE DEFINER=\`root\`@\`localhost\` FUNCTION \`shop\`.\`order_total\`(p_order_id BIGINT UNSIGNED) RETURNS decimal(12,2)
    READS SQL DATA
    COMMENT 'What the items of an order add up to.'
RETURN (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM order_items WHERE order_id = p_order_id)`,
  `CREATE DEFINER=\`root\`@\`localhost\` TRIGGER \`shop\`.\`products_price_check\` BEFORE UPDATE ON \`products\` FOR EACH ROW BEGIN
  IF NEW.price < 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A price cannot be negative.';
  END IF;
END`,
  `CREATE DEFINER=\`root\`@\`localhost\` EVENT \`shop\`.\`deactivate_idle_customers\` ON SCHEDULE EVERY 1 DAY STARTS '2026-01-01 03:00:00' ON COMPLETION NOT PRESERVE DISABLE COMMENT 'Switched off. Marks customers with no order in a year as inactive.' DO UPDATE customers c
    SET c.is_active = 0
    WHERE c.is_active = 1
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.placed_at > NOW() - INTERVAL 1 YEAR)`,
]

describe('the text of a tab opened on a program', () => {
  it('says what to know as comments above the statements, and how to run them all', () => {
    const text = programTabText(
      { statements: ['DROP PROCEDURE IF EXISTS `shop`.`p`', 'CREATE PROCEDURE `shop`.`p`() SELECT 1'], notes: ['Know this.'] },
      'Ctrl+Shift+Enter',
    )
    expect(text).toBe(
      '-- Know this.\n-- Run all (Ctrl+Shift+Enter) runs them in order.\n\n' +
        'DROP PROCEDURE IF EXISTS `shop`.`p`;\n\nCREATE PROCEDURE `shop`.`p`() SELECT 1;\n',
    )
  })

  it('leaves out the comments when there is nothing to say', () => {
    expect(programTabText({ statements: ['CALL `shop`.`p`()'], notes: [] }, 'Ctrl+Shift+Enter')).toBe('CALL `shop`.`p`();\n')
  })

  it.each(DEFINITIONS.map((definition) => [definition.split('\n')[0].slice(0, 60), definition]))(
    'splits back into the statements it was made of: %s',
    (_name, definition) => {
      const drop = 'DROP PROCEDURE IF EXISTS `shop`.`x`'
      const text = programTabText({ statements: [drop, definition], notes: ['A note; with a semicolon.'] }, 'Ctrl+Shift+Enter')
      expect(splitStatements(text)).toEqual([drop, definition])
    },
  )
})
