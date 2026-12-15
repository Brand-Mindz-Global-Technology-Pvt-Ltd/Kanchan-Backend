import crypto from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import type { Product, ProductVariant, ProductVariantInput, VariantType } from '../types/product.types.ts';

type VariantDb = Pick<PoolConnection, 'query'>;

export function normalizeVariants(type: VariantType | undefined, input: ProductVariantInput[] | undefined): ProductVariantInput[] {
  if (!type || type === 'None') return [];
  if (!Array.isArray(input) || input.length === 0) throw new Error('At least one product variant is required');
  const labels = new Set<string>();
  return input.map((raw) => {
    const label = String(raw.label || '').trim();
    const price = Number(raw.price);
    const originalPrice = raw.originalPrice === undefined || raw.originalPrice === null ? undefined : Number(raw.originalPrice);
    const stock = Number(raw.stock);
    const key = label.toLocaleLowerCase();
    if (!label) throw new Error('Variant label is required');
    if (labels.has(key)) throw new Error(`Duplicate variant label: ${label}`);
    if (!Number.isFinite(price) || price <= 0) throw new Error(`Variant price must be greater than 0 for '${label}'`);
    if (originalPrice !== undefined && (!Number.isFinite(originalPrice) || originalPrice < price)) throw new Error(`Original price must be greater than or equal to selling price for '${label}'`);
    if (!Number.isInteger(stock) || stock < 0) throw new Error(`Variant stock must be a non-negative integer for '${label}'`);
    labels.add(key);
    return originalPrice === undefined ? { id: raw.id, label, price, stock } : { id: raw.id, label, price, originalPrice, stock };
  });
}

export async function attachVariants(products: Product[], executor: VariantDb = pool): Promise<Product[]> {
  if (!products.length) return products;
  const [rows] = await executor.query<RowDataPacket[]>(
    `SELECT id, product_id, label, price, original_price, stock, sort_order
     FROM product_variants WHERE is_active = 1 AND product_id IN (${products.map(() => '?').join(',')}) ORDER BY sort_order, id`,
    products.map((product) => product.id),
  );
  const grouped = new Map<string, ProductVariant[]>();
  for (const row of rows) {
    const item: ProductVariant = { id: String(row.id), productId: String(row.product_id), label: String(row.label), price: Number(row.price), stock: Number(row.stock), sortOrder: Number(row.sort_order) || 0 };
    if (row.original_price != null) item.originalPrice = Number(row.original_price);
    grouped.set(item.productId, [...(grouped.get(item.productId) || []), item]);
  }
  for (const product of products) {
    product.variants = grouped.get(product.id) || [];
    const available = product.variants.filter((variant) => variant.stock > 0);
    if (available.length) {
      const minimum = Math.min(...available.map((variant) => variant.price));
      product.priceNumeric = minimum;
      product.price = `₹${minimum}`;
    }
    if (product.variantType !== 'None') product.stock = product.variants.reduce((sum, variant) => sum + variant.stock, 0);
  }
  return products;
}

export async function syncVariants(connection: PoolConnection, productId: string, type: VariantType, input?: ProductVariantInput[]): Promise<ProductVariant[]> {
  const variants = normalizeVariants(type, input);
  const [existingRows] = await connection.query<RowDataPacket[]>('SELECT id FROM product_variants WHERE product_id = ? FOR UPDATE', [productId]);
  const existingIds = new Set(existingRows.map((row) => String(row.id)));
  const submittedIds = new Set<string>();
  for (const variant of variants) {
    if (variant.id) {
      if (!existingIds.has(variant.id)) throw new Error(`VARIANT_ID_INVALID: Variant '${variant.id}' does not belong to product '${productId}'`);
      if (submittedIds.has(variant.id)) throw new Error(`Duplicate variant id: ${variant.id}`);
      submittedIds.add(variant.id);
    }
  }
  await connection.query('UPDATE product_variants SET is_active = 0, deactivated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE product_id = ?', [productId]);
  for (let index = 0; index < variants.length; index += 1) {
    const variant = variants[index]!;
    const variantId = variant.id || `${productId}-variant-${crypto.randomBytes(4).toString('hex')}`;
    if (variant.id) {
      await connection.query('UPDATE product_variants SET label = ?, price = ?, original_price = ?, stock = ?, sort_order = ?, is_active = 1, deactivated_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND product_id = ?', [variant.label, variant.price, variant.originalPrice ?? null, variant.stock, index, variantId, productId]);
    } else {
      await connection.query('INSERT INTO product_variants (id, product_id, label, price, original_price, stock, sort_order, is_active, deactivated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL)', [variantId, productId, variant.label, variant.price, variant.originalPrice ?? null, variant.stock, index]);
    }
  }
  const attached = await attachVariants([{ id: productId, variantType: type, variants: [], stock: 0 } as unknown as Product], connection);
  return attached[0]?.variants || [];
}
export async function replaceVariants(productId: string, type: VariantType, input?: ProductVariantInput[]): Promise<ProductVariant[]> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await syncVariants(connection, productId, type, input);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}