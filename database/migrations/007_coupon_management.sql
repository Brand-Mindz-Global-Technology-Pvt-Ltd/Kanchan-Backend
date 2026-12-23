-- Kanchan Garden Coupon Management (prepare only; do not execute automatically)
-- Time convention: expiry_date is stored as UTC TIMESTAMP. Admin clients submit ISO-8601 UTC values.
-- Successful usage is recorded only in the order/payment finalization transaction.

CREATE TABLE coupons (
  id VARCHAR(64) NOT NULL,
  code VARCHAR(32) NOT NULL COLLATE utf8mb4_unicode_ci,
  discount_type ENUM('percentage', 'fixed') NOT NULL,
  discount_value DECIMAL(10,2) NOT NULL,
  minimum_order_value DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  expiry_date TIMESTAMP NOT NULL,
  usage_limit INT UNSIGNED NOT NULL,
  status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id), UNIQUE KEY uq_coupons_code (code), KEY idx_coupons_status_expiry (status, expiry_date),
  CONSTRAINT chk_coupons_discount_value CHECK (discount_value > 0),
  CONSTRAINT chk_coupons_minimum_value CHECK (minimum_order_value >= 0),
  CONSTRAINT chk_coupons_usage_limit CHECK (usage_limit > 0),
  CONSTRAINT chk_coupons_percentage CHECK (discount_type <> 'percentage' OR discount_value <= 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE coupon_usage (
  id VARCHAR(64) NOT NULL, coupon_id VARCHAR(64) NOT NULL, order_id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL, coupon_code VARCHAR(32) NOT NULL COLLATE utf8mb4_unicode_ci, discount_amount DECIMAL(10,2) NOT NULL,
  used_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (id), UNIQUE KEY uq_coupon_usage_order (order_id),
  KEY idx_coupon_usage_coupon (coupon_id), KEY idx_coupon_usage_customer (customer_id),
  CONSTRAINT fk_coupon_usage_coupon FOREIGN KEY (coupon_id) REFERENCES coupons (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_coupon_usage_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_coupon_usage_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(32) NULL DEFAULT NULL AFTER total_savings,
  ADD COLUMN coupon_discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER coupon_code,
  ADD KEY idx_orders_coupon_code (coupon_code);
ALTER TABLE payments ADD COLUMN coupon_code VARCHAR(32) NULL DEFAULT NULL AFTER total_savings,
  ADD COLUMN coupon_discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER coupon_code,
  ADD COLUMN coupon_id VARCHAR(64) NULL DEFAULT NULL AFTER coupon_code,
  ADD COLUMN coupon_snapshot_json JSON NULL AFTER coupon_id;

-- Preflight: back up the database, verify migrations 001-006, confirm no conflicts,
-- then execute manually and verify constraints/indexes. Recovery: restore the pre-migration
-- backup if validation fails; never delete historical orders or usage records.

CREATE TABLE coupon_reservations (
  id VARCHAR(64) NOT NULL, coupon_id VARCHAR(64) NOT NULL, payment_id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL, coupon_code VARCHAR(32) NOT NULL COLLATE utf8mb4_unicode_ci, discount_amount DECIMAL(10,2) NOT NULL,
  status ENUM('reserved','consumed','released') NOT NULL DEFAULT 'reserved',
  expires_at TIMESTAMP NULL DEFAULT NULL, consumed_at TIMESTAMP NULL DEFAULT NULL, released_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id), UNIQUE KEY uq_coupon_reservation_payment (payment_id),
  KEY idx_coupon_reservations_coupon_status (coupon_id, status, expires_at),
  CONSTRAINT fk_coupon_reservations_coupon FOREIGN KEY (coupon_id) REFERENCES coupons (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_coupon_reservations_payment FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_coupon_reservations_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
