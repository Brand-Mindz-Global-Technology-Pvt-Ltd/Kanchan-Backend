-- Migration 006 recovery: only the confirmed unapplied changes.
-- Production state assumed by this script:
--   products.variant_type exists
--   product_variants exists
--   cart_items.variant_id and cart_identity_key are absent
--   order_items.variant_id is absent
-- Do not run the DDL below until the first query confirms the old cart index exists.
-- This script intentionally does not recreate or alter products.variant_type or product_variants.

SELECT
  TABLE_NAME,
  INDEX_NAME,
  NON_UNIQUE,
  GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS indexed_columns
FROM information_schema.statistics
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'cart_items'
  AND INDEX_NAME = 'uq_cart_customer_product_variant_pot'
GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE;

-- Manual gate: the query above must return uq_cart_customer_product_variant_pot
-- with indexed_columns = customer_id,product_id,variant,pot_type.
-- Stop if it does not. Resolve the schema state before continuing.

-- Create the generated identity and replace the legacy label-only uniqueness.
-- This is deliberately separate from the foreign key because MariaDB does not
-- allow a stored generated column to depend on a column affected by ON UPDATE CASCADE.
ALTER TABLE cart_items
  ADD COLUMN variant_id VARCHAR(64) NULL AFTER product_id,
  ADD COLUMN cart_identity_key VARCHAR(128)
    AS (IF(variant_id IS NOT NULL,
           CONCAT('variant:', variant_id),
           CONCAT('label:', variant))) STORED,
  DROP INDEX uq_cart_customer_product_variant_pot,
  ADD UNIQUE KEY uq_cart_customer_identity_pot
    (customer_id, product_id, cart_identity_key, pot_type),
  ADD KEY idx_cart_variant_id (variant_id);

ALTER TABLE cart_items
  ADD CONSTRAINT fk_cart_variant
    FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE order_items
  ADD COLUMN variant_id VARCHAR(64) NULL AFTER product_id,
  ADD KEY idx_order_variant_id (variant_id);

ALTER TABLE order_items
  ADD CONSTRAINT fk_order_items_variant
    FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;