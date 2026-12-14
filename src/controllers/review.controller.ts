import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseJsonBody, sendJson } from '../middleware/http.middleware.ts';
import { detectImageSignature } from './upload.controller.ts';
import { authenticateAdminRequest } from './admin.controller.ts';
import * as customerService from '../services/customer.service.ts';
import * as reviewService from '../services/review.service.ts';
import type { ReviewStatus } from '../types/review.types.ts';

function bearer(req: IncomingMessage): string | null {
  const value = req.headers.authorization;
  return value?.startsWith('Bearer ') ? value.slice(7).trim() || null : null;
}

async function customer(req: IncomingMessage, res: ServerResponse) {
  const token = bearer(req);
  const result = token ? await customerService.verifySessionToken(token) : undefined;
  if (!result) { sendJson(res, 401, { success: false, error: 'Unauthorized' }); return null; }
  return result;
}

export function validateReviewInput(input: unknown): { orderId: string; orderItemId: number; productId: string; rating: number; reviewText: string; expectedPhotoCount: number } {
  const body = input as Record<string, unknown>;
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
  const orderItemId = Number(body.orderItemId);
  const rating = Number(body.rating);
  const reviewText = typeof body.reviewText === 'string' ? body.reviewText.trim() : '';
  const expectedPhotoCount = Number(body.expectedPhotoCount ?? 0);
  if (!orderId || !productId || !Number.isSafeInteger(orderItemId) || orderItemId <= 0) throw new Error('Validation failed: orderId, orderItemId, and productId are required.');
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('Validation failed: rating must be an integer from 1 to 5.');
  if (!reviewText || reviewText.length > 2000) throw new Error('Validation failed: review text is required and must be 2,000 characters or fewer.');
  if (!Number.isInteger(expectedPhotoCount) || expectedPhotoCount < 0 || expectedPhotoCount > 5) throw new Error('Validation failed: expectedPhotoCount must be between 0 and 5.');
  return { orderId, orderItemId, productId, rating, reviewText, expectedPhotoCount };
}

export async function create(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const auth = await customer(req, res); if (!auth) return;
    const body = await parseJsonBody(req); const input = validateReviewInput(body);
    const review = await reviewService.createReview(auth.id, input);
    sendJson(res, 201, { success: true, data: review });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create review';
    const status = message.startsWith('REVIEW_PURCHASE_NOT_ELIGIBLE') ? 403 : message.startsWith('REVIEW_ALREADY_EXISTS') ? 409 : message.startsWith('Validation failed') ? 400 : 500;
    sendJson(res, status, { success: false, error: message });
  }
}

export async function my(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try { const auth = await customer(req, res); if (!auth) return; sendJson(res, 200, { success: true, data: await reviewService.getMyReviews(auth.id) }); }
  catch { sendJson(res, 500, { success: false, error: 'Unable to load reviews' }); }
}

export async function product(req: IncomingMessage, res: ServerResponse, productId: string, url: URL): Promise<void> {
  try {
    const limit = Number(url.searchParams.get('limit') || 10); const offset = Number(url.searchParams.get('offset') || 0);
    sendJson(res, 200, { success: true, data: await reviewService.getProductReviews(productId, limit, offset) });
  } catch (error) {
    const dbError = error as { code?: string };
    if (dbError.code === 'ER_NO_SUCH_TABLE') { sendJson(res, 200, { success: true, data: { reviews: [], hasMore: false, summary: { averageRating: 0, reviewCount: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } } } }); return; }
    sendJson(res, 500, { success: false, error: 'Unable to load product reviews' });
  }
}

function dimensions(buffer: Buffer, ext: string): { width: number; height: number } | null {
  if (ext === 'png' && buffer.length >= 24) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (ext === 'webp' && buffer.length >= 30 && buffer.toString('ascii', 12, 16) === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  if (ext === 'jpg') {
    let i = 2;
    while (i + 9 < buffer.length) {
      if (buffer[i] !== 0xff) { i++; continue; }
      const marker = buffer[i + 1]!; const size = buffer.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
      i += 2 + size;
    }
  }
  return null;
}

async function readImage(req: IncomingMessage): Promise<{ buffer: Buffer; mimeType: string; ext: string }> {
  const max = 5 * 1024 * 1024; const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of req) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += b.length; if (total > max) throw new Error('REVIEW_IMAGE_TOO_LARGE'); chunks.push(b); }
  const buffer = Buffer.concat(chunks); const detected = detectImageSignature(buffer);
  if (!detected) throw new Error('INVALID_REVIEW_IMAGE');
  const rawMime = String(req.headers['content-type'] || '').split(';')[0]?.toLowerCase() || '';
  if (rawMime && rawMime !== 'application/octet-stream' && !(rawMime === 'image/jpg' && detected.mime === 'image/jpeg') && rawMime !== detected.mime) throw new Error('REVIEW_IMAGE_MIME_MISMATCH');
  const size = dimensions(buffer, detected.ext); if (!size || size.width < 1 || size.height < 1 || size.width > 10000 || size.height > 10000) throw new Error('INVALID_REVIEW_IMAGE_DIMENSIONS');
  return { buffer, mimeType: detected.mime, ext: detected.ext };
}

