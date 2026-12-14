import crypto from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';

export type AuthRateLimitAction = 'otp_request' | 'otp_verify' | 'password_reset';

export interface AuthRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface RateLimitRow extends RowDataPacket {
  rate_key: string;
  window_started_at: Date | string;
  request_count: number;
}

const WINDOW_SECONDS = 15 * 60;
const LIMITS: Record<AuthRateLimitAction, number> = {
  otp_request: 5,
  otp_verify: 10,
  password_reset: 5,
};

function timestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function makeRateLimitKey(action: AuthRateLimitAction, dimension: 'email' | 'ip', value: string): string {
  return crypto
    .createHash('sha256')
    .update(`${action}:${dimension}:${value.trim().toLowerCase()}`)
    .digest('hex');
}

export async function hasAuthRateLimitsTable(): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT 1 AS ok
     FROM information_schema.tables
     WHERE table_schema = DATABASE()
       AND table_name = 'auth_rate_limits'
     LIMIT 1`
  );
  return rows.length > 0;
}

export async function consumeAuthRateLimit(params: {
  action: AuthRateLimitAction;
  email: string;
  ip: string;
}): Promise<AuthRateLimitResult> {
  if (!(await hasAuthRateLimitsTable())) {
    throw new Error(
      'MIGRATION_REQUIRED: OTP rate limiting requires database migration 005 (auth_rate_limits table).'
    );
  }

  const now = new Date();
  const maxRequests = LIMITS[params.action];
  const keys = [
    makeRateLimitKey(params.action, 'email', params.email),
    makeRateLimitKey(params.action, 'ip', params.ip || 'unknown'),
  ];
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();
    let retryAfterSeconds = 0;

    for (const rateKey of keys) {
      const [rows] = await connection.query<RateLimitRow[]>(
        `SELECT rate_key, window_started_at, request_count
         FROM auth_rate_limits
         WHERE rate_key = ?
         FOR UPDATE`,
        [rateKey]
      );
      const row = rows[0];

      if (!row) {
        await connection.query<ResultSetHeader>(
          `INSERT INTO auth_rate_limits (rate_key, window_started_at, request_count, updated_at)
           VALUES (?, ?, 1, ?)` ,
          [rateKey, now, now]
        );
        continue;
      }

      const elapsedSeconds = Math.max(0, (now.getTime() - timestampMs(row.window_started_at)) / 1000);
      if (elapsedSeconds >= WINDOW_SECONDS) {
        await connection.query<ResultSetHeader>(
          `UPDATE auth_rate_limits
           SET window_started_at = ?, request_count = 1, updated_at = ?
           WHERE rate_key = ?`,
          [now, now, rateKey]
        );
        continue;
      }

      if (Number(row.request_count) >= maxRequests) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.ceil(WINDOW_SECONDS - elapsedSeconds)
        );
        continue;
      }

      await connection.query<ResultSetHeader>(
        `UPDATE auth_rate_limits
         SET request_count = request_count + 1, updated_at = ?
         WHERE rate_key = ?`,
        [now, rateKey]
      );
    }

    if (retryAfterSeconds > 0) {
      await connection.rollback();
      return { allowed: false, retryAfterSeconds };
    }

    await connection.commit();
    return { allowed: true, retryAfterSeconds: 0 };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}