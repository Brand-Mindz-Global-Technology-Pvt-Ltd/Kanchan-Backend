-- Kanchan Garden payment reconciliation (prepare only; do not execute automatically)
-- Purpose: retain verified successful PhonePe payments whose order finalization
-- cannot complete because coupon capacity is inconsistent. Reservations remain
-- reserved until an authorized reconciliation decision is recorded.
-- Time convention: all TIMESTAMP values are UTC database timestamps.

CREATE TABLE payment_reconciliations (
  id VARCHAR(64) NOT NULL,
  payment_id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL,
  merchant_transaction_id VARCHAR(128) NOT NULL,
  gateway_transaction_id VARCHAR(128) NULL DEFAULT NULL,
  verified_amount_paise BIGINT UNSIGNED NOT NULL,
  coupon_id VARCHAR(64) NULL DEFAULT NULL,
  coupon_code VARCHAR(32) NULL DEFAULT NULL COLLATE utf8mb4_unicode_ci,
  coupon_discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  coupon_snapshot_json JSON NULL,
  gateway_response_json JSON NULL,
  reason VARCHAR(255) NOT NULL,
  status ENUM('unresolved', 'resolved') NOT NULL DEFAULT 'unresolved',
  resolution_note VARCHAR(1000) NULL DEFAULT NULL,
  resolved_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payment_reconciliations_payment (payment_id),
  KEY idx_payment_reconciliations_status_created (status, created_at),
  KEY idx_payment_reconciliations_customer (customer_id),
  CONSTRAINT fk_payment_reconciliations_payment FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_payment_reconciliations_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_payment_reconciliations_coupon FOREIGN KEY (coupon_id) REFERENCES coupons (id) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Preflight before manual execution:
-- 1. Confirm migrations 001-007 are applied and the referenced columns/tables
--    have the VARCHAR lengths and utf8mb4_unicode_ci collation used above.
-- 2. Back up the database and verify the backup before running this migration.
-- 3. Confirm no existing table, index, constraint, or column conflicts exist.
-- 4. Execute once in a maintenance window, then verify all three foreign keys,
--    the unique payment constraint, and the status index.
-- Recovery: if execution fails, stop; do not blindly rerun. Preserve any
-- successfully created object, inspect information_schema, and use the verified
-- backup/recovery procedure approved for the deployment. Do not delete payment,
-- order, reservation, or reconciliation history to make the migration rerun.
