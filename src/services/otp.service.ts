import crypto from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import { getSmtpConfig, sendOtpEmail, type OtpEmailPurpose } from './email.service.ts';

export const OTP_LENGTH = 6;
export const OTP_EXPIRY_SECONDS = 5 * 60; // 5 minutes
export const OTP_RESEND_COOLDOWN_SECONDS = 60; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;

export interface PendingRegistrationPayload {
  fullName: string;
  email: string;
  passwordHash: string;
  mobileNumber?: string | undefined;
  gender?: string | undefined;
  address?: string | undefined;
}

export interface EmailOtpRow extends RowDataPacket {
  id: string;
  email: string;
  customer_id: string | null;
  purpose: OtpEmailPurpose;
  otp_hmac: string;
  pending_payload_json: unknown;
  attempts: number;
  max_attempts: number;
  resend_available_at: Date | string;
  expires_at: Date | string;
  verified_at: Date | string | null;
  reset_token_hmac: string | null;
  consumed_at: Date | string | null;
  invalidated_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface RequestEmailOtpResult {
  otpId: string;
  expiresAt: string;
  resendAvailableAt: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}

export function normalizeOtpEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function getOtpHmacSecret(): string {
  const secret = (process.env.OTP_HMAC_SECRET || '').trim();
  if (!secret) {
    throw new Error(
      'OTP_CONFIG_MISSING: OTP_HMAC_SECRET is not configured on the server.'
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(secret)) {
    throw new Error(
      'OTP_CONFIG_INVALID: OTP_HMAC_SECRET must be a 32-byte hexadecimal secret.'
    );
  }
  return secret;
}

export function generateNumericOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function computeOtpHmac(
  purpose: OtpEmailPurpose,
  normalizedEmail: string,
  otp: string
): string {
  const secret = getOtpHmacSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`${purpose}:${normalizedEmail}:${otp}`)
    .digest('hex');
}

export function computeResetTokenHmac(
  otpId: string,
  normalizedEmail: string,
  resetToken: string
): string {
  const secret = getOtpHmacSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`reset_token:${otpId}:${normalizedEmail}:${resetToken}`)
    .digest('hex');
}

