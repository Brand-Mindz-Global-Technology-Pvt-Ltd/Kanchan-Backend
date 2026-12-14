-- Migration: 005_add_auth_rate_limits.sql
-- Purpose: Persistent email/IP rate limiting for registration OTP and password reset endpoints.
-- Execute manually after migration 003 and after verifying a current database backup.

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  rate_key CHAR(64) NOT NULL,
  window_started_at TIMESTAMP NOT NULL,
  request_count INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (rate_key),
  KEY idx_auth_rate_limits_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;