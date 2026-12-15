-- Migration 006: additive product variants and stable cart/order references.
-- Run 006_preflight.sql first on an isolated clone. Do not run this file against
-- a partially-applied database without reconciling the reported conflicts.
ALTER TABLE products
  ADD COLUMN variant_type ENUM('None', 'Size', 'Weight', 'Volume') NOT NULL DEFAULT 'None' AFTER stock;

CREATE TABLE product_variants (
  id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  label VARCHAR(100) NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  original_price DECIMAL(10, 2) NULL,
  stock INT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  deactivated_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_product_variants_label (product_id, label),
  KEY idx_product_variants_product (product_id),
  KEY idx_product_variants_stock (product_id, stock),
  KEY idx_product_variants_active_stock (product_id, is_active, stock),
  CONSTRAINT fk_product_variants_product FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT chk_product_variants_price CHECK (price > 0),
  CONSTRAINT chk_product_variants_original_price CHECK (original_price IS NULL OR original_price >= price),
  CONSTRAINT chk_product_variants_stock CHECK (stock >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Keep generated-column creation separate from the foreign key. MariaDB rejects
-- a stored generated column when its source column is affected by ON UPDATE CASCADE.
ALTER TABLE cart_items
  ADD COLUMN variant_id VARCHAR(64) NULL AFTER product_id,
  ADD COLUMN cart_identity_key VARCHAR(128) AS (IF(variant_id IS NOT NULL, CONCAT('variant:', variant_id), CONCAT('label:', variant))) STORED,
  DROP INDEX uq_cart_customer_product_variant_pot,
  ADD UNIQUE KEY uq_cart_customer_identity_pot (customer_id, product_id, cart_identity_key, pot_type),
  ADD KEY idx_cart_variant_id (variant_id);

ALTER TABLE cart_items
  ADD CONSTRAINT fk_cart_variant FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE order_items
  ADD COLUMN variant_id VARCHAR(64) NULL AFTER product_id,
  ADD KEY idx_order_variant_id (variant_id),
  ADD CONSTRAINT fk_order_items_variant FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;