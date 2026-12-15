-- Migration 006 read-only preflight. Run on an isolated clone, never production.
-- This script does not create tables, indexes, constraints, or data changes.
SELECT DATABASE() AS database_name;

-- 1) High-level state. CONFLICTING means an expected object exists with a
-- different definition, or legacy cart rows would collide under the new key.
SELECT CASE
  WHEN (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'variant_type') = 0
   AND (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants') = 0
   AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name IN ('variant_id','cart_identity_key')) = 0
   AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'order_items' AND column_name = 'variant_id') = 0
    THEN 'UNAPPLIED'
  WHEN (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'variant_type' AND column_type = 'enum(''None'',''Size'',''Weight'',''Volume'')' AND is_nullable = 'NO' AND column_default = 'None' AND extra = '') = 1
   AND (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants' AND engine = 'InnoDB') = 1
   AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'variant_id' AND column_type = 'varchar(64)' AND is_nullable = 'YES') = 1
   AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'cart_identity_key' AND column_type = 'varchar(128)' AND extra LIKE '%GENERATED%' AND generation_expression IS NOT NULL) = 1
   AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'order_items' AND column_name = 'variant_id' AND column_type = 'varchar(64)' AND is_nullable = 'YES') = 1
   AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND index_name = 'uq_cart_customer_identity_pot' AND non_unique = 0) = 1
   AND (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE() AND constraint_name = 'fk_product_variants_product' AND delete_rule = 'CASCADE' AND update_rule = 'CASCADE') = 1
   AND (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE() AND constraint_name IN ('fk_cart_variant','fk_order_items_variant') AND delete_rule = 'RESTRICT' AND update_rule = 'RESTRICT') = 2
    THEN 'FULLY_APPLIED'
  WHEN ((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'variant_type') = 1
        AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'variant_type' AND column_type = 'enum(''None'',''Size'',''Weight'',''Volume'')' AND is_nullable = 'NO' AND column_default = 'None' AND extra = '') = 0)
    OR ((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'cart_identity_key') = 1
        AND (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'cart_identity_key' AND column_type = 'varchar(128)' AND extra LIKE '%GENERATED%' AND generation_expression IS NOT NULL) = 0)
    OR ((SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants') = 1
        AND (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants' AND engine = 'InnoDB') = 0)
    OR ((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'cart_identity_key') = 1
        AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND index_name = 'uq_cart_customer_product_variant_pot') > 0)
    THEN 'CONFLICTING'  WHEN (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN ('products','cart_items','order_items') AND column_name IN ('variant_type','variant_id','cart_identity_key')) > 0
    OR (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants') > 0
    THEN 'PARTIALLY_APPLIED'
  ELSE 'UNAPPLIED'
END AS migration_state;

-- 2) Exact column definitions, including defaults and generated expressions.
SELECT table_name, column_name, ordinal_position, column_type, is_nullable,
       column_default, extra, generation_expression
FROM information_schema.columns
WHERE table_schema = DATABASE()
  AND ((table_name = 'products' AND column_name = 'variant_type')
    OR (table_name = 'cart_items' AND column_name IN ('variant_id','cart_identity_key'))
    OR (table_name = 'order_items' AND column_name = 'variant_id'))
ORDER BY table_name, ordinal_position;

-- 3) Exact product_variants columns and table options.
SELECT table_name, engine, table_collation
FROM information_schema.tables
WHERE table_schema = DATABASE() AND table_name = 'product_variants';
SELECT table_name, column_name, ordinal_position, column_type, is_nullable,
       column_default, extra, generation_expression
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'product_variants'
ORDER BY ordinal_position;

-- 4) Indexes. Verify no old label-only cart unique index remains.
SELECT table_name, index_name, non_unique, seq_in_index, column_name,
       collation, sub_part
