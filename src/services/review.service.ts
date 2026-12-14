import crypto from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
interface SummaryRow extends RowDataPacket { average_rating: number | string; review_count: number | string; one_star: number | string; two_star: number | string; three_star: number | string; four_star: number | string; five_star: number | string; }
import { pool } from '../config/db.ts';
import type { ProductReview, ReviewImage, ReviewStatus, ReviewSummary } from '../types/review.types.ts';

interface ReviewRow extends RowDataPacket {
  id: string; product_id: string; product_name: string; customer_name: string;
  order_id: string; order_number: string; order_item_id: number; rating: number;
  review_text: string; status: ReviewStatus; expected_photo_count: number;
  moderation_note?: string | null; moderated_at?: Date | string | null;
  created_at: Date | string;
}

function iso(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : String(value);
}

function id(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
}

function mapReview(row: ReviewRow, images: ReviewImage[] = []): ProductReview & { expectedPhotoCount: number } {
  return {
    id: String(row.id), productId: String(row.product_id), productName: String(row.product_name),
    customerName: String(row.customer_name), orderNumber: row.order_number ? String(row.order_number) : undefined,
    orderId: row.order_id ? String(row.order_id) : undefined, orderItemId: Number(row.order_item_id),
    rating: Number(row.rating), reviewText: String(row.review_text), status: row.status,
    createdAt: iso(row.created_at) || '', moderatedAt: iso(row.moderated_at),
    moderationNote: row.moderation_note || undefined, images, verifiedPurchase: true,
    expectedPhotoCount: Number(row.expected_photo_count || 0),
  };
}

async function attachImages(rows: ReviewRow[]): Promise<(ProductReview & { expectedPhotoCount: number })[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const [imageRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, review_id, storage_path, mime_type, file_size_bytes, sort_order
     FROM review_images WHERE review_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order ASC`, ids);
  const byReview = new Map<string, ReviewImage[]>();
  for (const image of imageRows) {
    const list = byReview.get(String(image.review_id)) || [];
    list.push({ id: String(image.id), storagePath: String(image.storage_path), mimeType: String(image.mime_type), fileSizeBytes: Number(image.file_size_bytes), sortOrder: Number(image.sort_order) });
    byReview.set(String(image.review_id), list);
  }
  return rows.map((row) => mapReview(row, byReview.get(String(row.id)) || []));
}

export async function createReview(customerId: string, input: { orderId: string; orderItemId: number; productId: string; rating: number; reviewText: string; expectedPhotoCount: number }): Promise<ProductReview> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [purchaseRows] = await connection.query<RowDataPacket[]>(
      `SELECT o.id, o.order_number, o.order_status, oi.id AS order_item_id, oi.product_id,
              oi.product_name, c.full_name AS customer_name
       FROM orders o JOIN order_items oi ON oi.order_id = o.id
       JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ? AND o.customer_id = ? AND o.order_status = 'delivered'
         AND oi.id = ? AND oi.product_id = ? LIMIT 1`,
      [input.orderId, customerId, input.orderItemId, input.productId]);
    const purchase = purchaseRows[0];
    if (!purchase) throw new Error('REVIEW_PURCHASE_NOT_ELIGIBLE: Only delivered products purchased by this customer can be reviewed.');

    const reviewId = id('review');
    await connection.query<ResultSetHeader>(
      `INSERT INTO product_reviews
       (id, customer_id, order_id, order_item_id, product_id, rating, review_text, expected_photo_count, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [reviewId, customerId, input.orderId, input.orderItemId, input.productId, input.rating, input.reviewText, input.expectedPhotoCount]);
    await connection.commit();
    return {
      id: reviewId, productId: String(purchase.product_id), productName: String(purchase.product_name),
      customerName: String(purchase.customer_name), orderNumber: String(purchase.order_number),
      orderId: input.orderId, orderItemId: input.orderItemId, rating: input.rating, reviewText: input.reviewText,
      status: 'pending', createdAt: new Date().toISOString(), images: [], verifiedPurchase: true,
    };
  } catch (error) {
    await connection.rollback();
    const dbError = error as { code?: string };
    if (dbError.code === 'ER_DUP_ENTRY') throw new Error('REVIEW_ALREADY_EXISTS: You have already reviewed this product from this order.');
    throw error;
  } finally { connection.release(); }
}

