import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import crypto from 'node:crypto';
import { pool } from '../config/db.ts';
import { ensurePaymentReconciliationSchema } from './coupon.schema.ts';
import type { CouponSnapshot } from './coupon.checkout.service.ts';
import type { OrderStatusResponse } from '@phonepe-pg/pg-sdk-node';

export interface PaymentReconciliationInput {
  paymentId: string;
  customerId: string;
  merchantTransactionId: string;
  gatewayTransactionId: string | undefined;
  verifiedAmountPaise: number;
  couponSnapshot?: CouponSnapshot | null;
  gatewayResponse: unknown;
  reason: string;
}

export async function recordCouponPaymentReconciliation(
  db: Pool | PoolConnection,
  input: PaymentReconciliationInput,
): Promise<void> {
  await ensurePaymentReconciliationSchema(db);
  const snapshot = input.couponSnapshot || null;
  await db.query(
    `INSERT INTO payment_reconciliations
      (id, payment_id, customer_id, merchant_transaction_id, gateway_transaction_id,
       verified_amount_paise, coupon_id, coupon_code, coupon_discount_amount,
       coupon_snapshot_json, gateway_response_json, reason, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unresolved')
     ON DUPLICATE KEY UPDATE
       gateway_transaction_id = COALESCE(VALUES(gateway_transaction_id), gateway_transaction_id),
       verified_amount_paise = VALUES(verified_amount_paise),
       coupon_id = COALESCE(VALUES(coupon_id), coupon_id),
       coupon_code = COALESCE(VALUES(coupon_code), coupon_code),
       coupon_discount_amount = VALUES(coupon_discount_amount),
       coupon_snapshot_json = COALESCE(VALUES(coupon_snapshot_json), coupon_snapshot_json),
       gateway_response_json = VALUES(gateway_response_json),
       reason = VALUES(reason),
       updated_at = CURRENT_TIMESTAMP`,
    [
      `pr-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      input.paymentId,
      input.customerId,
      input.merchantTransactionId,
      input.gatewayTransactionId || null,
      input.verifiedAmountPaise,
      snapshot?.id || null,
      snapshot?.code || null,
      snapshot?.discountAmount || 0,
      snapshot ? JSON.stringify(snapshot) : null,
      JSON.stringify(input.gatewayResponse),
      input.reason.slice(0, 255),
    ],
  );
}

export async function listUnresolvedPaymentReconciliations(db: Pool): Promise<RowDataPacket[]> {
  await ensurePaymentReconciliationSchema(db);
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, payment_id, customer_id, merchant_transaction_id, gateway_transaction_id,
            verified_amount_paise, coupon_id, coupon_code, coupon_discount_amount,
            coupon_snapshot_json, reason, status, created_at, updated_at
       FROM payment_reconciliations
      WHERE status = 'unresolved'
      ORDER BY created_at ASC`,
  );
  return rows;
}

export async function persistVerifiedCouponConflict(input: {
  paymentId: string;
  gatewayTransactionId: string | undefined;
  statusResponse: OrderStatusResponse;
  reason: string;
}): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT id, customer_id, merchant_transaction_id, amount_paise, coupon_snapshot_json
         FROM payments WHERE id = ? FOR UPDATE`,
      [input.paymentId],
    );
    const payment = rows[0];
    if (!payment) throw new Error('PAYMENT_NOT_FOUND: Payment record is unavailable for reconciliation');
    const snapshot = payment.coupon_snapshot_json
      ? JSON.parse(String(payment.coupon_snapshot_json)) as CouponSnapshot
      : null;
    await recordCouponPaymentReconciliation(connection, {
      paymentId: String(payment.id),
      customerId: String(payment.customer_id),
      merchantTransactionId: String(payment.merchant_transaction_id),
      gatewayTransactionId: input.gatewayTransactionId,
      verifiedAmountPaise: Number(payment.amount_paise),
      couponSnapshot: snapshot,
      gatewayResponse: input.statusResponse,
      reason: input.reason,
    });
    await connection.query(
      `UPDATE payments
          SET status = 'pending', last_verified_state = 'COMPLETED',
              gateway_transaction_id = COALESCE(?, gateway_transaction_id),
              failure_reason = ?, gateway_response_json = ?,
              verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND order_id IS NULL`,
      [input.gatewayTransactionId || null, 'PhonePe payment verified; coupon reconciliation requires authorized admin review.', JSON.stringify(input.statusResponse), input.paymentId],
    );
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch { /* preserve original error */ }
    throw error;
  } finally {
    connection.release();
  }
}