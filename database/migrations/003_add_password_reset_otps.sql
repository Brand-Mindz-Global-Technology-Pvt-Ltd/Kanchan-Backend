-- =============================================================================
-- Migration: 003_add_password_reset_otps.sql
-- Purpose: Create shared email OTP verification table for customer registration
--          and forgot-password flows (HMAC-SHA256 protected 6-digit OTPs).
-- Target: MariaDB 10.2+ / 12.3.4 & MySQL 8.0+ (InnoDB Engine, utf8mb4_unicode_ci)
-- Safety:
--   - Uses CREATE TABLE IF NOT EXISTS for idempotent execution.
--   - Does NOT modify existing customer records or break Google OAuth / login.
--   - DO NOT execute without a verified database backup.
-- =============================================================================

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
