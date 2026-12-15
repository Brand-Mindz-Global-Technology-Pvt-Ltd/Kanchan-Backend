import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeVariants } from '../services/variant.service.ts';
import { calculateCheckoutItemPricing } from '../services/order.service.ts';

test('normalizes variant inputs and preserves submitted IDs', () => {
  assert.deepEqual(normalizeVariants('Size', [{ id: 'v-1', label: '12 x 12 inches', price: 100, originalPrice: 120, stock: 3 }]), [{ id: 'v-1', label: '12 x 12 inches', price: 100, originalPrice: 120, stock: 3 }]);
});

test('rejects duplicate labels, invalid prices, and negative stock', () => {
  assert.throws(() => normalizeVariants('Weight', [{ label: '1 kg', price: 10, stock: 1 }, { label: '1 KG', price: 12, stock: 1 }]), /Duplicate variant label/);
  assert.throws(() => normalizeVariants('Volume', [{ label: '250 ml', price: 0, stock: 1 }]), /price/);
  assert.throws(() => normalizeVariants('Size', [{ label: 'small', price: 10, stock: -1 }]), /stock/);
});

test('None removes submitted variants from the active set', () => {
  assert.deepEqual(normalizeVariants('None', [{ id: 'old', label: 'old', price: 10, stock: 1 }]), []);
});

test('checkout summary prices selected variants and preserves normal products', () => {
  const variant = (quantity: number) => calculateCheckoutItemPricing({ variant_type: 'Size', variant_id: 'v-1', variant_db_id: 'v-1', variant_price: 15, variant_original_price: null, variant_stock: 5, product_price_numeric: 24, product_original_price: null, product_stock: 0, quantity, product_id: 'p-1', variant: 'Small', pot_type: '', product_name: 'Plant', product_image: '' });
  assert.equal(variant(1).totalPrice, 15);
  assert.equal(variant(2).totalPrice, 30);
  assert.equal(calculateCheckoutItemPricing({ variant_type: 'None', variant_id: null, variant_db_id: null, variant_price: null, variant_original_price: null, variant_stock: null, product_price_numeric: 24, product_original_price: 30, product_stock: 4, quantity: 1, product_id: 'p-2', variant: null, pot_type: '', product_name: 'Normal', product_image: '' }).totalPrice, 24);
});

test('checkout summary rejects missing, inactive/mismatched, and insufficient variants', () => {
  const base = { variant_type: 'Size', variant_id: 'v-1', variant_price: 15, variant_original_price: null, variant_stock: 1, product_price_numeric: 24, product_original_price: null, product_stock: 0, quantity: 1, product_id: 'p-1', variant: 'Small', pot_type: '', product_name: 'Plant', product_image: '' };
  assert.throws(() => calculateCheckoutItemPricing({ ...base, variant_id: null, variant_db_id: null }), /VARIANT_REQUIRED/);
  assert.throws(() => calculateCheckoutItemPricing({ ...base, variant_db_id: 'v-2' }), /VARIANT_NOT_FOUND/);
  assert.throws(() => calculateCheckoutItemPricing({ ...base, variant_db_id: 'v-1', variant_stock: 0 }), /INSUFFICIENT_STOCK/);
});
