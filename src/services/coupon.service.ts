import crypto from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import { COUPON_FEATURE_ENABLED, couponFeatureUnavailable } from '../config/features.ts';
import { ensureCouponMigrationSchema } from './coupon.schema.ts';
import type { Coupon, CouponInput, CouponValidationResult } from '../types/coupon.types.ts';

interface CouponRow extends RowDataPacket {
  id: string; code: string; discount_type: string; discount_value: string | number;
  minimum_order_value: string | number; expiry_date: Date | string; usage_limit: number;
  usage_count: string | number; reserved_count?: string | number; status: string; created_at: Date | string; updated_at: Date | string;
}

const normalizeCode = (value: unknown): string => String(value || '').trim().toUpperCase();
const money = (value: number): number => Number(Math.max(0, value).toFixed(2));
const iso = (value: Date | string): string => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

async function requireReady(db: Pool | PoolConnection = pool): Promise<void> {
  if (!COUPON_FEATURE_ENABLED) throw couponFeatureUnavailable();
  await ensureCouponMigrationSchema(db);
}

export function normalizeCouponExpiry(value: unknown): string {
  const raw = String(value || '').trim();
  if (!/[zZ]|[+-]\d{2}:\d{2}$/.test(raw)) throw new Error('Validation failed: expiryDate must include an explicit timezone offset or Z');
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error('Validation failed: expiryDate must be a valid ISO-8601 date');
  return parsed.toISOString();
}

export function canReduceCouponUsageLimit(usageLimit: number, consumedCount: number, reservedCount: number): boolean { return Number.isInteger(usageLimit) && usageLimit > 0 && usageLimit >= consumedCount + reservedCount; }

function validateInput(input: CouponInput): CouponInput {
  const code = normalizeCode(input.code);
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code)) throw new Error('Validation failed: coupon code must be 3-32 letters, numbers, hyphens, or underscores');
  if (input.discountType !== 'percentage' && input.discountType !== 'fixed') throw new Error('Validation failed: discountType must be percentage or fixed');
  if (!Number.isFinite(input.discountValue) || input.discountValue <= 0 || (input.discountType === 'percentage' && input.discountValue > 100)) throw new Error('Validation failed: discountValue is invalid');
  if (!Number.isFinite(input.minimumOrderValue) || input.minimumOrderValue < 0) throw new Error('Validation failed: minimumOrderValue cannot be negative');
  if (!Number.isInteger(input.usageLimit) || input.usageLimit <= 0) throw new Error('Validation failed: usageLimit must be a positive integer');
  const status = input.status || 'active';
  if (status !== 'active' && status !== 'inactive') throw new Error('Validation failed: status must be active or inactive');
  return { ...input, code, expiryDate: normalizeCouponExpiry(input.expiryDate), discountValue: money(input.discountValue), minimumOrderValue: money(input.minimumOrderValue), status };
}

function map(row: CouponRow): Coupon {
  const count = Number(row.usage_count) || 0;
  const limit = Number(row.usage_limit);
  const reserved = Number(row.reserved_count) || 0;
  return { id: String(row.id), code: String(row.code), discountType: row.discount_type as Coupon['discountType'], discountValue: Number(row.discount_value), minimumOrderValue: Number(row.minimum_order_value), expiryDate: iso(row.expiry_date), usageLimit: limit, usageCount: count, reservedCount: reserved, remainingUsage: Math.max(0, limit - count - reserved), status: row.status as Coupon['status'], createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}

async function findCoupon(code: string, connection = pool): Promise<Coupon | null> {
  const [rows] = await connection.query<CouponRow[]>(`SELECT c.*, (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = c.id) AS usage_count, (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = c.id AND r.status = 'reserved') AS reserved_count FROM coupons c WHERE c.code = ? LIMIT 1`, [normalizeCode(code)]);
  return rows[0] ? map(rows[0]) : null;
}

export async function listCoupons(): Promise<Coupon[]> {
  await requireReady();
  const [rows] = await pool.query<CouponRow[]>(`SELECT c.*, (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = c.id) AS usage_count, (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = c.id AND r.status = 'reserved') AS reserved_count FROM coupons c ORDER BY c.created_at DESC`);
  return rows.map(map);
}

export async function createCoupon(raw: CouponInput): Promise<Coupon> {
  await requireReady();
  const input = validateInput(raw);
  const id = `cpn-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await pool.query<ResultSetHeader>(`INSERT INTO coupons (id, code, discount_type, discount_value, minimum_order_value, expiry_date, usage_limit, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, input.code, input.discountType, input.discountValue, input.minimumOrderValue, input.expiryDate, input.usageLimit, input.status]);
  } catch (error) {
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new Error('DUPLICATE_COUPON_CODE: Coupon code already exists');
    throw new Error('Unable to create coupon');
  }
  const coupon = await findCoupon(input.code);
  if (!coupon) throw new Error('Unable to load created coupon');
  return coupon;
}

