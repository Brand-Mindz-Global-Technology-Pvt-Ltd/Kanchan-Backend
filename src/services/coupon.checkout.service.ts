import crypto from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import { COUPON_FEATURE_ENABLED, couponFeatureUnavailable } from '../config/features.ts';
import { calculateCouponDiscount } from './coupon.calculation.ts';
import { ensureCouponMigrationSchema } from './coupon.schema.ts';
import type { CheckoutPricingSummary } from '../types/order.types.ts';

export interface CouponSnapshot {
  id: string;
  code: string;
  discountType: 'percentage' | 'fixed';
  discountValue: number;
  discountAmount: number;
  minimumOrderValue: number;
  expiryDate: string;
}

interface CouponRow extends RowDataPacket {
  id: string; code: string; discount_type: 'percentage' | 'fixed'; discount_value: string | number;
  minimum_order_value: string | number; expiry_date: Date | string; status: string;
}

const money = (value: number): number => Number(Math.max(0, value).toFixed(2));
const normalizeCode = (value: string): string => value.trim().toUpperCase();
const iso = (value: Date | string): string => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

async function enabled(connection: PoolConnection | typeof pool): Promise<void> {
  if (!COUPON_FEATURE_ENABLED) throw couponFeatureUnavailable();
  await ensureCouponMigrationSchema(connection);
}

export async function calculateCouponSnapshot(code: string, subtotal: number, connection = pool): Promise<CouponSnapshot> {
  await enabled(connection);
  const [rows] = await connection.query<CouponRow[]>(
    `SELECT id, code, discount_type, discount_value, minimum_order_value, expiry_date, status, usage_limit,
            (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = coupons.id) AS used_count,
            (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = coupons.id AND r.status = 'reserved') AS reserved_count
       FROM coupons WHERE code = ? LIMIT 1`,
    [normalizeCode(code)],
  );
  const coupon = rows[0];
  if (!coupon) throw new Error('INVALID_COUPON: Coupon code is invalid');
  if (coupon.status !== 'active') throw new Error('INVALID_COUPON: Coupon is inactive');
  if (new Date(coupon.expiry_date).getTime() <= Date.now()) throw new Error('INVALID_COUPON: Coupon has expired');
  if (Number(coupon.used_count || 0) + Number(coupon.reserved_count || 0) >= Number(coupon.usage_limit)) {
    throw new Error('INVALID_COUPON: Coupon usage limit has been reached');
  }
  const safeSubtotal = money(subtotal);
  const minimum = money(Number(coupon.minimum_order_value));
  if (safeSubtotal < minimum) throw new Error(`INVALID_COUPON: Minimum order value is \u20B9${minimum.toFixed(2)}`);
  const value = Number(coupon.discount_value);
  const result = calculateCouponDiscount(safeSubtotal, coupon.discount_type, value);
  if (result.totalPayable <= 0) throw new Error('INVALID_COUPON: Coupon would result in an unsupported zero-value payment');
  return { id: String(coupon.id), code: String(coupon.code), discountType: coupon.discount_type, discountValue: value, discountAmount: result.discountAmount, minimumOrderValue: minimum, expiryDate: iso(coupon.expiry_date) };
}

export function applyCouponToSummary(summary: CheckoutPricingSummary, coupon: CouponSnapshot): CheckoutPricingSummary {
  const totalPayable = money(summary.subtotal - coupon.discountAmount + summary.deliveryFee);
  return { ...summary, discount: coupon.discountAmount, totalPayable, couponCode: coupon.code, couponDiscountAmount: coupon.discountAmount };
}

