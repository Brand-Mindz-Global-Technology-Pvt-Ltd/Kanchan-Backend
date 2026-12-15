-- =============================================================================
-- KANCHAN E-COMMERCE DATABASE SCHEMA
-- Target Database: MySQL 8.0+ (InnoDB Engine)
-- Character Set: utf8mb4 | Collation: utf8mb4_unicode_ci
-- Source: Kanchan-Backend Business Architecture and TypeScript Models
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ADMIN USERS TABLE
-- Maps to: SafeAdmin / AdminRecord (Kanchan-Backend/src/types/admin.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admins (
  id VARCHAR(64) NOT NULL,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(191) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'admin',
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_admins_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 2. ADMIN SESSIONS TABLE
-- Maps to: AdminSession (Kanchan-Backend/src/types/admin.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_sessions (
  token VARCHAR(128) NOT NULL,
  admin_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  PRIMARY KEY (token),
  KEY idx_admin_sessions_admin_id (admin_id),
  KEY idx_admin_sessions_expires_at (expires_at),
  CONSTRAINT fk_admin_sessions_admin
    FOREIGN KEY (admin_id) REFERENCES admins (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 3. CATEGORIES TABLE
-- Maps to: Category (Kanchan-Backend/src/types/category.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS categories (
  id VARCHAR(64) NOT NULL,
  name VARCHAR(100) NOT NULL,
  description TEXT NOT NULL,
  image VARCHAR(500) NOT NULL,
  product_count INT NOT NULL DEFAULT 0,
  status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_categories_name (name),
  KEY idx_categories_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 4. PRODUCTS TABLE
-- Maps to: Product (Kanchan-Backend/src/types/product.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS products (
  id VARCHAR(64) NOT NULL,
  name VARCHAR(200) NOT NULL,
  subtitle VARCHAR(255) NOT NULL,
  badge VARCHAR(100) NULL,
  badge_bg VARCHAR(50) NULL DEFAULT '#06452E',
  original_price VARCHAR(50) NOT NULL,
  price VARCHAR(50) NOT NULL,
  price_numeric DECIMAL(10, 2) NOT NULL,
  rating DECIMAL(3, 2) NOT NULL DEFAULT 4.50,
  image VARCHAR(500) NOT NULL,
  images JSON NULL,
  category VARCHAR(100) NOT NULL,
  category_id VARCHAR(64) NULL,
  light VARCHAR(50) NOT NULL DEFAULT 'indirect',
  stock INT NOT NULL DEFAULT 0,
  variant_type ENUM('None', 'Size', 'Weight', 'Volume') NOT NULL DEFAULT 'None',
  description TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_products_category (category),
  KEY idx_products_category_id (category_id),
  KEY idx_products_price_numeric (price_numeric),
  KEY idx_products_stock (stock),
  CONSTRAINT fk_products_category
    FOREIGN KEY (category_id) REFERENCES categories (id)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS product_variants (
  id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  label VARCHAR(100) NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  original_price DECIMAL(10,2) NULL,
  stock INT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  deactivated_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_product_variants_label (product_id, label),
  KEY idx_product_variants_product (product_id),
  KEY idx_product_variants_stock (product_id, stock),
  KEY idx_product_variants_active_stock (product_id, is_active, stock),
  CONSTRAINT fk_product_variants_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT chk_product_variants_price CHECK (price > 0),
  CONSTRAINT chk_product_variants_original_price CHECK (original_price IS NULL OR original_price >= price),
  CONSTRAINT chk_product_variants_stock CHECK (stock >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. CUSTOMERS TABLE
-- Maps to: SafeCustomer / CustomerRecord (Kanchan-Backend/src/types/customer.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customers (
  id VARCHAR(64) NOT NULL,
  full_name VARCHAR(150) NOT NULL,
  email VARCHAR(191) NOT NULL,
  password_hash VARCHAR(255) NULL DEFAULT NULL,
  google_sub VARCHAR(255) NULL DEFAULT NULL,
  auth_provider ENUM('local', 'google', 'both') NOT NULL DEFAULT 'local',
  email_verified TINYINT(1) NOT NULL DEFAULT 0,
  mobile_number VARCHAR(20) NULL,
  gender VARCHAR(20) NULL,
  address TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_customers_email (email),
  UNIQUE KEY uq_customers_google_sub (google_sub),
  KEY idx_customers_mobile (mobile_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 6. CUSTOMER SESSIONS TABLE
-- Maps to: AuthSession (Kanchan-Backend/src/types/customer.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_sessions (
  token VARCHAR(128) NOT NULL,
  customer_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  PRIMARY KEY (token),
  KEY idx_customer_sessions_customer_id (customer_id),
  KEY idx_customer_sessions_expires_at (expires_at),
  CONSTRAINT fk_customer_sessions_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 7. CUSTOMER ADDRESSES TABLE
-- Maps to: CustomerAddress (Kanchan-Backend/src/types/address.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_addresses (
  id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL,
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  pincode VARCHAR(10) NOT NULL,
  flat_building VARCHAR(255) NOT NULL,
  street_colony VARCHAR(255) NOT NULL,
  landmark VARCHAR(255) NULL,
  tag ENUM('HOME', 'WORK') NOT NULL DEFAULT 'HOME',
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_addresses_customer_id (customer_id),
  KEY idx_addresses_pincode (pincode),
  KEY idx_addresses_is_default (is_default),
  CONSTRAINT fk_addresses_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 8. CART ITEMS TABLE
-- Maps to: CartItem (Kanchan-Backend/src/types/cart.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cart_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  variant_id VARCHAR(64) NULL,
  variant VARCHAR(100) NOT NULL DEFAULT '',
  pot_type VARCHAR(100) NOT NULL DEFAULT '',
  price DECIMAL(10, 2) NOT NULL,
  original_price DECIMAL(10, 2) NULL,
  quantity INT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  cart_identity_key VARCHAR(128) AS (IF(variant_id IS NOT NULL, CONCAT('variant:', variant_id), CONCAT('label:', variant))) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cart_customer_identity_pot (customer_id, product_id, cart_identity_key, pot_type),
  KEY idx_cart_customer_id (customer_id),
  KEY idx_cart_product_id (product_id),
  KEY idx_cart_variant_id (variant_id),
  CONSTRAINT fk_cart_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_cart_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_cart_variant
    FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 9. WISHLIST ITEMS TABLE
-- Maps to: WishlistItem (Kanchan-Backend/src/types/wishlist.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wishlist_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_wishlist_customer_product (customer_id, product_id),
  KEY idx_wishlist_customer_id (customer_id),
  KEY idx_wishlist_product_id (product_id),
  CONSTRAINT fk_wishlist_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_wishlist_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 10. ORDERS TABLE
-- Maps to: Order (Kanchan-Backend/src/types/order.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id VARCHAR(64) NOT NULL,
  order_number VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL,
  customer_name VARCHAR(150) NOT NULL,
  customer_email VARCHAR(191) NOT NULL,
  customer_phone VARCHAR(20) NOT NULL,
  customer_address TEXT NOT NULL,
  delivery_address_id VARCHAR(64) NULL,
  delivery_address_json JSON NULL,
  item_count INT NOT NULL DEFAULT 1,
  subtotal DECIMAL(10, 2) NOT NULL,
  total_savings DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  delivery_fee DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  free_shipping_threshold DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(10, 2) NOT NULL,
  payment_method ENUM('online', 'cod') NOT NULL DEFAULT 'cod',
  payment_status ENUM('pending', 'paid', 'failed', 'refunded') NOT NULL DEFAULT 'pending',
  transaction_id VARCHAR(128) NULL DEFAULT NULL,
  merchant_transaction_id VARCHAR(128) NULL DEFAULT NULL,
  payment_collected_at TIMESTAMP NULL DEFAULT NULL,
  order_status ENUM('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'payment_failed') NOT NULL DEFAULT 'pending',
  order_date DATE NOT NULL,
  stock_restored TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_orders_order_number (order_number),
  UNIQUE KEY uq_orders_merchant_transaction_id (merchant_transaction_id),
  KEY idx_orders_customer_id (customer_id),
  KEY idx_orders_order_status (order_status),
  KEY idx_orders_payment_status (payment_status),
  KEY idx_orders_transaction_id (transaction_id),
  KEY idx_orders_order_date (order_date),
  KEY idx_orders_created_at (created_at),
  KEY idx_orders_delivery_address_id (delivery_address_id),
  CONSTRAINT fk_orders_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_orders_delivery_address
    FOREIGN KEY (delivery_address_id) REFERENCES customer_addresses (id)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 11. ORDER ITEMS TABLE
-- Maps to: OrderItem (Kanchan-Backend/src/types/order.types.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  variant_id VARCHAR(64) NULL,
  product_name VARCHAR(200) NOT NULL,
  variant VARCHAR(100) NULL,
  pot_type VARCHAR(100) NULL,
  price DECIMAL(10, 2) NOT NULL,
  original_price DECIMAL(10, 2) NULL,
  discount_per_unit DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  quantity INT NOT NULL DEFAULT 1,
  total_price DECIMAL(10, 2) NOT NULL,
  total_savings DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  image VARCHAR(500) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_order_items_order_id (order_id),
  KEY idx_order_items_product_id (product_id),
  KEY idx_order_variant_id (variant_id),
  CONSTRAINT fk_order_items_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_order_items_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_order_items_variant
    FOREIGN KEY (variant_id) REFERENCES product_variants (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 11B. PAYMENTS TABLE (Prepared for PhonePe Online Payment Gateway)
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- 12. ENQUIRIES TABLE
-- Maps to: Enquiry (Kanchan-Frontend/src/types/admin.ts) & ContactFormSection
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS enquiries (
  id VARCHAR(64) NOT NULL,
  customer_name VARCHAR(150) NOT NULL,
  email VARCHAR(191) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  city VARCHAR(100) NULL,
  state VARCHAR(100) NULL,
  subject VARCHAR(255) NOT NULL DEFAULT 'General Enquiry',
  message TEXT NOT NULL,
  status ENUM('New', 'Read', 'Replied') NOT NULL DEFAULT 'New',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_enquiries_status (status),
  KEY idx_enquiries_email (email),
  KEY idx_enquiries_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 13. PASSWORD RESET & REGISTRATION OTPS TABLE
-- Maps to: EmailOtpRecord (Kanchan-Backend/src/services/otp.service.ts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_reset_otps (
  id VARCHAR(64) NOT NULL,
  email VARCHAR(191) NOT NULL,
  customer_id VARCHAR(64) NULL DEFAULT NULL,
  purpose ENUM('register', 'forgot_password') NOT NULL,
  otp_hmac CHAR(64) NOT NULL,
  pending_payload_json JSON NULL DEFAULT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts TINYINT UNSIGNED NOT NULL DEFAULT 5,
  resend_available_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  verified_at TIMESTAMP NULL DEFAULT NULL,
  reset_token_hmac CHAR(64) NULL DEFAULT NULL,
  consumed_at TIMESTAMP NULL DEFAULT NULL,
  invalidated_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_password_reset_otps_email_purpose_created (email, purpose, created_at),
  KEY idx_password_reset_otps_customer_id (customer_id),
  KEY idx_password_reset_otps_expires_at (expires_at),
  CONSTRAINT fk_password_reset_otps_customer
    FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 14. AUTH OTP RATE LIMITS TABLE
-- Maps to: src/services/rate-limit.service.ts
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  rate_key CHAR(64) NOT NULL,
  window_started_at TIMESTAMP NOT NULL,
  request_count INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (rate_key),
  KEY idx_auth_rate_limits_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;