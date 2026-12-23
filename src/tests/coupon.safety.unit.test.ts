import test from 'node:test';
import assert from 'node:assert/strict';
import { canReduceCouponUsageLimit, normalizeCouponExpiry } from '../services/coupon.service.ts';
import { hasCouponMigrationSchema } from '../services/coupon.schema.ts';

test('coupon usage limits cannot be reduced below consumed plus outstanding reservations', () => {
  assert.equal(canReduceCouponUsageLimit(5, 2, 3), true);
  assert.equal(canReduceCouponUsageLimit(4, 2, 3), false);
});

test('coupon expiry requires an explicit timezone and normalizes to UTC', () => {
  assert.equal(normalizeCouponExpiry('2030-01-01T12:00:00+05:30'), '2030-01-01T06:30:00.000Z');
  assert.throws(() => normalizeCouponExpiry('2030-01-01T12:00:00'), /explicit timezone/);
});

test('coupon migration readiness guard detects complete and incomplete schemas without a database', async () => {
  const required = {
    coupons: ['id', 'code', 'discount_type', 'discount_value', 'minimum_order_value', 'expiry_date', 'usage_limit', 'status'],
    coupon_usage: ['id', 'coupon_id', 'order_id', 'customer_id', 'coupon_code', 'discount_amount'],
    coupon_reservations: ['id', 'coupon_id', 'payment_id', 'customer_id', 'coupon_code', 'discount_amount', 'status', 'expires_at'],
    orders: ['coupon_code', 'coupon_discount_amount'],
    payments: ['coupon_id', 'coupon_code', 'coupon_discount_amount', 'coupon_snapshot_json'],
  } as const;
  const rows = Object.entries(required).flatMap(([table_name, columns]) => columns.map((column_name) => ({ table_name, column_name })));
  const fake = { query: async () => [rows, []] } as any;
  assert.equal(await hasCouponMigrationSchema(fake), true);
  assert.equal(await hasCouponMigrationSchema({ query: async () => [[{ table_name: 'coupons', column_name: 'id' }], []] } as any), false);
});