export function timingSafeEqualHex(expectedHex: string, actualHex: string): boolean {
  if (
    typeof expectedHex !== 'string' ||
    typeof actualHex !== 'string' ||
    expectedHex.length !== actualHex.length ||
    expectedHex.length === 0
  ) {
    return false;
  }
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(actualHex, 'hex');
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export async function hasPasswordResetOtpsTable(): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT 1 AS ok
     FROM information_schema.tables
     WHERE table_schema = DATABASE()
       AND table_name = 'password_reset_otps'
     LIMIT 1`
  );
  return rows.length > 0;
}

function toTimestampMs(val: Date | string): number {
  return val instanceof Date ? val.getTime() : new Date(val).getTime();
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export function parsePendingRegistrationPayload(
  raw: unknown
): PendingRegistrationPayload | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const candidate = obj as Record<string, unknown>;
  if (
    typeof candidate['fullName'] !== 'string' ||
    typeof candidate['email'] !== 'string' ||
    typeof candidate['passwordHash'] !== 'string'
  ) {
    return null;
  }
  return {
    fullName: candidate['fullName'],
    email: candidate['email'],
    passwordHash: candidate['passwordHash'],
    mobileNumber:
      typeof candidate['mobileNumber'] === 'string'
        ? candidate['mobileNumber']
        : undefined,
    gender: typeof candidate['gender'] === 'string' ? candidate['gender'] : undefined,
    address: typeof candidate['address'] === 'string' ? candidate['address'] : undefined,
  };
}

/**
 * Generates, emails, and atomically records an HMAC-protected 6-digit OTP.
 * Enforces a 60-second resend cooldown using a per-(purpose, email) advisory lock
 * and never leaves an active OTP row if SMTP delivery fails.
 */
export async function requestEmailOtp(params: {
  email: string;
  purpose: OtpEmailPurpose;
  customerId?: string | null | undefined;
  pendingPayload?: PendingRegistrationPayload | null | undefined;
  fullNameForEmail?: string | undefined;
}): Promise<RequestEmailOtpResult> {
  const schemaReady = await hasPasswordResetOtpsTable();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Email OTP functionality requires database migration 003 (password_reset_otps table).'
    );
  }

  // Validate HMAC secret and SMTP configuration before acquiring locks or mutating DB
  getOtpHmacSecret();
  getSmtpConfig();

  const normalizedEmail = normalizeOtpEmail(params.email);
  const lockName = `kcg_otp_${crypto
    .createHash('sha256')
    .update(`${params.purpose}:${normalizedEmail}`)
    .digest('hex')
    .slice(0, 40)}`;

  const lockConnection = await pool.getConnection();
  let lockAcquired = false;

  try {
    const [lockRows] = await lockConnection.query<RowDataPacket[]>(
      'SELECT GET_LOCK(?, 10) AS acquired',
      [lockName]
    );
    lockAcquired = Number(lockRows[0]?.['acquired']) === 1;
    if (!lockAcquired) {
      throw new Error(
        'OTP_REQUEST_BUSY: Another OTP request for this email is currently in progress. Please try again.'
      );
    }

    // Check active 60-second cooldown before sending another email
    const [latestRows] = await lockConnection.query<EmailOtpRow[]>(
      `SELECT id, resend_available_at
       FROM password_reset_otps
       WHERE email = ?
         AND purpose = ?
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
      [normalizedEmail, params.purpose]
    );

    const latest = latestRows[0];
    if (latest) {
      const cooldownMs = toTimestampMs(latest.resend_available_at) - Date.now();
      if (cooldownMs > 0) {
        const retryAfterSeconds = Math.ceil(cooldownMs / 1000);
        throw new Error(
          `OTP_COOLDOWN_ACTIVE:${retryAfterSeconds}:Please wait ${retryAfterSeconds} seconds before requesting a new verification code.`
        );
      }
    }

    const otp = generateNumericOtp();
    const otpHmac = computeOtpHmac(params.purpose, normalizedEmail, otp);

    // Send email first so failed SMTP delivery never persists an OTP or triggers cooldown
    await sendOtpEmail({
      to: normalizedEmail,
      otp,
      purpose: params.purpose,
      fullName: params.fullNameForEmail || params.pendingPayload?.fullName,
      expiryMinutes: OTP_EXPIRY_SECONDS / 60,
    });

    const now = new Date();
    const resendAvailableAt = new Date(now.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000);
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_SECONDS * 1000);
    const otpId = `otp-${now.getTime()}-${crypto.randomBytes(4).toString('hex')}`;

    await lockConnection.beginTransaction();
    try {
      await lockConnection.query<ResultSetHeader>(
        `UPDATE password_reset_otps
         SET invalidated_at = ?
         WHERE email = ?
           AND purpose = ?
           AND consumed_at IS NULL
           AND invalidated_at IS NULL`,
        [now, normalizedEmail, params.purpose]
      );

      await lockConnection.query<ResultSetHeader>(
        `INSERT INTO password_reset_otps (
          id, email, customer_id, purpose, otp_hmac, pending_payload_json,
          attempts, max_attempts, resend_available_at, expires_at,
          verified_at, reset_token_hmac, consumed_at, invalidated_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
        [
          otpId,
          normalizedEmail,
          params.customerId ?? null,
          params.purpose,
          otpHmac,
          params.pendingPayload ? JSON.stringify(params.pendingPayload) : null,
          OTP_MAX_ATTEMPTS,
          resendAvailableAt,
          expiresAt,
          now,
          now,
        ]
      );

      await lockConnection.commit();

      return {
        otpId,
        expiresAt: expiresAt.toISOString(),
        resendAvailableAt: resendAvailableAt.toISOString(),
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      };
    } catch (dbErr) {
      await lockConnection.rollback().catch(() => {});
      throw dbErr;
    }
  } finally {
    if (lockAcquired) {
      await lockConnection.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    }
    lockConnection.release();
  }
}

/**
 * Verifies a 6-digit OTP atomically inside a MySQL transaction (with FOR UPDATE locking)
 * and invokes `onVerified` before committing `consumed_at`.
 * Used for single-step registration OTP consumption.
 */
export async function verifyAndConsumeOtpInTransaction<T>(params: {
  email: string;
  purpose: OtpEmailPurpose;
  otp: string;
  onVerified: (connection: PoolConnection, row: EmailOtpRow) => Promise<T>;
}): Promise<T> {
  const schemaReady = await hasPasswordResetOtpsTable();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Email OTP functionality requires database migration 003 (password_reset_otps table).'
    );
  }

  getOtpHmacSecret();

  const normalizedEmail = normalizeOtpEmail(params.email);
  const cleanOtp = params.otp.trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw new Error("Validation failed: 'otp' must be a 6-digit verification code");
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query<EmailOtpRow[]>(
      `SELECT *
       FROM password_reset_otps
       WHERE email = ?
         AND purpose = ?
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail, params.purpose]
    );

    const row = rows[0];
    if (!row) {
      await connection.rollback();
      throw new Error(
        'OTP_NOT_FOUND: No active verification code found. Please request a new code.'
      );
    }

    const now = new Date();
    if (toTimestampMs(row.expires_at) <= now.getTime()) {
      await connection.query(
        'UPDATE password_reset_otps SET invalidated_at = ? WHERE id = ?',
        [now, row.id]
      );
      await connection.commit();
      throw new Error(
        'OTP_EXPIRED: Your verification code has expired. Please request a new code.'
      );
    }

    if (Number(row.attempts) >= Number(row.max_attempts)) {
      await connection.query(
        'UPDATE password_reset_otps SET invalidated_at = ? WHERE id = ?',
        [now, row.id]
      );
      await connection.commit();
      throw new Error(
        'OTP_MAX_ATTEMPTS_EXCEEDED: Maximum verification attempts exceeded. Please request a new code.'
      );
    }

    const candidateHmac = computeOtpHmac(params.purpose, normalizedEmail, cleanOtp);
    if (!timingSafeEqualHex(row.otp_hmac, candidateHmac)) {
      const nextAttempts = Number(row.attempts) + 1;
      const exhausted = nextAttempts >= Number(row.max_attempts);
      await connection.query(
        `UPDATE password_reset_otps
         SET attempts = ?,
             invalidated_at = CASE WHEN ? THEN ? ELSE invalidated_at END
         WHERE id = ?`,
        [nextAttempts, exhausted ? 1 : 0, now, row.id]
      );
      await connection.commit();

      if (exhausted) {
        throw new Error(
          'OTP_MAX_ATTEMPTS_EXCEEDED: Maximum verification attempts exceeded. Please request a new code.'
        );
      }
      const remaining = Number(row.max_attempts) - nextAttempts;
      throw new Error(
        `OTP_INVALID:${remaining}:Incorrect verification code. ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} remaining.`
      );
    }

    const result = await params.onVerified(connection, row);

    await connection.query(
      `UPDATE password_reset_otps
       SET verified_at = COALESCE(verified_at, ?),
           consumed_at = ?
       WHERE id = ?`,
      [now, now, row.id]
    );

    await connection.commit();
    return result;
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Verifies a 6-digit OTP for Forgot Password and issues a short-lived single-use resetToken
 * tied atomically to the OTP row so OTP cannot be replayed and password reset requires verification.
 */
