import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db.ts';
import { recordCouponPaymentReconciliation, persistVerifiedCouponConflict } from '../services/payment.reconciliation.service.ts';
const schemaColumns = ['id', 'payment_id', 'customer_id', 'merchant_transaction_id', 'verified_amount_paise', 'coupon_snapshot_json', 'reason', 'status'];
const schemaRows = () => schemaColumns.map((column_name) => ({ table_name: 'payment_reconciliations', column_name }));

test('reconciliation insert is idempotent and preserves immutable coupon snapshot data', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = { query: async (sql: string, params: unknown[] = []) => { queries.push({ sql, params }); if (sql.includes('information_schema.columns')) return [schemaRows(), []]; return [[], []]; } } as any;
  const snapshot = { id: 'coupon-1', code: 'SAVE10', discountType: 'percentage' as const, discountValue: 10, discountAmount: 25, minimumOrderValue: 100, expiryDate: '2030-01-01T00:00:00.000Z' };
  const input = { paymentId: 'pay-1', customerId: 'cust-1', merchantTransactionId: 'm-1', gatewayTransactionId: 'txn-1', verifiedAmountPaise: 22500, couponSnapshot: snapshot, gatewayResponse: { state: 'COMPLETED', amount: 22500 }, reason: 'capacity conflict' };
  await recordCouponPaymentReconciliation(db, input);
  await recordCouponPaymentReconciliation(db, { ...input, reason: 'repeated callback' });
  const inserts = queries.filter((query) => query.sql.includes('INSERT INTO payment_reconciliations'));
  assert.equal(inserts.length, 2);
  assert.match(inserts[0]!.sql, /ON DUPLICATE KEY UPDATE/);
  assert.equal(inserts[0]!.params[9], JSON.stringify(snapshot));
});

test('verified coupon conflict persists pending payment outside the rolled-back order transaction', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const connection = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async (sql: string, params: unknown[] = []) => { queries.push({ sql, params }); if (sql.includes('information_schema.columns')) return [schemaRows(), []]; if (sql.includes('FROM payments WHERE id')) return [[{ id: 'pay-1', customer_id: 'cust-1', merchant_transaction_id: 'm-1', amount_paise: 22500, coupon_snapshot_json: JSON.stringify({ id: 'coupon-1', code: 'SAVE10', discountType: 'percentage', discountValue: 10, discountAmount: 25, minimumOrderValue: 100, expiryDate: '2030-01-01T00:00:00.000Z' }) }], []]; return [[], []]; } };
  const getConnection = mock.method(pool, 'getConnection', async () => connection as any);
  try {
    await persistVerifiedCouponConflict({ paymentId: 'pay-1', gatewayTransactionId: 'txn-1', statusResponse: { state: 'COMPLETED', amount: 22500 } as any, reason: 'COUPON_USAGE_RECONCILIATION_REQUIRED: capacity conflict' });
    assert.equal(queries.some((query) => query.sql.includes('INSERT INTO payment_reconciliations')), true);
    assert.ok(queries.find((query) => query.sql.includes("SET status = 'pending'")));
    assert.equal(queries.some((query) => query.sql.includes('INSERT INTO orders')), false);
    assert.equal(queries.some((query) => query.sql.includes('UPDATE products')), false);
  } finally { getConnection.mock.restore(); }
});