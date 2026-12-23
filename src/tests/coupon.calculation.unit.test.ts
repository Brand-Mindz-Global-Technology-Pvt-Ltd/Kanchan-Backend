import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCouponDiscount } from '../services/coupon.calculation.ts';

test('percentage coupons round to currency and cannot exceed subtotal', () => {
  assert.deepEqual(calculateCouponDiscount(999.99, 'percentage', 10), { discountAmount: 100, totalPayable: 899.99 });
  assert.deepEqual(calculateCouponDiscount(50, 'percentage', 100), { discountAmount: 50, totalPayable: 0 });
});

test('fixed coupons are capped at subtotal and payable never becomes negative', () => {
  assert.deepEqual(calculateCouponDiscount(125, 'fixed', 40), { discountAmount: 40, totalPayable: 85 });
  assert.deepEqual(calculateCouponDiscount(25, 'fixed', 100), { discountAmount: 25, totalPayable: 0 });
});