export async function getMyReviews(customerId: string): Promise<ProductReview[]> {
  const [rows] = await pool.query<ReviewRow[]>(
    `SELECT r.*, p.name AS product_name, c.full_name AS customer_name, o.order_number
     FROM product_reviews r JOIN products p ON p.id = r.product_id
     JOIN customers c ON c.id = r.customer_id JOIN orders o ON o.id = r.order_id
     WHERE r.customer_id = ? ORDER BY r.created_at DESC`, [customerId]);
  return attachImages(rows);
}

export async function getProductReviews(productId: string, limit = 10, offset = 0): Promise<{ reviews: ProductReview[]; summary: ReviewSummary; hasMore: boolean }> {
  const safeLimit = Math.min(Math.max(limit, 1), 50);
  const safeOffset = Math.max(offset, 0);
  const [rows] = await pool.query<ReviewRow[]>(
    `SELECT r.*, p.name AS product_name, c.full_name AS customer_name, o.order_number
     FROM product_reviews r JOIN products p ON p.id = r.product_id
     JOIN customers c ON c.id = r.customer_id JOIN orders o ON o.id = r.order_id
     WHERE r.product_id = ? AND r.status = 'approved'
     ORDER BY r.created_at DESC LIMIT ? OFFSET ?`, [productId, safeLimit + 1, safeOffset]);
  const hasMore = rows.length > safeLimit;
  const reviews = await attachImages(rows.slice(0, safeLimit));
  const [summaryRows] = await pool.query<SummaryRow[]>(
    `SELECT COUNT(*) AS review_count, COALESCE(AVG(rating), 0) AS average_rating,
       SUM(rating = 1) AS one_star, SUM(rating = 2) AS two_star, SUM(rating = 3) AS three_star,
       SUM(rating = 4) AS four_star, SUM(rating = 5) AS five_star
     FROM product_reviews WHERE product_id = ? AND status = 'approved'`, [productId]);
  const s: SummaryRow = summaryRows[0] || { average_rating: 0, review_count: 0, one_star: 0, two_star: 0, three_star: 0, four_star: 0, five_star: 0 } as SummaryRow;
  return { reviews, hasMore, summary: { averageRating: Number(s.average_rating || 0), reviewCount: Number(s.review_count || 0), distribution: { '1': Number(s.one_star || 0), '2': Number(s.two_star || 0), '3': Number(s.three_star || 0), '4': Number(s.four_star || 0), '5': Number(s.five_star || 0) } } };
}

export async function addReviewImage(customerId: string, reviewId: string, file: { path: string; mimeType: string; size: number; sortOrder: number }): Promise<ReviewImage> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT id, expected_photo_count FROM product_reviews WHERE id = ? AND customer_id = ? AND status = 'pending' FOR UPDATE`, [reviewId, customerId]);
    const review = rows[0];
    if (!review) throw new Error('REVIEW_NOT_FOUND');
    const [countRows] = await connection.query<RowDataPacket[]>("SELECT COUNT(*) AS count, COALESCE(SUM(file_size_bytes), 0) AS bytes FROM review_images WHERE review_id = ?", [reviewId]);
    const count = Number(countRows[0]?.count || 0);
    const bytes = Number(countRows[0]?.bytes || 0);
    if (bytes + file.size > 25 * 1024 * 1024) throw new Error("REVIEW_TOTAL_PHOTO_LIMIT_REACHED");
    if (count >= 5 || count >= Number(review.expected_photo_count)) throw new Error('REVIEW_PHOTO_LIMIT_REACHED');
    const image = { id: id('review-image'), storagePath: file.path, mimeType: file.mimeType, fileSizeBytes: file.size, sortOrder: file.sortOrder };
    await connection.query<ResultSetHeader>(`INSERT INTO review_images (id, review_id, storage_path, mime_type, file_size_bytes, sort_order) VALUES (?, ?, ?, ?, ?, ?)`, [image.id, reviewId, image.storagePath, image.mimeType, image.fileSizeBytes, image.sortOrder]);
    await connection.commit();
    return image;
  } catch (error) { await connection.rollback(); const dbError = error as { code?: string }; if (dbError.code === 'ER_DUP_ENTRY') throw new Error('REVIEW_PHOTO_DUPLICATE'); throw error; }
  finally { connection.release(); }
}

export async function getAdminReviews(status?: ReviewStatus, search?: string, limit = 20, offset = 0): Promise<{ reviews: ProductReview[]; total: number }> {
  const conditions: string[] = []; const params: (string | number)[] = [];
  if (status) { conditions.push('r.status = ?'); params.push(status); }
  if (search?.trim()) { conditions.push('(p.name LIKE ? OR c.full_name LIKE ? OR o.order_number LIKE ?)'); const q = `%${search.trim()}%`; params.push(q, q, q); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM product_reviews r JOIN products p ON p.id=r.product_id JOIN customers c ON c.id=r.customer_id JOIN orders o ON o.id=r.order_id ${where}`, params);
  const safeLimit = Math.min(Math.max(limit, 1), 100); const safeOffset = Math.max(offset, 0);
  const [rows] = await pool.query<ReviewRow[]>(`SELECT r.*, p.name AS product_name, c.full_name AS customer_name, o.order_number FROM product_reviews r JOIN products p ON p.id=r.product_id JOIN customers c ON c.id=r.customer_id JOIN orders o ON o.id=r.order_id ${where} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`, [...params, safeLimit, safeOffset]);
  return { reviews: await attachImages(rows), total: Number(countRows[0]?.total || 0) };
}

