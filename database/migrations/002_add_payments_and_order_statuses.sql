-- =============================================================================
-- Migration: 002_add_payments_and_order_statuses.sql
-- Purpose: Extend orders for online payment tracking (transaction IDs and
--          confirmed / payment_failed statuses) and create the payments table
--          for PhonePe Standard Checkout integration.
-- Target: MariaDB 10.2+ / 12.3.4 (InnoDB Engine, utf8mb4_unicode_ci)
-- Safety:
--   - Preserves all existing orders, payment records, and ENUM values.
--   - Uses MariaDB `IF NOT EXISTS` DDL clauses on ADD COLUMN / ADD KEY /
--     ADD UNIQUE KEY and `CREATE TABLE IF NOT EXISTS` so re-running after a
--     partial failure is safe on MariaDB 10.2+.
--   - DO NOT execute without a verified database backup.
--
-- Partial-Application Detection:
--   Run read-only check before or after execution:
--     SELECT column_name FROM information_schema.columns
--      WHERE table_schema = DATABASE() AND table_name = 'orders'
--        AND column_name IN ('transaction_id','merchant_transaction_id','payment_collected_at');
--     SHOW TABLES LIKE 'payments';
--
-- Manual Rollback Guidance (if needed after verified backup):
--   1) DROP TABLE IF EXISTS payments;
--   2) Remap any orders holding 'confirmed' or 'payment_failed' back to
--      'pending'/'cancelled' before reverting order_status ENUM.
--   3) ALTER TABLE orders
--        DROP INDEX IF EXISTS uq_orders_merchant_transaction_id,
--        DROP INDEX IF EXISTS idx_orders_transaction_id,
--        DROP COLUMN IF EXISTS payment_collected_at,
--        DROP COLUMN IF EXISTS merchant_transaction_id,
--        DROP COLUMN IF EXISTS transaction_id,
--        MODIFY COLUMN order_status ENUM(
--          'pending','processing','shipped','delivered','cancelled'
--        ) NOT NULL DEFAULT 'pending';
-- =============================================================================

ALTER TABLE orders
  MODIFY COLUMN order_status ENUM(
    'pending',
    'confirmed',
    'processing',
    'shipped',
    'delivered',
    'cancelled',
    'payment_failed'
  ) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(128) NULL DEFAULT NULL AFTER payment_status,
  ADD COLUMN IF NOT EXISTS merchant_transaction_id VARCHAR(128) NULL DEFAULT NULL AFTER transaction_id,
  ADD COLUMN IF NOT EXISTS payment_collected_at TIMESTAMP NULL DEFAULT NULL AFTER merchant_transaction_id,
  ADD KEY IF NOT EXISTS idx_orders_transaction_id (transaction_id),
  ADD UNIQUE KEY IF NOT EXISTS uq_orders_merchant_transaction_id (merchant_transaction_id);

CREATE TABLE IF NOT EXISTS payments (
  id VARCHAR(64) NOT NULL,
  order_id VARCHAR(64) NULL,
  customer_id VARCHAR(64) NOT NULL,
  delivery_address_id VARCHAR(64) NOT NULL,
  provider VARCHAR(40) NOT NULL DEFAULT 'phonepe',
  merchant_transaction_id VARCHAR(128) NOT NULL,
  phonepe_order_id VARCHAR(128) NULL DEFAULT NULL,
  gateway_transaction_id VARCHAR(128) NULL DEFAULT NULL,
  idempotency_key VARCHAR(128) NULL DEFAULT NULL,
  subtotal DECIMAL(10, 2) NOT NULL,
  total_savings DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  delivery_fee DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(10, 2) NOT NULL,
  amount_paise BIGINT UNSIGNED NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  status ENUM('initiated', 'pending', 'paid', 'failed', 'refunded') NOT NULL DEFAULT 'initiated',
  checkout_url VARCHAR(1000) NULL DEFAULT NULL,
  checkout_expires_at TIMESTAMP NULL DEFAULT NULL,
  items_snapshot_json JSON NOT NULL,
  delivery_address_snapshot_json JSON NULL,
  gateway_response_json JSON NULL,
  last_verified_state VARCHAR(64) NULL DEFAULT NULL,
  failure_reason VARCHAR(255) NULL DEFAULT NULL,
  last_callback_at TIMESTAMP NULL DEFAULT NULL,
  verified_at TIMESTAMP NULL DEFAULT NULL,
  finalized_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payments_order_id (order_id),
  UNIQUE KEY uq_payments_merchant_transaction_id (merchant_transaction_id),
  UNIQUE KEY uq_payments_customer_idempotency (customer_id, idempotency_key),
  KEY idx_payments_customer_id (customer_id),
  KEY idx_payments_status (status),
  KEY idx_payments_phonepe_order_id (phonepe_order_id),
  KEY idx_payments_gateway_txn_id (gateway_transaction_id),
  CONSTRAINT fk_payments_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_payments_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
