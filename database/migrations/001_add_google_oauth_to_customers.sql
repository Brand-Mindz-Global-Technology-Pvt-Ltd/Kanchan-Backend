-- =============================================================================
-- Migration: 001_add_google_oauth_to_customers.sql
-- Purpose: Support Google OAuth customer sign-in, passwordless Google accounts,
--          and safe verified-email linking for existing customer records.
-- Target: MySQL 8.0+ (InnoDB Engine)
-- Safety: Preserves all existing customer records and password hashes.
-- =============================================================================

ALTER TABLE customers
  MODIFY COLUMN password_hash VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN google_sub VARCHAR(255) NULL DEFAULT NULL AFTER password_hash,
  ADD COLUMN auth_provider ENUM('local', 'google', 'both') NOT NULL DEFAULT 'local' AFTER google_sub,
  ADD COLUMN email_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER auth_provider,
  ADD UNIQUE KEY uq_customers_google_sub (google_sub);
