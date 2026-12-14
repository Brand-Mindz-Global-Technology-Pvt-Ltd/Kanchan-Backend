import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db.ts';
import { consumeAuthRateLimit, makeRateLimitKey } from '../services/rate-limit.service.ts';

test('rate-limit keys are deterministic and do not contain the raw email or IP', () => {
  const key = makeRateLimitKey('otp_request', 'email', 'User@Example.com');
  assert.equal(key, makeRateLimitKey('otp_request', 'email', 'user@example.com'));
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key.includes('user@example.com'), false);
});

test('persistent rate limiter rejects an exhausted email or IP window', async () => {
  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'auth_rate_limits'")) return [[{ ok: 1 }], []];
    return [[], []];
  });
  const connection = {
    query: async (sql: string) => {
      if (sql.includes('FROM auth_rate_limits')) {
        return [[{
          rate_key: 'existing',
          window_started_at: new Date(Date.now() - 1000),
          request_count: 5,
        }], []];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    beginTransaction: async () => {},
    commit: async () => { throw new Error('Should not commit a rejected window'); },
    rollback: async () => {},
    release: () => {},
  };
  const connectionMock = mock.method(pool, 'getConnection', async () => connection as any);

  try {
    const result = await consumeAuthRateLimit({
      action: 'otp_request',
      email: 'user@example.com',
      ip: '203.0.113.10',
    });
    assert.equal(result.allowed, false);
    assert.ok(result.retryAfterSeconds > 0);
  } finally {
    queryMock.mock.restore();
    connectionMock.mock.restore();
  }
});

test('persistent rate limiter creates email and IP windows atomically when allowed', async () => {
  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'auth_rate_limits'")) return [[{ ok: 1 }], []];
    return [[], []];
  });
  let inserts = 0;
  let committed = false;
  const connection = {
    query: async (sql: string) => {
      if (sql.includes('FROM auth_rate_limits')) return [[], []];
      if (sql.includes('INSERT INTO auth_rate_limits')) { inserts += 1; return [{ affectedRows: 1 }, []]; }
      throw new Error(`Unexpected query: ${sql}`);
    },
    beginTransaction: async () => {},
    commit: async () => { committed = true; },
    rollback: async () => {},
    release: () => {},
  };
  const connectionMock = mock.method(pool, 'getConnection', async () => connection as any);

  try {
    const result = await consumeAuthRateLimit({
      action: 'otp_request',
      email: 'user@example.com',
      ip: '203.0.113.10',
    });
    assert.deepEqual(result, { allowed: true, retryAfterSeconds: 0 });
    assert.equal(inserts, 2);
    assert.equal(committed, true);
  } finally {
    queryMock.mock.restore();
    connectionMock.mock.restore();
  }
});