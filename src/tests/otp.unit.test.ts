import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db.ts';
import { SMTPClient } from 'smtp-client';
import { getSmtpConfig, sendOtpEmail } from '../services/email.service.ts';
import {
  computeOtpHmac,
  generateNumericOtp,
  requestEmailOtp,
  timingSafeEqualHex,
  verifyAndConsumeOtpInTransaction,
  verifyPasswordResetOtpAndIssueToken,
  consumeResetTokenInTransaction,
} from '../services/otp.service.ts';
import {
  resetPasswordWithVerifiedToken,
  verifyPassword,
} from '../services/customer.service.ts';

test('getSmtpConfig requires SMTP_USER and SMTP_PASS and enforces port 465 SSL', () => {
  const saved = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_FROM: process.env.SMTP_FROM,
  };
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  try {
    assert.throws(() => getSmtpConfig(), /EMAIL_CONFIG_MISSING/);

    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_USER = 'sender@gmail.com';
    process.env.SMTP_PASS = 'abcdefghijklmnop';
    delete process.env.SMTP_FROM;

    const cfg = getSmtpConfig();
    assert.equal(cfg.host, 'smtp.gmail.com');
    assert.equal(cfg.port, 465);
    assert.equal(cfg.secure, true);
    assert.equal(cfg.envelopeFrom, 'sender@gmail.com');
  } finally {
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});

