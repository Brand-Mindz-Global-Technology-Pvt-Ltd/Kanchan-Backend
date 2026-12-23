import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

const REQUIRED_TABLE_COLUMNS: Record<string, string[]> = {
  coupons: ['id', 'code', 'discount_type', 'discount_value', 'minimum_order_value', 'expiry_date', 'usage_limit', 'status'],
  coupon_usage: ['id', 'coupon_id', 'order_id', 'customer_id', 'coupon_code', 'discount_amount'],
  coupon_reservations: ['id', 'coupon_id', 'payment_id', 'customer_id', 'coupon_code', 'discount_amount', 'status', 'expires_at'],
  orders: ['coupon_code', 'coupon_discount_amount'],
  payments: ['coupon_id', 'coupon_code', 'coupon_discount_amount', 'coupon_snapshot_json'],
};

const RECONCILIATION_TABLE_COLUMNS: Record<string, string[]> = {
  payment_reconciliations: ['id', 'payment_id', 'customer_id', 'merchant_transaction_id', 'verified_amount_paise', 'coupon_snapshot_json', 'reason', 'status'],
};

async function hasRequiredSchema(db: Pool | PoolConnection, required: Record<string, string[]>): Promise<boolean> {
  const names = Object.keys(required);
  const placeholders = names.map(() => '?').join(', ');
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (${placeholders})`,
    names,
  );
  const found = new Map<string, Set<string>>();
  for (const row of rows) {
    const table = String(row.table_name || row.TABLE_NAME || '').toLowerCase();
    const column = String(row.column_name || row.COLUMN_NAME || '').toLowerCase();
    if (!found.has(table)) found.set(table, new Set());
    found.get(table)!.add(column);
  }
  return Object.entries(required).every(([table, columns]) =>
    columns.every((column) => found.get(table)?.has(column)),
  );
}

export async function hasCouponMigrationSchema(db: Pool | PoolConnection): Promise<boolean> {
  return hasRequiredSchema(db, REQUIRED_TABLE_COLUMNS);
}

export async function ensureCouponMigrationSchema(db: Pool | PoolConnection): Promise<void> {
  if (!(await hasCouponMigrationSchema(db))) {
    throw new Error('MIGRATION_REQUIRED: Coupon Management database migration 007 is not applied or is incomplete.');
  }
}

export async function ensurePaymentReconciliationSchema(db: Pool | PoolConnection): Promise<void> {
  if (!(await hasRequiredSchema(db, RECONCILIATION_TABLE_COLUMNS))) {
    throw new Error('MIGRATION_REQUIRED: Payment reconciliation migration 008 is not applied or is incomplete.');
  }
}