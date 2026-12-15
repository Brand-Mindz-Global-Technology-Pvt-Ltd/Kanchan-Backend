import crypto from 'node:crypto';
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import type { Product, CreateProductInput, UpdateProductInput } from '../types/product.types.ts';
import { attachVariants, syncVariants } from './variant.service.ts';

interface RatingRow extends RowDataPacket {
  product_id: string;
  average_rating: number | string;
  review_count: number | string;
}

interface ProductRow extends RowDataPacket {
  id: string;
  name: string;
  subtitle: string;
  badge: string | null;
  badge_bg: string | null;
  original_price: string;
  price: string;
  price_numeric: number | string;
  rating: number | string;
  image: string;
  images: any;
  category: string;
  category_id: string | null;
  light: string;
  stock: number;
  variant_type: Product['variantType'];
  description: string;
  created_at?: Date;
  updated_at?: Date;
}


const RUPEE_SYMBOL = "\u20B9";

export function normalizePrice(value: string): string {
  const numericText = value.trim().replaceAll(RUPEE_SYMBOL, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(numericText)) {
    throw new Error('Price must be a valid positive number');
  }

  const numericValue = Number(numericText);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    throw new Error('Price must be a valid positive number');
  }

  return `${RUPEE_SYMBOL}${numericText}`;
}


export function normalizeCreateProductPrices(input: Pick<CreateProductInput, 'price' | 'originalPrice' | 'priceNumeric'>): { price: string; originalPrice: string; priceNumeric: number } {
  const price = normalizePrice(input.price);
  return {
    price,
    originalPrice: input.originalPrice ? normalizePrice(input.originalPrice) : price,
    priceNumeric: input.priceNumeric ?? parsePriceNumeric(input.price),
  };
}


export function normalizeUpdatedProductPrices(input: Pick<UpdateProductInput, 'price' | 'originalPrice' | 'priceNumeric'>, existing: Pick<Product, 'price' | 'originalPrice' | 'priceNumeric'>): { price: string; originalPrice: string; priceNumeric: number } {
  return {
    price: input.price !== undefined ? normalizePrice(input.price) : existing.price,
    originalPrice: input.originalPrice !== undefined ? normalizePrice(input.originalPrice) : existing.originalPrice,
    priceNumeric: input.priceNumeric !== undefined ? input.priceNumeric : (input.price !== undefined ? parsePriceNumeric(input.price) : existing.priceNumeric),
  };
}

function mapRowToProduct(row: ProductRow): Product {
  let imagesArr: string[] | undefined = undefined;
  if (row.images) {
    if (Array.isArray(row.images)) {
      imagesArr = row.images;
    } else if (typeof row.images === 'string') {
      try {
        const parsed = JSON.parse(row.images);
        if (Array.isArray(parsed)) imagesArr = parsed;
      } catch {
        imagesArr = undefined;
      }
    }
  }

  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    badge: row.badge ?? undefined,
    badgeBg: row.badge_bg ?? undefined,
    originalPrice: row.original_price,
    price: row.price,
    priceNumeric: Number(row.price_numeric) || 0,
    rating: Number(row.rating) || 0,
    image: row.image,
    images: imagesArr,
    category: row.category,
    light: row.light,
    stock: Number(row.stock) || 0,
    variantType: row.variant_type || 'None',
    variants: [],
    description: row.description,
  };
}

// In-memory cache synced strictly after successful MySQL operations
const productCache: Map<string, Product> = new Map();