export async function uploadPhoto(req: IncomingMessage, res: ServerResponse, reviewId: string, url: URL): Promise<void> {
  let filePath: string | undefined;
  try {
    const auth = await customer(req, res); if (!auth) return;
    const file = await readImage(req); const sortOrder = Number(url.searchParams.get('sortOrder') || 1);
    if (!Number.isInteger(sortOrder) || sortOrder < 1 || sortOrder > 5) throw new Error('Validation failed: sortOrder must be between 1 and 5.');
    const dir = path.resolve(process.cwd(), 'uploads', 'reviews'); await fs.promises.mkdir(dir, { recursive: true });
    const filename = `review-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${file.ext}`; filePath = path.resolve(dir, filename);
    if (!filePath.startsWith(dir + path.sep)) throw new Error('Invalid review image path');
    await fs.promises.writeFile(filePath, file.buffer, { flag: 'wx' });
    const image = await reviewService.addReviewImage(auth.id, reviewId, { path: `/uploads/reviews/${filename}`, mimeType: file.mimeType, size: file.buffer.length, sortOrder });
    sendJson(res, 201, { success: true, data: { ...image, url: `/api/reviews/${encodeURIComponent(reviewId)}/images/${encodeURIComponent(image.id)}` } });
  } catch (error) {
    if (filePath) await fs.promises.unlink(filePath).catch(() => undefined);
    const message = error instanceof Error ? error.message : 'Unable to upload review image';
    const status = message === 'REVIEW_NOT_FOUND' ? 404 : message.includes('LIMIT') || message.includes('TOO_LARGE') ? 413 : message.startsWith('Validation') || message.startsWith('INVALID') || message.startsWith('REVIEW_IMAGE') ? 400 : 500;
    sendJson(res, status, { success: false, error: message });
  }
}

export async function serveImage(req: IncomingMessage, res: ServerResponse, reviewId: string, imageId: string): Promise<void> {
  const admin = req.url?.includes('admin=1') ? authenticateAdminRequest(req, res) : null;
  if (req.url?.includes('admin=1') && !admin) return;
  const image = admin ? await reviewService.getAnyReviewImageForAdmin(reviewId, imageId) : await reviewService.getApprovedReviewImage(reviewId, imageId);
  if (!image) { sendJson(res, 404, { success: false, error: 'Review image not found' }); return; }
  const root = path.resolve(process.cwd(), 'uploads', 'reviews'); const target = path.resolve(process.cwd(), image.path.replace(/^\/uploads\/reviews\//, 'uploads/reviews/'));
  if (!target.startsWith(root + path.sep)) { sendJson(res, 403, { success: false, error: 'Access denied' }); return; }
  try { const stat = await fs.promises.stat(target); res.writeHead(200, { 'Content-Type': image.mimeType, 'Content-Length': stat.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); if (req.method !== 'HEAD') fs.createReadStream(target).pipe(res); else res.end(); }
  catch { sendJson(res, 404, { success: false, error: 'Review image not found' }); }
}

function admin(req: IncomingMessage, res: ServerResponse) { return authenticateAdminRequest(req, res); }

export async function adminList(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!admin(req, res)) return; try { const status = url.searchParams.get('status') as ReviewStatus | null; const page = Math.max(1, Number(url.searchParams.get('page') || 1)); const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 20))); const result = await reviewService.getAdminReviews(status || undefined, url.searchParams.get('search') || undefined, limit, (page - 1) * limit); sendJson(res, 200, { success: true, data: { ...result, page, limit } }); } catch { sendJson(res, 500, { success: false, error: 'Unable to load admin reviews' }); }
}
export async function adminDetail(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { if (!admin(req, res)) return; const review = await reviewService.getReviewById(id); if (!review) { sendJson(res, 404, { success: false, error: 'Review not found' }); return; } sendJson(res, 200, { success: true, data: review }); }
export async function adminCount(req: IncomingMessage, res: ServerResponse): Promise<void> { if (!admin(req, res)) return; try { sendJson(res, 200, { success: true, data: await reviewService.getReviewCounts() }); } catch { sendJson(res, 500, { success: false, error: 'Unable to load review count' }); } }
export async function moderate(req: IncomingMessage, res: ServerResponse, id: string, status: 'approved' | 'rejected'): Promise<void> { const moderator = admin(req, res); if (!moderator) return; try { const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>; const review = await reviewService.moderateReview(id, moderator.id, status, typeof body.note === 'string' ? body.note : undefined); sendJson(res, 200, { success: true, data: review }); } catch (error) { const message = error instanceof Error ? error.message : 'Unable to moderate review'; sendJson(res, message.includes('MODERATED') ? 409 : 404, { success: false, error: message }); } }
