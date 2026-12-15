-- What the plans in this folder are plans of. Each was captured from a real server with
-- dev/sample-data.sql loaded and ANALYZE TABLE run on its tables, through the mysql client
-- (`--silent --raw`), so each file holds exactly what the server answered.
--
-- mysql-8.4 is MySQL 8.4.13. `<name>.json` is `EXPLAIN FORMAT=JSON` and `<name>.analyze.json`
-- is `EXPLAIN ANALYZE FORMAT=JSON`, both with `explain_json_format_version = 2`.
-- `update.tree.txt` is `EXPLAIN FORMAT=TREE`.
--
-- mysql-8.0 is MySQL 8.0.45. `<name>.json` is `EXPLAIN FORMAT=JSON`, which is the same there as
-- on 8.4 with `explain_json_format_version = 1`, the default. `<name>.tree.txt` is
-- `EXPLAIN FORMAT=TREE` and `<name>.analyze.txt` is `EXPLAIN ANALYZE`.
--
-- insert.analyze.json in mysql-8.4 shows that MySQL plans an INSERT without running it, even under
-- EXPLAIN ANALYZE: the row was not added.
--
-- join-index is join-hash after `CREATE INDEX customers_full_name ON customers (full_name)`.

-- scan-filter
SELECT * FROM orders WHERE status = 'paid';
-- join-hash, join-index
SELECT a.email, b.email FROM customers a JOIN customers b ON b.full_name = a.full_name AND b.id <> a.id;
-- sort-limit
SELECT * FROM orders ORDER BY total DESC LIMIT 10;
-- group
SELECT status, COUNT(*), SUM(total) FROM orders GROUP BY status;
-- semijoin
SELECT * FROM customers WHERE id IN (SELECT customer_id FROM orders WHERE total > 800);
-- union
SELECT id FROM customers WHERE country = 'JP' UNION SELECT customer_id FROM orders WHERE status = 'refunded';
-- cte
WITH big AS (SELECT customer_id, SUM(total) AS s FROM orders GROUP BY customer_id)
SELECT c.email, big.s FROM big JOIN customers c ON c.id = big.customer_id WHERE big.s > 5000;
-- view
SELECT * FROM customer_totals WHERE lifetime_value > 10000;
-- window
SELECT id, total, RANK() OVER (PARTITION BY status ORDER BY total DESC) AS r FROM orders;
-- range
SELECT * FROM orders WHERE placed_at >= '2025-06-01' AND placed_at < '2025-06-08';
-- covering
SELECT customer_id FROM orders ORDER BY customer_id;
-- no-table
SELECT 1 + 1;
-- impossible
SELECT * FROM orders WHERE 1 = 0;
-- select-subquery
SELECT c.id, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS n FROM customers c;
-- update
UPDATE orders SET notes = 'x' WHERE status = 'refunded';
-- delete
DELETE FROM orders WHERE id = -1;
-- insert
INSERT INTO products (sku, name, price) VALUES ('X-1', 'Y', 1);
-- multi-update
UPDATE orders o JOIN customers c ON c.id = o.customer_id SET o.notes = 'y' WHERE c.country = 'NG' AND o.id = -1;