export async function getReviewById(reviewId: string): Promise<ProductReview & { expectedPhotoCount: number } | undefined> {
  const [rows] = await pool.query<ReviewRow[]>(`SELECT r.*, p.name AS product_name, c.full_name AS customer_name, o.order_number FROM product_reviews r JOIN products p ON p.id=r.product_id JOIN customers c ON c.id=r.customer_id JOIN orders o ON o.id=r.order_id WHERE r.id=? LIMIT 1`, [reviewId]);
  return (await attachImages(rows))[0];
}

export async function moderateReview(reviewId: string, moderatorId: string, status: 'approved' | 'rejected', note?: string): Promise<ProductReview> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    if (status === "approved") {
      const [photoRows] = await connection.query<RowDataPacket[]>("SELECT r.expected_photo_count, COUNT(i.id) AS uploaded FROM product_reviews r LEFT JOIN review_images i ON i.review_id=r.id WHERE r.id=? GROUP BY r.id", [reviewId]);
      if (!photoRows[0] || Number(photoRows[0].expected_photo_count) !== Number(photoRows[0].uploaded)) throw new Error("REVIEW_PHOTOS_INCOMPLETE");
    }
    const [result] = await connection.query<ResultSetHeader>(`UPDATE product_reviews SET status=?, moderation_note=?, moderated_by=?, moderated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'`, [status, note?.trim() || null, moderatorId, reviewId]);
    if (!result.affectedRows) throw new Error('REVIEW_ALREADY_MODERATED_OR_NOT_FOUND');
    await connection.commit();
  } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
  const review = await getReviewById(reviewId); if (!review) throw new Error('REVIEW_NOT_FOUND'); return review;
}

export async function getPendingCount(): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM product_reviews WHERE status='pending'`);
  return Number(rows[0]?.count || 0);
}

export async function getApprovedReviewImage(reviewId: string, imageId: string): Promise<{ path: string; mimeType: string } | undefined> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT i.storage_path, i.mime_type FROM review_images i JOIN product_reviews r ON r.id=i.review_id WHERE i.id=? AND i.review_id=? AND r.status='approved' LIMIT 1`, [imageId, reviewId]);
  const row = rows[0]; return row ? { path: String(row.storage_path), mimeType: String(row.mime_type) } : undefined;
}

export async function getAnyReviewImageForAdmin(reviewId: string, imageId: string): Promise<{ path: string; mimeType: string } | undefined> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT i.storage_path, i.mime_type FROM review_images i WHERE i.id=? AND i.review_id=? LIMIT 1`, [imageId, reviewId]);
  const row = rows[0]; return row ? { path: String(row.storage_path), mimeType: String(row.mime_type) } : undefined;
}


export async function getReviewCounts(): Promise<{ total: number; pending: number; approved: number; rejected: number }> { const [rows] = await pool.query<RowDataPacket[]>("SELECT status, COUNT(*) AS count FROM product_reviews GROUP BY status"); const counts = { total: 0, pending: 0, approved: 0, rejected: 0 }; for (const row of rows) { const key = String(row.status) as keyof typeof counts; if (key !== "total" && key in counts) counts[key] = Number(row.count || 0); } counts.total = counts.pending + counts.approved + counts.rejected; return counts; }