export async function verifyPasswordResetOtpAndIssueToken(params: {
  email: string;
  otp: string;
}): Promise<{ resetToken: string; expiresAt: string }> {
  const schemaReady = await hasPasswordResetOtpsTable();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Email OTP functionality requires database migration 003 (password_reset_otps table).'
    );
  }

  getOtpHmacSecret();

  const normalizedEmail = normalizeOtpEmail(params.email);
  const cleanOtp = params.otp.trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw new Error("Validation failed: 'otp' must be a 6-digit verification code");
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query<EmailOtpRow[]>(
      `SELECT *
       FROM password_reset_otps
       WHERE email = ?
         AND purpose = 'forgot_password'
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail]
    );

    const row = rows[0];
    if (!row || row.verified_at !== null) {
      await connection.rollback();
      throw new Error(
        'OTP_NOT_FOUND: No active verification code found. Please request a new code.'
      );
    }

    const now = new Date();
    if (toTimestampMs(row.expires_at) <= now.getTime()) {
      await connection.query(
        'UPDATE password_reset_otps SET invalidated_at = ? WHERE id = ?',
        [now, row.id]
      );
      await connection.commit();
      throw new Error(
        'OTP_EXPIRED: Your verification code has expired. Please request a new code.'
      );
    }

    if (Number(row.attempts) >= Number(row.max_attempts)) {
      await connection.query(
        'UPDATE password_reset_otps SET invalidated_at = ? WHERE id = ?',
        [now, row.id]
      );
      await connection.commit();
      throw new Error(
        'OTP_MAX_ATTEMPTS_EXCEEDED: Maximum verification attempts exceeded. Please request a new code.'
      );
    }

    const candidateHmac = computeOtpHmac('forgot_password', normalizedEmail, cleanOtp);
    if (!timingSafeEqualHex(row.otp_hmac, candidateHmac)) {
      const nextAttempts = Number(row.attempts) + 1;
      const exhausted = nextAttempts >= Number(row.max_attempts);
      await connection.query(
        `UPDATE password_reset_otps
         SET attempts = ?,
             invalidated_at = CASE WHEN ? THEN ? ELSE invalidated_at END
         WHERE id = ?`,
        [nextAttempts, exhausted ? 1 : 0, now, row.id]
      );
      await connection.commit();

      if (exhausted) {
        throw new Error(
          'OTP_MAX_ATTEMPTS_EXCEEDED: Maximum verification attempts exceeded. Please request a new code.'
        );
      }
      const remaining = Number(row.max_attempts) - nextAttempts;
      throw new Error(
        `OTP_INVALID:${remaining}:Incorrect verification code. ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} remaining.`
      );
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHmac = computeResetTokenHmac(row.id, normalizedEmail, resetToken);
    const resetExpiresAt = new Date(
      Math.max(toTimestampMs(row.expires_at), now.getTime() + OTP_EXPIRY_SECONDS * 1000)
    );

    await connection.query(
      `UPDATE password_reset_otps
       SET verified_at = ?,
           reset_token_hmac = ?,
           expires_at = ?
       WHERE id = ?`,
      [now, resetTokenHmac, resetExpiresAt, row.id]
    );

    await connection.commit();

    return {
      resetToken,
      expiresAt: toIso(resetExpiresAt),
    };
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Validates and consumes the short-lived password-reset authorization token atomically
 * inside the same MySQL transaction as updating the customer's password hash.
 */
export async function consumeResetTokenInTransaction<T>(params: {
  email: string;
  resetToken: string;
  onAuthorized: (connection: PoolConnection, row: EmailOtpRow) => Promise<T>;
}): Promise<T> {
  const schemaReady = await hasPasswordResetOtpsTable();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Password reset requires database migration 003 (password_reset_otps table).'
    );
  }

  getOtpHmacSecret();

  const normalizedEmail = normalizeOtpEmail(params.email);
  const cleanResetToken = params.resetToken.trim();
  if (!cleanResetToken) {
    throw new Error('RESET_TOKEN_INVALID: Password reset authorization token is required.');
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query<EmailOtpRow[]>(
      `SELECT *
       FROM password_reset_otps
       WHERE email = ?
         AND purpose = 'forgot_password'
         AND verified_at IS NOT NULL
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail]
    );

    const row = rows[0];
    if (!row || !row.reset_token_hmac) {
      await connection.rollback();
      throw new Error(
        'RESET_TOKEN_INVALID: Password reset session is invalid or has already been used. Please verify a fresh code.'
      );
    }

    const now = new Date();
    if (toTimestampMs(row.expires_at) <= now.getTime()) {
      await connection.query(
        'UPDATE password_reset_otps SET invalidated_at = ? WHERE id = ?',
        [now, row.id]
      );
      await connection.commit();
      throw new Error(
        'RESET_TOKEN_EXPIRED: Your password reset session has expired. Please request a new code.'
      );
    }

    const candidateHmac = computeResetTokenHmac(row.id, normalizedEmail, cleanResetToken);
    if (!timingSafeEqualHex(row.reset_token_hmac, candidateHmac)) {
      await connection.rollback();
      throw new Error(
        'RESET_TOKEN_INVALID: Invalid password reset authorization token.'
      );
    }

    const result = await params.onAuthorized(connection, row);

    await connection.query(
      'UPDATE password_reset_otps SET consumed_at = ?, invalidated_at = COALESCE(invalidated_at, ?) WHERE email = ? AND purpose = ? AND consumed_at IS NULL',
      [now, now, normalizedEmail, 'forgot_password']
    );

    await connection.commit();
    return result;
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}
