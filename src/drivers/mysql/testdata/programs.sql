-- Two procedures, a function, a trigger and an event, as the sample shop has them.
-- Written for the mysql client: each statement ends with ;; after the DELIMITER line.
-- The trigger needs a `products` table with a `price` column.
DELIMITER ;;

CREATE PROCEDURE customer_orders(IN p_customer_id INT UNSIGNED, IN p_status VARCHAR(20))
  READS SQL DATA
  COMMENT 'Orders of one customer, newest first. A NULL status means every order.'
BEGIN
  SELECT id, status, total, placed_at
  FROM orders
  WHERE customer_id = p_customer_id
    AND (p_status IS NULL OR status = p_status)
  ORDER BY placed_at DESC;
END;;

CREATE PROCEDURE refund_order(IN p_order_id BIGINT UNSIGNED, OUT p_refunded DECIMAL(12, 2))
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
END;;

CREATE FUNCTION order_total(p_order_id BIGINT UNSIGNED) RETURNS DECIMAL(12, 2)
  READS SQL DATA
  COMMENT 'What the items of an order add up to.'
RETURN (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM order_items WHERE order_id = p_order_id);;

CREATE TRIGGER products_price_check BEFORE UPDATE ON products FOR EACH ROW
BEGIN
  IF NEW.price < 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A price cannot be negative.';
  END IF;
END;;

CREATE EVENT deactivate_idle_customers
  ON SCHEDULE EVERY 1 DAY STARTS '2026-01-01 03:00:00'
  DISABLE
  COMMENT 'Switched off. Marks customers with no order in a year as inactive.'
  DO
    UPDATE customers c
    SET c.is_active = 0
    WHERE c.is_active = 1
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.placed_at > NOW() - INTERVAL 1 YEAR);;

DELIMITER ;
