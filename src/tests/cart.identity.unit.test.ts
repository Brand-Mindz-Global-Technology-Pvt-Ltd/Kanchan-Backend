import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCartIdentityKey } from '../services/cart.service.ts';

const migration = 'database/migrations/006_add_product_variants.sql';

test('variant cart identity is stable when the display label changes', () => {
  assert.equal(buildCartIdentityKey('variant-42', 'Small'), buildCartIdentityKey('variant-42', 'Large'));
  assert.notEqual(buildCartIdentityKey('variant-42', 'Small'), buildCartIdentityKey('variant-43', 'Small'));
});

test('normal-product cart identity preserves the legacy label behavior', () => {
  assert.equal(buildCartIdentityKey(null, ''), 'label:');
  assert.equal(buildCartIdentityKey(undefined, 'Terracotta'), 'label:Terracotta');
});

test('migration defines a MariaDB generated stable identity and unique cart key', async () => {
  const contents = await import('node:fs/promises').then((fs) => fs.readFile(migration, 'utf8'));
  assert.match(contents, /cart_identity_key VARCHAR\(128\) AS \(IF\(variant_id IS NOT NULL/);
  assert.match(contents, /DROP INDEX uq_cart_customer_product_variant_pot/);
  assert.match(contents, /UNIQUE KEY uq_cart_customer_identity_pot \(customer_id, product_id, cart_identity_key, pot_type\)/);
  assert.match(contents, /ALTER TABLE cart_items[\s\S]*ADD CONSTRAINT fk_cart_variant[\s\S]*ON DELETE RESTRICT ON UPDATE RESTRICT/);
  assert.doesNotMatch(contents, /fk_cart_variant[\s\S]*ON DELETE RESTRICT ON UPDATE CASCADE/);
  const service = await import('node:fs/promises').then((fs) => fs.readFile('src/services/cart.service.ts', 'utf8'));
  assert.match(service, /SELECT id, quantity FROM cart_items[\s\S]*cart_identity_key = \?/);
});

test('concurrent cart additions are serialized before identity lookup', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile('src/services/cart.service.ts', 'utf8'));
  assert.match(source, /beginTransaction\(\)/);
  assert.match(source, /FOR UPDATE/);
  assert.match(source, /cart_identity_key = \?/);
});