export async function reserveCoupon(connection: PoolConnection, coupon: CouponSnapshot, paymentId: string, customerId: string, gatewayExpiresAt: Date | null = null): Promise<void> {
  await enabled(connection);
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT c.usage_limit,
            (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = c.id) AS used_count,
            (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = c.id AND r.status = 'reserved') AS reserved_count
       FROM coupons c WHERE c.id = ? FOR UPDATE`,
    [coupon.id],
  );
  const row = rows[0];
  if (!row) throw new Error('INVALID_COUPON: Coupon no longer exists');
  if (Number(row.used_count) + Number(row.reserved_count) >= Number(row.usage_limit)) throw new Error('INVALID_COUPON: Coupon usage limit has been reached');
  await connection.query(
    `INSERT INTO coupon_reservations (id, coupon_id, payment_id, customer_id, coupon_code, discount_amount, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?)`,
    [`cpr-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, coupon.id, paymentId, customerId, coupon.code, coupon.discountAmount, gatewayExpiresAt],
  );
}

export async function updateCouponReservationGatewayExpiry(connection: PoolConnection, paymentId: string, gatewayExpiresAt: Date | null): Promise<void> {
  if (!COUPON_FEATURE_ENABLED) return;
  const [reservationRows] = await connection.query<RowDataPacket[]>(`SELECT coupon_id FROM coupon_reservations WHERE payment_id = ? FOR UPDATE`, [paymentId]);
  if (!reservationRows[0]?.coupon_id) return;
  await connection.query(`SELECT id FROM coupons WHERE id = ? FOR UPDATE`, [reservationRows[0].coupon_id]);
  await connection.query(`UPDATE coupon_reservations SET expires_at = ? WHERE payment_id = ? AND status = 'reserved'`, [gatewayExpiresAt, paymentId]);
}

export async function finalizeCouponUsage(connection: PoolConnection, coupon: CouponSnapshot, paymentId: string, orderId: string, customerId: string): Promise<void> {
  await enabled(connection);
  const [couponRows] = await connection.query<RowDataPacket[]>(`SELECT usage_limit FROM coupons WHERE id = ? FOR UPDATE`, [coupon.id]);
  if (!couponRows[0]) throw new Error('COUPON_RESERVATION_MISSING: Coupon no longer exists');
  const [reservationRows] = await connection.query<RowDataPacket[]>(`SELECT id, status FROM coupon_reservations WHERE payment_id = ? AND coupon_id = ? FOR UPDATE`, [paymentId, coupon.id]);
  const reservation = reservationRows[0];
  if (!reservation || reservation.status === 'released') throw new Error('COUPON_RESERVATION_MISSING: Coupon reservation is not available');
  if (reservation.status === 'consumed') return;
  const [usageRows] = await connection.query<RowDataPacket[]>(`SELECT id FROM coupon_usage WHERE order_id = ? LIMIT 1`, [orderId]);
  if (!usageRows[0]) {
    const [countRows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS used_count FROM coupon_usage WHERE coupon_id = ?`, [coupon.id]);
    if (Number(countRows[0]?.used_count || 0) >= Number(couponRows[0].usage_limit)) {
      throw new Error('COUPON_USAGE_RECONCILIATION_REQUIRED: A verified payment reached an inconsistent coupon capacity state; manual reconciliation is required.');
    }
    await connection.query(`INSERT INTO coupon_usage (id, coupon_id, order_id, customer_id, coupon_code, discount_amount) VALUES (?, ?, ?, ?, ?, ?)`, [`cpu-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, coupon.id, orderId, customerId, coupon.code, coupon.discountAmount]);
  }
  await connection.query(`UPDATE coupon_reservations SET status = 'consumed', consumed_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'reserved'`, [reservation.id]);
}

export async function releaseCouponReservation(connection: PoolConnection, paymentId: string): Promise<void> {
  if (!COUPON_FEATURE_ENABLED) return;
  const [reservationRows] = await connection.query<RowDataPacket[]>(`SELECT coupon_id FROM coupon_reservations WHERE payment_id = ? FOR UPDATE`, [paymentId]);
  if (reservationRows[0]?.coupon_id) await connection.query(`SELECT id FROM coupons WHERE id = ? FOR UPDATE`, [reservationRows[0].coupon_id]);
  await connection.query(`UPDATE coupon_reservations SET status = 'released', released_at = UTC_TIMESTAMP() WHERE payment_id = ? AND status = 'reserved'`, [paymentId]);
}