FROM information_schema.statistics
WHERE table_schema = DATABASE()
  AND ((table_name = 'product_variants' AND index_name IN ('PRIMARY','uq_product_variants_label','idx_product_variants_product','idx_product_variants_stock','idx_product_variants_active_stock'))
    OR (table_name = 'cart_items' AND index_name IN ('uq_cart_customer_identity_pot','uq_cart_customer_product_variant_pot','idx_cart_variant_id'))
    OR (table_name = 'order_items' AND index_name = 'idx_order_variant_id'))
ORDER BY table_name, index_name, seq_in_index;

-- 5) Foreign keys and check constraints.
SELECT constraint_name, table_name, referenced_table_name, delete_rule, update_rule
FROM information_schema.referential_constraints
WHERE constraint_schema = DATABASE()
  AND constraint_name IN ('fk_product_variants_product','fk_cart_variant','fk_order_items_variant')
ORDER BY constraint_name;
SELECT tc.table_name, tc.constraint_name, tc.constraint_type, cc.check_clause
FROM information_schema.table_constraints tc
LEFT JOIN information_schema.check_constraints cc
  ON cc.constraint_schema = tc.constraint_schema AND cc.constraint_name = tc.constraint_name
WHERE tc.constraint_schema = DATABASE()
  AND tc.constraint_name IN ('chk_product_variants_price','chk_product_variants_original_price','chk_product_variants_stock')
ORDER BY tc.table_name, tc.constraint_name;

-- 6) Data blockers before adding the generated unique key/FKs.
-- This legacy-key check is valid before and after 006. Existing duplicates
-- must be reconciled before the unique generated key is added.
SELECT customer_id, product_id, variant, pot_type, COUNT(*) AS duplicate_count
FROM cart_items
GROUP BY customer_id, product_id, variant, pot_type
HAVING COUNT(*) > 1;

-- These checks are conditional so an UNAPPLIED database does not fail because
-- the additive columns/tables are not present yet. PREPARE/EXECUTE is read-only.
SET @has_cart_variant_id = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cart_items' AND column_name = 'variant_id');
SET @has_order_variant_id = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'order_items' AND column_name = 'variant_id');
SET @has_variant_table = (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'product_variants');
SET @sql = IF(@has_cart_variant_id = 1 AND @has_variant_table = 1,
  'SELECT c.id AS cart_item_id, c.variant_id FROM cart_items c LEFT JOIN product_variants v ON v.id = c.variant_id WHERE c.variant_id IS NOT NULL AND v.id IS NULL',
  'SELECT CAST(NULL AS CHAR) AS cart_item_id, CAST(NULL AS CHAR) AS variant_id WHERE 1 = 0');
PREPARE preflight_cart_orphans FROM @sql;
EXECUTE preflight_cart_orphans;
DEALLOCATE PREPARE preflight_cart_orphans;
SET @sql = IF(@has_order_variant_id = 1 AND @has_variant_table = 1,
  'SELECT oi.id AS order_item_id, oi.variant_id FROM order_items oi LEFT JOIN product_variants v ON v.id = oi.variant_id WHERE oi.variant_id IS NOT NULL AND v.id IS NULL',
  'SELECT CAST(NULL AS CHAR) AS order_item_id, CAST(NULL AS CHAR) AS variant_id WHERE 1 = 0');
PREPARE preflight_order_orphans FROM @sql;
EXECUTE preflight_order_orphans;
DEALLOCATE PREPARE preflight_order_orphans;

-- Recovery guidance:
-- UNAPPLIED: take a verified backup, run this preflight again, then apply 006 once.
-- PARTIALLY_APPLIED or CONFLICTING: stop; do not rerun 006. Compare the exact
-- definitions above with 006, preserve data, and have an operator produce a
-- reviewed reconciliation ALTER script. Resolve duplicate identities and orphan
-- variant references before adding unique indexes or foreign keys.
-- FULLY_APPLIED: do not rerun 006; record it as applied in the migration ledger.