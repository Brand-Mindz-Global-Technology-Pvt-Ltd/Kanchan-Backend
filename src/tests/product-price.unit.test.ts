import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeCreateProductPrices,
  normalizePrice,
  normalizeUpdatedProductPrices,
} from '../services/product.service.ts';

test('normalizes supported currency inputs to exactly one rupee symbol', () => {
  assert.equal(normalizePrice('1'), '₹1');
  assert.equal(normalizePrice('₹1'), '₹1');
  assert.equal(normalizePrice('₹20'), '₹20');
  assert.equal(normalizePrice('₹375'), '₹375');
  assert.equal(normalizePrice('₹19.50'), '₹19.50');
  assert.equal(normalizePrice('₹₹20'), '₹20');
});

test('normalizes product creation price and original price', () => {
  const normalized = normalizeCreateProductPrices({
    price: '₹1',
    originalPrice: '₹20',
  });

  assert.deepEqual(normalized, {
    price: '₹1',
    originalPrice: '₹20',
    priceNumeric: 1,
  });
});

test('normalizes product updates without duplicating symbols across repeated edits', () => {
  const existing = {
    price: '₹1',
    originalPrice: '₹20',
    priceNumeric: 1,
  };

  const firstUpdate = normalizeUpdatedProductPrices({ price: '₹375', originalPrice: '₹500' }, existing);
  const repeatedUpdate = normalizeUpdatedProductPrices({ price: firstUpdate.price, originalPrice: firstUpdate.originalPrice }, {
    ...existing,
    ...firstUpdate,
  });

  assert.deepEqual(firstUpdate, {
    price: '₹375',
    originalPrice: '₹500',
    priceNumeric: 375,
  });
  assert.deepEqual(repeatedUpdate, firstUpdate);
});

test('rejects invalid and non-positive numeric prices', () => {
  for (const value of ['', '₹', 'abc', '₹19abc', '0', '₹0', '-1']) {
    assert.throws(() => normalizePrice(value), /valid positive number/);
  }
});
