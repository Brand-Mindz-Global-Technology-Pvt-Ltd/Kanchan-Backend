-- Coupon Management 007 read-only preflight. Do not execute the migration from this file.
-- Run these SELECT/SHOW statements manually against an isolated clone before review.

SELECT DATABASE() AS database_name;
SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('customers','orders','payments','coupons','coupon_usage','coupon_reservations');

SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME, IS_NULLABLE
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('customers','orders','payments','coupons','coupon_usage','coupon_reservations')
ORDER BY TABLE_NAME, ORDINAL_POSITION;

SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS indexed_columns
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('orders','payments','coupons','coupon_usage','coupon_reservations')
GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
ORDER BY TABLE_NAME, INDEX_NAME;

SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('coupon_usage','coupon_reservations')
ORDER BY TABLE_NAME, CONSTRAINT_NAME;

-- Stop before migration if any target table/column/index already exists with an incompatible definition,
-- if any referenced ID has a different type/length/charset/collation, or if any required parent table
-- is not InnoDB. Do not blindly rerun a partially applied migration; restore the reviewed backup or
-- create a corrective migration after reconciling the reported state.