async function approvedRatings(productIds: string[]): Promise<Map<string, { rating: number; reviewCount: number }>> {
  const result = new Map<string, { rating: number; reviewCount: number }>();
  if (!productIds.length) return result;
  try {
    const [rows] = await pool.query<RatingRow[]>(
      `SELECT product_id,
              COALESCE(AVG(rating), 0) AS average_rating,
              COUNT(*) AS review_count
       FROM product_reviews
       WHERE status = ?
         AND product_id IN (${productIds.map(() => '?').join(',')})
       GROUP BY product_id`,
      ['approved', ...productIds]
    );
    for (const row of rows) {
      result.set(String(row.product_id), { rating: Number(row.average_rating) || 0, reviewCount: Number(row.review_count) || 0 });
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  return result;
}

function normalizeCategory(cat: string): string {
  return cat.toLowerCase().replace(/[-\s]+/g, '');
}

function parsePriceNumeric(priceStr: string): number {
  const numericOnly = priceStr.replace(/[^0-9.]/g, '');
  const parsed = parseFloat(numericOnly);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const HOME_PRODUCT_CATEGORIES = [
  'Indoor & Outdoor Plants',
  'Pots & Planters',
  'Seeds & Seedlings',
  'Soil & Growing Medium',
  'Organic Manure & Fertilizers',
  'Gardening Tools',
] as const;

function resolveCanonicalHomeCategory(categoryName: string): string | null {
  const normalizedTarget = normalizeCategory(categoryName);
  for (const cat of HOME_PRODUCT_CATEGORIES) {
    if (normalizeCategory(cat) === normalizedTarget) {
      return cat;
    }
  }
  return null;
}

/**
 * Validates category name against the categories table in MySQL or the canonical Home categories.
 * Returns the matching category row's id (nullable if not yet in categories table) and official name.
 */
async function validateAndGetCategory(categoryName: string): Promise<{ id: string | null; name: string }> {
  const cleanName = categoryName.trim();
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT id, name FROM categories WHERE LOWER(REPLACE(REPLACE(name, ' ', ''), '-', '')) = LOWER(REPLACE(REPLACE(?, ' ', ''), '-', '')) LIMIT 1",
    [cleanName]
  );
  const row = rows[0];
  if (row) {
    return { id: String(row['id']), name: String(row['name']) };
  }

  const canonicalHomeCat = resolveCanonicalHomeCategory(cleanName);
  if (canonicalHomeCat) {
    return { id: null, name: canonicalHomeCat };
  }

  throw new Error(`CATEGORY_NOT_FOUND: Category '${categoryName}' does not exist in categories table`);
}

export async function getAllProducts(category?: string): Promise<Product[]> {
  let query = 'SELECT * FROM products';
  const params: (string | number)[] = [];

  const isFilteredByCategory = Boolean(category && category.trim().toLowerCase() !== 'all');
  if (isFilteredByCategory && category) {
    query += " WHERE LOWER(REPLACE(REPLACE(category, ' ', ''), '-', '')) = LOWER(REPLACE(REPLACE(?, ' ', ''), '-', ''))";
    params.push(category.trim());
  }

  query += ' ORDER BY created_at ASC, id ASC';

  const [rows] = await pool.query<ProductRow[]>(query, params);
  const list = await attachVariants(rows.map(mapRowToProduct));

  if (!isFilteredByCategory) {
    productCache.clear();
  }
  for (const p of list) {
    productCache.set(p.id, p);
  }

  const ratings = await approvedRatings(list.map((p) => p.id));
  for (const product of list) {
    const aggregate = ratings.get(product.id);
    product.rating = aggregate?.rating || 0;
    (product as Product & { reviewCount?: number }).reviewCount = aggregate?.reviewCount || 0;
  }
  return list;
}

export async function getProductById(id: string): Promise<Product | undefined> {
  const [rows] = await pool.query<ProductRow[]>('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
  const row = rows[0];
  if (!row) {
    productCache.delete(id);
    return undefined;
  }
  const p = (await attachVariants([mapRowToProduct(row)]))[0];
  if (!p) return undefined;
  const ratings = await approvedRatings([p.id]);
  const aggregate = ratings.get(p.id);
  p.rating = aggregate?.rating || 0;
  (p as Product & { reviewCount?: number }).reviewCount = aggregate?.reviewCount || 0;
  productCache.set(p.id, p);
  return p;
}

export async function createProduct(input: CreateProductInput): Promise<Product> {
  const id = `product-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const normalizedPrices = normalizeCreateProductPrices(input);
  const { price: formattedPrice, originalPrice, priceNumeric } = normalizedPrices;
  const validatedCat = await validateAndGetCategory(input.category);
  const newProduct: Product = {
    id, name: input.name.trim(), subtitle: input.subtitle?.trim() || 'Indoor plant', badge: input.badge,
    badgeBg: input.badgeBg || '#06452E', originalPrice, price: formattedPrice, priceNumeric, rating: 0,
    image: input.image || '', images: input.images, category: validatedCat.name, light: input.light || 'indirect',
    stock: input.stock ?? 10, variantType: input.variantType || 'None', variants: [], description: input.description?.trim() || '',
  };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query<ResultSetHeader>(
      `INSERT INTO products (id, name, subtitle, badge, badge_bg, original_price, price, price_numeric, rating, image, images, category, category_id, light, stock, variant_type, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [newProduct.id, newProduct.name, newProduct.subtitle, newProduct.badge ?? null, newProduct.badgeBg ?? '#06452E', newProduct.originalPrice, newProduct.price, newProduct.priceNumeric, newProduct.rating, newProduct.image, newProduct.images ? JSON.stringify(newProduct.images) : null, newProduct.category, validatedCat.id, newProduct.light, newProduct.stock, newProduct.variantType, newProduct.description],
    );
    newProduct.variants = await syncVariants(connection, id, newProduct.variantType, input.variants);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  productCache.set(id, newProduct);
  return newProduct;
}

export async function updateProduct(id: string, input: UpdateProductInput): Promise<Product | null> {
  const [rows] = await pool.query<ProductRow[]>('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
  const existingRow = rows[0];
  if (!existingRow) { productCache.delete(id); return null; }
  const existing = mapRowToProduct(existingRow);
  let categoryId = existingRow.category_id;
  let categoryName = existing.category;
  if (input.category !== undefined) { const validatedCat = await validateAndGetCategory(input.category); categoryId = validatedCat.id; categoryName = validatedCat.name; }
  const normalizedPrices = normalizeUpdatedProductPrices(input, existing);
  const updated: Product = {
    id: existing.id, name: input.name !== undefined ? input.name.trim() : existing.name,
    subtitle: input.subtitle !== undefined ? input.subtitle.trim() : existing.subtitle,
    badge: input.badge !== undefined ? input.badge : existing.badge, badgeBg: input.badgeBg !== undefined ? input.badgeBg : existing.badgeBg,
    originalPrice: normalizedPrices.originalPrice, price: normalizedPrices.price, priceNumeric: normalizedPrices.priceNumeric, rating: 0,
    image: input.image !== undefined ? input.image : existing.image, images: input.images !== undefined ? input.images : existing.images,
    category: categoryName, light: input.light !== undefined ? input.light : existing.light, stock: input.stock !== undefined ? input.stock : existing.stock,
    variantType: input.variantType !== undefined ? input.variantType : existing.variantType, variants: existing.variants,
    description: input.description !== undefined ? input.description.trim() : existing.description,
  };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query<ResultSetHeader>(
      `UPDATE products SET name = ?, subtitle = ?, badge = ?, badge_bg = ?, original_price = ?, price = ?, price_numeric = ?, rating = ?, image = ?, images = ?, category = ?, category_id = ?, light = ?, stock = ?, variant_type = ?, description = ? WHERE id = ?`,
      [updated.name, updated.subtitle, updated.badge ?? null, updated.badgeBg ?? '#06452E', updated.originalPrice, updated.price, updated.priceNumeric, updated.rating, updated.image, updated.images ? JSON.stringify(updated.images) : null, updated.category, categoryId, updated.light, updated.stock, updated.variantType, updated.description, id],
    );
    if (input.variantType !== undefined || input.variants !== undefined) updated.variants = await syncVariants(connection, id, updated.variantType, input.variants);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  productCache.set(id, updated);
  return updated;
}
export async function deleteProduct(id: string): Promise<boolean> {
  const [result] = await pool.query<ResultSetHeader>('DELETE FROM products WHERE id = ?', [id]);
  const deleted = (result.affectedRows ?? 0) > 0;
  if (deleted) {
    productCache.delete(id);
  }
  return deleted;
}
