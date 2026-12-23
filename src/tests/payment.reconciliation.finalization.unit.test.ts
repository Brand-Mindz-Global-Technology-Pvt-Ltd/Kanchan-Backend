import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db.ts';
import { finalizeVerifiedPhonePeStatus } from '../services/payment.service.ts';

const couponSnapshot = { id: 'coupon-1', code: 'SAVE10', discountType: 'percentage' as const, discountValue: 10, discountAmount: 10, minimumOrderValue: 50, expiryDate: '2030-01-01T00:00:00.000Z' };
const payment = {
  id: 'pay-conflict', order_id: null, customer_id: 'cust-1', delivery_address_id: 'addr-1', merchant_transaction_id: 'KANCHAN-CONFLICT',
  subtotal: 100, total_savings: 0, delivery_fee: 0, total_amount: 90, amount_paise: 9000, status: 'initiated', finalized_at: null,
  coupon_snapshot_json: JSON.stringify(couponSnapshot),
  items_snapshot_json: { source: 'cart', items: [{ productId: 'prod-1', productName: 'Plant 1', price: 100, discountPerUnit: 0, quantity: 1, totalPrice: 100, totalSavings: 0, image: '/1.png' }] },
  delivery_address_snapshot_json: { name: 'Aarav Rao', phone: '9876543210', pincode: '560102', flatBuilding: '402 Green', streetColony: 'HSR Layout' },
};
const schemaRows = [
  ['coupons', ['id', 'code', 'discount_type', 'discount_value', 'minimum_order_value', 'expiry_date', 'usage_limit', 'status']],
  ['coupon_usage', ['id', 'coupon_id', 'order_id', 'customer_id', 'coupon_code', 'discount_amount']],
  ['coupon_reservations', ['id', 'coupon_id', 'payment_id', 'customer_id', 'coupon_code', 'discount_amount', 'status', 'expires_at']],
  ['orders', ['coupon_code', 'coupon_discount_amount']],
  ['payments', ['coupon_id', 'coupon_code', 'coupon_discount_amount', 'coupon_snapshot_json']],
  ['payment_reconciliations', ['id', 'payment_id', 'customer_id', 'merchant_transaction_id', 'verified_amount_paise', 'coupon_snapshot_json', 'reason', 'status']],
].flatMap(([table_name, columns]) => (columns as string[]).map((column_name) => ({ table_name, column_name })));

test('verified completed payment becomes pending reconciliation without second order or stock finalization', async () => {
  const queries: string[] = [];
  let rollbackCount = 0;
  const conn = {
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => { rollbackCount += 1; }, release: () => {},
    query: async (sql: string, params: unknown[] = []) => {
      queries.push(sql);
      if (sql.includes('information_schema.columns')) return [schemaRows, []];
      if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) return [[payment], []];
      if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) return [[{ id: 'prod-1', name: 'Plant 1', stock: 5 }], []];
      if (sql.includes('SELECT usage_limit FROM coupons')) return [[{ usage_limit: 1 }], []];
      if (sql.includes('FROM coupon_reservations')) return [[{ id: 'reservation-1', status: 'reserved' }], []];
      if (sql.includes('COUNT(*) AS used_count')) return [[{ used_count: 1 }], []];
      return [[], []];
    },
  };
  const connectionMock = mock.method(pool, 'getConnection', async () => conn as any);
  try {
    const result = await finalizeVerifiedPhonePeStatus({ merchantOrderId: 'KANCHAN-CONFLICT', fromCallback: false, statusResponse: { merchantOrderId: 'KANCHAN-CONFLICT', state: 'COMPLETED', amount: 9000, paymentDetails: [{ transactionId: 'TXN-CONFLICT', state: 'COMPLETED' }] } as any });
    assert.equal(result.status, 'pending');
    assert.match(result.failureReason || '', /authorized admin review/);
    assert.equal(rollbackCount, 1);
    assert.equal(queries.filter((sql) => sql.includes('INSERT INTO payment_reconciliations')).length, 1);
    assert.equal(queries.filter((sql) => sql.includes("SET status = 'paid'")).length, 0);
    assert.equal(queries.filter((sql) => sql.includes('UPDATE products')).length, 1);
  } finally { connectionMock.mock.restore(); }
});