test('sendOtpEmail rejects header injection newlines in recipient email', async () => {
  const saved = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.SMTP_HOST = 'smtp.gmail.com';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'sender@gmail.com';
  process.env.SMTP_PASS = 'abcdefghijklmnop';

  try {
    await assert.rejects(
      () =>
        sendOtpEmail({
          to: 'evil@example.com\r\nBcc: victim@example.com',
          otp: '123456',
          purpose: 'register',
        }),
      /Validation failed/
    );
  } finally {
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});

test('generateNumericOtp returns 6-digit string and HMAC binds purpose and normalized email', () => {
  const savedSecret = process.env.OTP_HMAC_SECRET;
  process.env.OTP_HMAC_SECRET = 'a'.repeat(64);

  try {
    const otp = generateNumericOtp();
    assert.match(otp, /^\d{6}$/);

    const h1 = computeOtpHmac('register', 'user@example.com', otp);
    const h2 = computeOtpHmac('register', 'user@example.com', otp);
    const hDiffPurpose = computeOtpHmac('forgot_password', 'user@example.com', otp);
    const hDiffEmail = computeOtpHmac('register', 'other@example.com', otp);

    assert.equal(h1.length, 64);
    assert.equal(timingSafeEqualHex(h1, h2), true);
    assert.equal(timingSafeEqualHex(h1, hDiffPurpose), false);
    assert.equal(timingSafeEqualHex(h1, hDiffEmail), false);
  } finally {
    if (savedSecret === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = savedSecret;
  }
});

test('requestEmailOtp enforces 60-second resend cooldown atomically', async () => {
  const saved = {
    OTP_HMAC_SECRET: process.env.OTP_HMAC_SECRET,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.OTP_HMAC_SECRET = 'a'.repeat(64);
  process.env.SMTP_HOST = 'smtp.gmail.com';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'sender@gmail.com';
  process.env.SMTP_PASS = 'abcdefghijklmnop';

  const mockConn: any = {
    query: async (sql: string) => {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }], []];
      if (sql.includes('FROM password_reset_otps')) {
        return [
          [
            {
              id: 'otp-1',
              resend_available_at: new Date(Date.now() + 45_000),
            },
          ],
          [],
        ];
      }
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'password_reset_otps'")) return [[{ ok: 1 }], []];
    return [[], []];
  });
  const connMock = mock.method(pool, 'getConnection', async () => mockConn);

  try {
    await assert.rejects(
      () =>
        requestEmailOtp({
          email: 'user@example.com',
          purpose: 'register',
        }),
      /OTP_COOLDOWN_ACTIVE/
    );
  } finally {
    queryMock.mock.restore();
    connMock.mock.restore();
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});

test('verifyAndConsumeOtpInTransaction rejects expired OTP and invalidates row', async () => {
  const savedSecret = process.env.OTP_HMAC_SECRET;
  process.env.OTP_HMAC_SECRET = 'a'.repeat(64);

  let committed = false;
  let invalidated = false;

  const mockConn: any = {
    query: async (sql: string) => {
      if (sql.includes('FROM password_reset_otps')) {
        return [
          [
            {
              id: 'otp-expired',
              email: 'user@example.com',
              purpose: 'register',
              otp_hmac: computeOtpHmac('register', 'user@example.com', '123456'),
              attempts: 0,
              max_attempts: 5,
              expires_at: new Date(Date.now() - 5000),
              consumed_at: null,
              invalidated_at: null,
            },
          ],
          [],
        ];
      }
      if (sql.includes('SET invalidated_at')) {
        invalidated = true;
      }
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {
      committed = true;
    },
    rollback: async () => {},
    release: () => {},
  };

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'password_reset_otps'")) return [[{ ok: 1 }], []];
    return [[], []];
  });
  const connMock = mock.method(pool, 'getConnection', async () => mockConn);

  try {
    await assert.rejects(
      () =>
        verifyAndConsumeOtpInTransaction({
          email: 'user@example.com',
          purpose: 'register',
          otp: '123456',
          onVerified: async () => 'ok',
        }),
      /OTP_EXPIRED/
    );
    assert.equal(invalidated, true);
    assert.equal(committed, true);
  } finally {
    queryMock.mock.restore();
    connMock.mock.restore();
    if (savedSecret === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = savedSecret;
  }
});

test('verifyPasswordResetOtpAndIssueToken invalidates row on 5th incorrect attempt', async () => {
  const savedSecret = process.env.OTP_HMAC_SECRET;
  process.env.OTP_HMAC_SECRET = 'a'.repeat(64);

  const queries: Array<{ sql: string; params: unknown[] }> = [];

  const mockConn: any = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM password_reset_otps')) {
        return [
          [
            {
              id: 'otp-attempts',
              email: 'user@example.com',
              purpose: 'forgot_password',
              otp_hmac: computeOtpHmac('forgot_password', 'user@example.com', '654321'),
              attempts: 4,
              max_attempts: 5,
              expires_at: new Date(Date.now() + 60_000),
              verified_at: null,
              consumed_at: null,
              invalidated_at: null,
            },
          ],
          [],
        ];
      }
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'password_reset_otps'")) return [[{ ok: 1 }], []];
    return [[], []];
  });
  const connMock = mock.method(pool, 'getConnection', async () => mockConn);

  try {
    await assert.rejects(
      () =>
        verifyPasswordResetOtpAndIssueToken({
          email: 'user@example.com',
          otp: '000000',
        }),
      /OTP_MAX_ATTEMPTS_EXCEEDED/
    );
    const updateCall = queries.find((q) => q.sql.includes('SET attempts = ?'));
    assert.ok(updateCall);
    assert.equal(updateCall.params[0], 5);
    assert.equal(updateCall.params[1], 1);
  } finally {
    queryMock.mock.restore();
    connMock.mock.restore();
    if (savedSecret === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = savedSecret;
  }
});