export async function updateCoupon(id: string, raw: CouponInput): Promise<Coupon> {
  await requireReady();
  const input = validateInput(raw);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT c.id, (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = c.id) AS used_count, (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = c.id AND r.status = 'reserved') AS reserved_count FROM coupons c WHERE c.id = ? FOR UPDATE`, [id]);
    const current = rows[0];
    if (!current) throw new Error('COUPON_NOT_FOUND: Coupon not found');
    const minimumLimit = Number(current.used_count || 0) + Number(current.reserved_count || 0);
    if (!canReduceCouponUsageLimit(input.usageLimit, Number(current.used_count || 0), Number(current.reserved_count || 0))) throw new Error(`Validation failed: usageLimit cannot be below consumed and outstanding reserved usage (${minimumLimit})`);
    const [result] = await connection.query<ResultSetHeader>(`UPDATE coupons SET code = ?, discount_type = ?, discount_value = ?, minimum_order_value = ?, expiry_date = ?, usage_limit = ?, status = ? WHERE id = ?`, [input.code, input.discountType, input.discountValue, input.minimumOrderValue, input.expiryDate, input.usageLimit, input.status, id]);
    if (!result.affectedRows) throw new Error('COUPON_NOT_FOUND: Coupon not found');
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new Error('DUPLICATE_COUPON_CODE: Coupon code already exists');
    throw error;
  } finally {
    connection.release();
  }
  const coupon = await findCoupon(input.code);
  if (!coupon) throw new Error('Unable to load updated coupon');
  return coupon;
}

export async function deleteCoupon(id: string): Promise<void> {
  await requireReady();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [couponRows] = await connection.query<RowDataPacket[]>(`SELECT id, code FROM coupons WHERE id = ? FOR UPDATE`, [id]);
    const coupon = couponRows[0];
    if (!coupon) throw new Error('COUPON_NOT_FOUND: Coupon not found');
    const code = String(coupon.code);
    const [usageRows] = await connection.query<RowDataPacket[]>(`SELECT id FROM coupon_usage WHERE coupon_id = ? OR coupon_code = ? FOR UPDATE`, [id, code]);
    const [reservationRows] = await connection.query<RowDataPacket[]>(`SELECT id FROM coupon_reservations WHERE coupon_id = ? OR coupon_code = ? FOR UPDATE`, [id, code]);
    const [paymentRows] = await connection.query<RowDataPacket[]>(`SELECT id FROM payments WHERE coupon_id = ? OR coupon_code = ? FOR UPDATE`, [id, code]);
    const [orderRows] = await connection.query<RowDataPacket[]>(`SELECT id FROM orders WHERE coupon_code = ? FOR UPDATE`, [code]);
    if (usageRows.length || reservationRows.length || paymentRows.length || orderRows.length) throw new Error('COUPON_DELETE_BLOCKED: Coupon has existing usage, reservation, payment, or order references. Deactivate it instead.');
    const [result] = await connection.query<ResultSetHeader>(`DELETE FROM coupons WHERE id = ?`, [id]);
    if (!result.affectedRows) throw new Error('COUPON_NOT_FOUND: Coupon not found');
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
export async function validateCouponForSubtotal(customerId: string, code: string, subtotal: number): Promise<CouponValidationResult> {
  await requireReady();
  if (!customerId.trim()) throw new Error('Unauthorized');
  const coupon = await findCoupon(code);
  if (!coupon) throw new Error('INVALID_COUPON: Coupon code is invalid');
  if (coupon.status !== 'active') throw new Error('INVALID_COUPON: Coupon is inactive');
  if (new Date(coupon.expiryDate).getTime() <= Date.now()) throw new Error('INVALID_COUPON: Coupon has expired');
  if (coupon.usageCount + coupon.reservedCount >= coupon.usageLimit) throw new Error('INVALID_COUPON: Coupon usage limit has been reached');
  const safeSubtotal = money(subtotal);
  if (safeSubtotal < coupon.minimumOrderValue) throw new Error(`INVALID_COUPON: Minimum order value is \u20B9${coupon.minimumOrderValue.toFixed(2)}`);
  const discount = coupon.discountType === 'percentage' ? safeSubtotal * coupon.discountValue / 100 : coupon.discountValue;
  const discountAmount = money(Math.min(safeSubtotal, discount));
  const totalPayable = money(safeSubtotal - discountAmount);
  if (totalPayable <= 0) throw new Error('INVALID_COUPON: Coupon would result in an unsupported zero-value payment');
  return { coupon, discountAmount, subtotal: safeSubtotal, deliveryFee: 0, totalPayable };
}

export async function recordSuccessfulUsage(connection: PoolConnection, couponId: string, orderId: string, customerId: string, code: string, discountAmount: number): Promise<void> {
  await requireReady(connection);
  const [rows] = await connection.query<CouponRow[]>(`SELECT c.*, (SELECT COUNT(*) FROM coupon_usage u WHERE u.coupon_id = c.id) AS usage_count, (SELECT COUNT(*) FROM coupon_reservations r WHERE r.coupon_id = c.id AND r.status = 'reserved') AS reserved_count FROM coupons c WHERE c.id = ? FOR UPDATE`, [couponId]);
  const coupon = rows[0] ? map(rows[0]) : null;
  if (!coupon || coupon.usageCount >= coupon.usageLimit) throw new Error('COUPON_USAGE_RECONCILIATION_REQUIRED: Coupon usage limit has been reached unexpectedly');
  await connection.query(`INSERT INTO coupon_usage (id, coupon_id, order_id, customer_id, coupon_code, discount_amount) VALUES (?, ?, ?, ?, ?, ?)`, [`cpu-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, couponId, orderId, customerId, normalizeCode(code), money(discountAmount)]);
}