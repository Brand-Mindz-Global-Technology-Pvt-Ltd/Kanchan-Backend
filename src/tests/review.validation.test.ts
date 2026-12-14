import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReviewInput } from '../controllers/review.controller.ts';
import { detectImageSignature } from '../controllers/upload.controller.ts';

test('review validation accepts a bounded valid payload', () => {
  assert.deepEqual(validateReviewInput({ orderId: 'order-1', orderItemId: 2, productId: 'product-1', rating: 5, reviewText: 'Healthy plant.', expectedPhotoCount: 2 }), { orderId: 'order-1', orderItemId: 2, productId: 'product-1', rating: 5, reviewText: 'Healthy plant.', expectedPhotoCount: 2 });
});

test('review validation rejects invalid rating and oversized text', () => {
  assert.throws(() => validateReviewInput({ orderId: 'o', orderItemId: 1, productId: 'p', rating: 6, reviewText: 'ok' }));
  assert.throws(() => validateReviewInput({ orderId: 'o', orderItemId: 1, productId: 'p', rating: 4, reviewText: 'x'.repeat(2001) }));
});

test('review validation rejects more than five photos', () => {
  assert.throws(() => validateReviewInput({ orderId: 'o', orderItemId: 1, productId: 'p', rating: 4, reviewText: 'ok', expectedPhotoCount: 6 }));
});

test('review upload signature validation accepts supported formats and rejects unknown bytes', () => {
  assert.equal(detectImageSignature(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]))?.mime, 'image/jpeg');
  assert.equal(detectImageSignature(Buffer.from('not-an-image')), null);
});