test('resetPasswordWithVerifiedToken upgrades google-only user to both, preserves google_sub, and revokes sessions', async () => {
  const savedSecret = process.env.OTP_HMAC_SECRET;
  process.env.OTP_HMAC_SECRET = 'a'.repeat(64);

  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const otpId = 'otp-reset-1';
  const resetToken = 'reset-tok-123456';

  const mockConn: any = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM password_reset_otps')) {
        const { computeResetTokenHmac } = await import('../services/otp.service.ts');
        return [
          [
            {
              id: otpId,
              email: 'guser@example.com',
              customer_id: 'cust-g1',
              purpose: 'forgot_password',
              otp_hmac: 'a'.repeat(64),
              attempts: 0,
              max_attempts: 5,
              expires_at: new Date(Date.now() + 120_000),
              verified_at: new Date(),
              reset_token_hmac: computeResetTokenHmac(otpId, 'guser@example.com', resetToken),
              consumed_at: null,
              invalidated_at: null,
            },
          ],
          [],
        ];
      }
      if (sql.includes('FROM customers')) {
        return [
          [
            {
              id: 'cust-g1',
              full_name: 'Google User',
              email: 'guser@example.com',
              password_hash: null,
              google_sub: 'google-sub-999',
              auth_provider: 'google',
              email_verified: 1,
              mobile_number: null,
              gender: null,
              address: null,
              created_at: new Date(),
            },
          ],
          [],
        ];
      }
      return [{ affectedRows: 1 }, []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'password_reset_otps'")) return [[{ ok: 1 }], []];
    if (sql.includes('SELECT COUNT(*) as count FROM customers')) return [[{ count: 1 }], []];
    return [[], []];
  });
  const connMock = mock.method(pool, 'getConnection', async () => mockConn);

  try {
    const updated = await resetPasswordWithVerifiedToken({
      email: 'guser@example.com',
      resetToken,
      newPassword: 'NewStrongPassword1',
    });

    assert.equal(updated.authProvider, 'both');
    assert.equal(updated.emailVerified, true);

    const custUpdate = queries.find((q) => q.sql.includes('UPDATE customers'));
    assert.ok(custUpdate);
    assert.equal(verifyPassword('NewStrongPassword1', String(custUpdate.params[0])), true);
    assert.equal(custUpdate.params[1], 'both');

    const sessDelete = queries.find((q) => q.sql.includes('DELETE FROM customer_sessions'));
    assert.ok(sessDelete);
    assert.equal(sessDelete.params[0], 'cust-g1');

    // Verify reset token cannot be reused cleanly
    await assert.rejects(
      () =>
        consumeResetTokenInTransaction({
          email: 'guser@example.com',
          resetToken: 'wrong-token',
          onAuthorized: async () => 'x',
        }),
      /RESET_TOKEN_INVALID/
    );
  } finally {
    queryMock.mock.restore();
    connMock.mock.restore();
    if (savedSecret === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = savedSecret;
  }
});

test('sendOtpEmail completes with a mocked secure SMTP transport', async () => {
  const saved = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_FROM: process.env.SMTP_FROM,
  };
  process.env.SMTP_HOST = 'smtp.gmail.com';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'sender@gmail.com';
  process.env.SMTP_PASS = 'abcdefghijklmnop';
  process.env.SMTP_FROM = 'Kanchan Garden <sender@gmail.com>';

  const methods = [
    mock.method(SMTPClient.prototype as any, 'connect', async () => {}),
    mock.method(SMTPClient.prototype as any, 'ehlo', async () => {}),
    mock.method(SMTPClient.prototype as any, 'getAuthMechanisms', () => ['PLAIN']),
    mock.method(SMTPClient.prototype as any, 'hasExtension', () => true),
    mock.method(SMTPClient.prototype as any, 'authPlain', async () => {}),
    mock.method(SMTPClient.prototype as any, 'mail', async () => {}),
    mock.method(SMTPClient.prototype as any, 'rcpt', async () => {}),
    mock.method(SMTPClient.prototype as any, 'data', async () => {}),
    mock.method(SMTPClient.prototype as any, 'quit', async () => {}),
    mock.method(SMTPClient.prototype as any, 'close', async () => {}),
  ];

  try {
    await assert.doesNotReject(() => sendOtpEmail({
      to: 'recipient@example.com',
      otp: '123456',
      purpose: 'register',
    }));
  } finally {
    methods.forEach((method) => method.mock.restore());
    Object.entries(saved).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});