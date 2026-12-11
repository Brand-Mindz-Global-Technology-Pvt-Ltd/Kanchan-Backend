import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { StandardCheckoutClient, Env } from '@phonepe-pg/pg-sdk-node';
import { pool } from '../config/db.ts';
import {
  buildPhonePeRedirectUrl,
  getPhonePeConfig,
  withPhonePeTimeout,
} from '../config/phonepe.config.ts';
import {
  extractGatewayTransactionId,
  finalizeVerifiedPhonePeStatus,
  getPaymentStatus,
  handlePhonePeCallback,
  prepareOnlinePayment,
  resolvePhonePeCallbackIdentifiers,
} from '../services/payment.service.ts';
import * as orderService from '../services/order.service.ts';
import type { SafeCustomer } from '../types/customer.types.ts';

const sampleCustomer: SafeCustomer = {
  id: 'cust-1',
  fullName: 'Aarav Rao',
  email: 'aarav@example.com',
  mobileNumber: '9876543210',
  authProvider: 'local',
  emailVerified: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const sampleAddress = {
  id: 'addr-1',
  customerId: 'cust-1',
  name: 'Aarav Rao',
  phone: '9876543210',
  pincode: '560102',
  flatBuilding: '402 Green',
  streetColony: 'HSR Layout',
  tag: 'HOME',
  isDefault: true,
  createdAt: '',
  updatedAt: '',
};

function createFakeConnection(
  queriesLog: Array<{ sql: string; params: unknown[] }>,
  handler: (sql: string, params: unknown[]) => unknown,
  lifecycle?: { onBegin?: () => Promise<void> | void; onCommit?: () => void; onRollback?: () => void }
) {
  return {
    beginTransaction: async () => {
      await lifecycle?.onBegin?.();
    },
    commit: async () => {
      lifecycle?.onCommit?.();
    },
    rollback: async () => {
      lifecycle?.onRollback?.();
    },
    release: () => {},
    query: async (sql: string, params: unknown[] = []) => {
      queriesLog.push({ sql, params });
      return handler(sql, params);
    },
  };
}

test('getPhonePeConfig fails clearly with missing variable names when credentials are absent', () => {
  const saved = {
    PHONEPE_CLIENT_ID: process.env.PHONEPE_CLIENT_ID,
    PHONEPE_CLIENT_SECRET: process.env.PHONEPE_CLIENT_SECRET,
    PHONEPE_REDIRECT_URL: process.env.PHONEPE_REDIRECT_URL,
    PHONEPE_ENV: process.env.PHONEPE_ENV,
    FRONTEND_URL: process.env.FRONTEND_URL,
  };

  delete process.env.PHONEPE_CLIENT_ID;
  delete process.env.PHONEPE_CLIENT_SECRET;
  delete process.env.PHONEPE_REDIRECT_URL;
  delete process.env.FRONTEND_URL;

  try {
    assert.throws(
      () => getPhonePeConfig(),
      (err: unknown) =>
        err instanceof Error &&
        err.message.startsWith('PHONEPE_CONFIG_MISSING:') &&
        err.message.includes('PHONEPE_CLIENT_ID') &&
        err.message.includes('PHONEPE_CLIENT_SECRET')
    );
  } finally {
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});

test('buildPhonePeRedirectUrl appends merchantOrderId without dropping existing URL origin/path', () => {
  const url = buildPhonePeRedirectUrl('https://kanchangarden.in/payment', 'KANCHAN-123');
  assert.equal(url, 'https://kanchangarden.in/payment?merchantOrderId=KANCHAN-123');
});

test('resolvePhonePeCallbackIdentifiers prefers original merchant order ID and rejects conflicts', () => {
  assert.deepEqual(
    resolvePhonePeCallbackIdentifiers({
      originalMerchantOrderId: 'KANCHAN-ORIGINAL',
      merchantOrderId: 'KANCHAN-ORIGINAL',
      orderId: 'OMO-GATEWAY',
    }),
    { merchantOrderId: 'KANCHAN-ORIGINAL', gatewayOrderId: 'OMO-GATEWAY' }
  );

  assert.deepEqual(
    resolvePhonePeCallbackIdentifiers({ orderId: 'OMO-GATEWAY' }),
    { gatewayOrderId: 'OMO-GATEWAY' }
  );

  assert.throws(
    () =>
      resolvePhonePeCallbackIdentifiers({
        originalMerchantOrderId: 'KANCHAN-A',
        merchantOrderId: 'KANCHAN-B',
      }),
    /Conflicting merchant order identifiers/
  );

  assert.throws(
    () => resolvePhonePeCallbackIdentifiers({}),
    /Missing merchant or gateway order identifier/
  );
});

test('withPhonePeTimeout rejects when operation exceeds timeout', async () => {
  await assert.rejects(
    () => withPhonePeTimeout(new Promise(() => {}), 'slow-call', 15),
    /PHONEPE_GATEWAY_TIMEOUT/
  );
});

test('prepareOnlinePayment fails safely with MIGRATION_REQUIRED when migration 002 schema is missing', async () => {
  const queriedTables: string[] = [];
  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    queriedTables.push(sql);
    if (sql.includes('information_schema.columns')) {
      return [[], []];
    }
    throw new Error(`Unexpected SQL queried pre-migration: ${sql}`);
  });

  try {
    await assert.rejects(
      () =>
        prepareOnlinePayment(sampleCustomer, {
          deliveryAddressId: 'addr-1',
          idempotencyKey: 'idem-1',
        }),
      /MIGRATION_REQUIRED/
    );
    assert.equal(queriedTables.length, 1);
    assert.ok(queriedTables[0]!.includes('information_schema.columns'));
  } finally {
    queryMock.mock.restore();
  }
});

test('extractGatewayTransactionId picks completed paymentDetail transactionId cleanly', () => {
  const txn = extractGatewayTransactionId({
    state: 'COMPLETED',
    paymentDetails: [
      { transactionId: 'TXN_FAILED_1', state: 'FAILED' } as any,
      { transactionId: 'TXN_SUCCESS_2', state: 'COMPLETED' } as any,
    ],
  });
  assert.equal(txn, 'TXN_SUCCESS_2');
});

test('extractGatewayTransactionId returns undefined (never orderId) when actual transactionId is missing', () => {
  const txnEmpty = extractGatewayTransactionId({
    state: 'COMPLETED',
    orderId: 'OMO123456789',
    paymentDetails: [],
  } as any);
  assert.equal(txnEmpty, undefined);

  const txnOnlyFailed = extractGatewayTransactionId({
    state: 'COMPLETED',
    orderId: 'OMO123456789',
    paymentDetails: [{ transactionId: 'TXN_FAILED_ONLY', state: 'FAILED' } as any],
  } as any);
  assert.equal(txnOnlyFailed, undefined);
});

test('finalizeVerifiedPhonePeStatus stores NULL transaction_id when gateway transactionId is unavailable', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const conn = createFakeConnection(queries, (sql) => {
    if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
      return [
        [
          {
            id: 'pay-null-txn',
            order_id: null,
            customer_id: 'cust-1',
            delivery_address_id: 'addr-1',
            merchant_transaction_id: 'KANCHAN-NULL-TXN',
            subtotal: 500,
            total_savings: 0,
            delivery_fee: 99,
            total_amount: 599,
            amount_paise: 59900,
            status: 'initiated',
            finalized_at: null,
            items_snapshot_json: {
              source: 'buy_now',
              items: [
                {
                  productId: 'prod-a',
                  productName: 'Monstera',
                  price: 500,
                  discountPerUnit: 0,
                  quantity: 1,
                  totalPrice: 500,
                  totalSavings: 0,
                  image: '/a.png',
                },
              ],
            },
            delivery_address_snapshot_json: sampleAddress,
          },
        ],
        [],
      ];
    }
    if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
      return [[{ id: 'prod-a', name: 'Monstera', stock: 5 }], []];
    }
    if (sql.includes('FROM customer_addresses')) return [[{ id: 'addr-1' }], []];
    if (sql.includes('FROM customers')) {
      return [[{ email: 'aarav@example.com', mobile_number: '9876543210' }], []];
    }
    return [[], []];
  });

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);

  try {
    const res = await finalizeVerifiedPhonePeStatus({
      merchantOrderId: 'KANCHAN-NULL-TXN',
      fromCallback: false,
      statusResponse: {
        orderId: 'OMO-SHOULD-NOT-BE-TXN',
        merchantOrderId: 'KANCHAN-NULL-TXN',
        state: 'COMPLETED',
        amount: 59900,
        expireAt: Date.now() + 60000,
        paymentDetails: [],
      },
    });

    assert.equal(res.status, 'paid');
    assert.equal(res.gatewayTransactionId, undefined);
    const insertOrder = queries.find((q) => q.sql.includes('INSERT INTO orders'));
    assert.ok(insertOrder);
    // transaction_id param is null, merchant_transaction_id param is 'KANCHAN-NULL-TXN'
    assert.equal(insertOrder!.params[15], null);
    assert.equal(insertOrder!.params[16], 'KANCHAN-NULL-TXN');
    assert.ok(!insertOrder!.params.includes('OMO-SHOULD-NOT-BE-TXN'));
  } finally {
    connMock.mock.restore();
  }
});

test('finalizeVerifiedPhonePeStatus creates confirmed order once, deducts stock once, and preserves quantities added after checkout', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const conn = createFakeConnection(queries, (sql, params) => {
    if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
      return [
        [
          {
            id: 'pay-1',
            order_id: null,
            customer_id: 'cust-1',
            delivery_address_id: 'addr-1',
            merchant_transaction_id: 'KANCHAN-ORD-1',
            phonepe_order_id: 'OMO-1',
            gateway_transaction_id: null,
            subtotal: 500,
            total_savings: 100,
            delivery_fee: 99,
            total_amount: 599,
            amount_paise: 59900,
            status: 'initiated',
            finalized_at: null,
            items_snapshot_json: {
              source: 'cart',
              items: [
                {
                  productId: 'prod-a',
                  productName: 'Monstera',
                  variant: 'Medium',
                  potType: 'Ceramic',
                  price: 500,
                  originalPrice: 600,
                  discountPerUnit: 100,
                  quantity: 1,
                  totalPrice: 500,
                  totalSavings: 100,
                  image: '/a.png',
                },
                {
                  productId: 'prod-b',
                  productName: 'Peace Lily',
                  variant: 'Small',
                  potType: 'Grower',
                  price: 200,
                  discountPerUnit: 0,
                  quantity: 1,
                  totalPrice: 200,
                  totalSavings: 0,
                  image: '/b.png',
                },
              ],
            },
            delivery_address_snapshot_json: sampleAddress,
          },
        ],
        [],
      ];
    }
    if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
      return [[{ id: params[0], name: 'Plant', stock: 5 }], []];
    }
    if (sql.includes('FROM customer_addresses')) return [[{ id: 'addr-1' }], []];
    if (sql.includes('FROM customers')) {
      return [[{ email: 'aarav@example.com', mobile_number: '9876543210' }], []];
    }
    if (sql.includes('FROM cart_items') && sql.includes('FOR UPDATE')) {
      // Customer increased prod-a (Medium) from qty 1 -> 3 after checkout prep; prod-b (Small) was removed or replaced by Large
      if (params[1] === 'prod-a') {
        return [[{ id: 77, quantity: 3 }], []];
      }
      return [[], []];
    }
    return [[], []];
  });

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);
  const queryMock = mock.method(pool, 'query', async () => [[], []] as any);

  try {
    const res = await finalizeVerifiedPhonePeStatus({
      merchantOrderId: 'KANCHAN-ORD-1',
      fromCallback: true,
      statusResponse: {
        orderId: 'OMO-1',
        merchantOrderId: 'KANCHAN-ORD-1',
        state: 'COMPLETED',
        amount: 59900,
        expireAt: Date.now() + 60000,
        paymentDetails: [{ transactionId: 'PP-TXN-999', state: 'COMPLETED' } as any],
      },
    });

    assert.equal(res.status, 'paid');
    assert.equal(res.alreadyFinalized, false);
    assert.equal(res.gatewayTransactionId, 'PP-TXN-999');
    assert.ok(res.orderId);

    const stockUpdates = queries.filter((q) =>
      q.sql.includes('UPDATE products SET stock = stock - ?')
    );
    assert.equal(stockUpdates.length, 2);

    // Exact snapshot variant decrement (3 -> 2) without deleting prod-a or touching other variants of prod-b
    const cartUpdates = queries.filter((q) =>
      q.sql.includes('UPDATE cart_items SET quantity = quantity - ?')
    );
    const fullCartDeletes = queries.filter(
      (q) => q.sql.trim() === 'DELETE FROM cart_items WHERE customer_id = ?'
    );
    assert.equal(cartUpdates.length, 1);
    assert.deepEqual(cartUpdates[0]!.params, [1, 77]);
    assert.equal(fullCartDeletes.length, 0);
  } finally {
    connMock.mock.restore();
    queryMock.mock.restore();
  }
});

test('insufficient stock rolls back entire transaction cleanly without creating order or marking paid', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let committed = false;
  let rolledBack = false;

  const conn = createFakeConnection(
    queries,
    (sql, params) => {
      if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
        return [
          [
            {
              id: 'pay-stock-fail',
              order_id: null,
              customer_id: 'cust-1',
              delivery_address_id: 'addr-1',
              merchant_transaction_id: 'KANCHAN-LOW-STOCK',
              subtotal: 1000,
              total_savings: 0,
              delivery_fee: 0,
              total_amount: 1000,
              amount_paise: 100000,
              status: 'initiated',
              finalized_at: null,
              items_snapshot_json: {
                source: 'cart',
                items: [
                  {
                    productId: 'prod-1',
                    productName: 'Plant 1',
                    price: 500,
                    discountPerUnit: 0,
                    quantity: 1,
                    totalPrice: 500,
                    totalSavings: 0,
                    image: '/1.png',
                  },
                  {
                    productId: 'prod-2',
                    productName: 'Plant 2',
                    price: 500,
                    discountPerUnit: 0,
                    quantity: 2,
                    totalPrice: 1000,
                    totalSavings: 0,
                    image: '/2.png',
                  },
                ],
              },
              delivery_address_snapshot_json: sampleAddress,
            },
          ],
          [],
        ];
      }
      if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
        if (params[0] === 'prod-1') {
          return [[{ id: 'prod-1', name: 'Plant 1', stock: 5 }], []];
        }
        return [[{ id: 'prod-2', name: 'Plant 2', stock: 1 }], []]; // insufficient for qty 2
      }
      return [[], []];
    },
    {
      onCommit: () => {
        committed = true;
      },
      onRollback: () => {
        rolledBack = true;
      },
    }
  );

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);
  const postRollbackAuditQueries: unknown[][] = [];
  const queryMock = mock.method(pool, 'query', async (sql: string, params: unknown[]) => {
    postRollbackAuditQueries.push([sql, params]);
    return [[], []] as any;
  });

  try {
    await assert.rejects(
      () =>
        finalizeVerifiedPhonePeStatus({
          merchantOrderId: 'KANCHAN-LOW-STOCK',
          fromCallback: false,
          statusResponse: {
            orderId: 'OMO-STOCK',
            merchantOrderId: 'KANCHAN-LOW-STOCK',
            state: 'COMPLETED',
            amount: 100000,
            expireAt: Date.now() + 60000,
            paymentDetails: [{ transactionId: 'TXN_STOCK_1', state: 'COMPLETED' } as any],
          },
        }),
      /INSUFFICIENT_STOCK_AFTER_PAYMENT/
    );

    assert.equal(committed, false);
    assert.equal(rolledBack, true);
    assert.equal(queries.filter((q) => q.sql.includes('INSERT INTO orders')).length, 0);
    assert.equal(queries.filter((q) => q.sql.includes('DELETE FROM cart_items')).length, 0);
    // Post-rollback failure note saved WITHOUT marking paid or setting finalized_at/order_id
    assert.equal(postRollbackAuditQueries.length, 1);
  } finally {
    connMock.mock.restore();
    queryMock.mock.restore();
  }
});

test('order creation failure rolls back stock decrements and never leaves payment finalized as paid', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let committed = false;
  let rolledBack = false;

  const conn = createFakeConnection(
    queries,
    (sql) => {
      if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
        return [
          [
            {
              id: 'pay-order-err',
              order_id: null,
              customer_id: 'cust-1',
              delivery_address_id: 'addr-1',
              merchant_transaction_id: 'KANCHAN-ORD-FAIL',
              subtotal: 500,
              total_savings: 0,
              delivery_fee: 99,
              total_amount: 599,
              amount_paise: 59900,
              status: 'initiated',
              finalized_at: null,
              items_snapshot_json: {
                source: 'cart',
                items: [
                  {
                    productId: 'prod-1',
                    productName: 'Plant 1',
                    price: 500,
                    discountPerUnit: 0,
                    quantity: 1,
                    totalPrice: 500,
                    totalSavings: 0,
                    image: '/1.png',
                  },
                ],
              },
              delivery_address_snapshot_json: sampleAddress,
            },
          ],
          [],
        ];
      }
      if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
        return [[{ id: 'prod-1', name: 'Plant 1', stock: 5 }], []];
      }
      if (sql.includes('FROM customer_addresses')) return [[{ id: 'addr-1' }], []];
      if (sql.includes('FROM customers')) {
        return [[{ email: 'aarav@example.com', mobile_number: '9876543210' }], []];
      }
      if (sql.includes('INSERT INTO orders')) {
        throw new Error('Simulated DB constraint failure on orders');
      }
      return [[], []];
    },
    {
      onCommit: () => {
        committed = true;
      },
      onRollback: () => {
        rolledBack = true;
      },
    }
  );

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);

  try {
    await assert.rejects(
      () =>
        finalizeVerifiedPhonePeStatus({
          merchantOrderId: 'KANCHAN-ORD-FAIL',
          fromCallback: false,
          statusResponse: {
            orderId: 'OMO-ERR',
            merchantOrderId: 'KANCHAN-ORD-FAIL',
            state: 'COMPLETED',
            amount: 59900,
            expireAt: Date.now() + 60000,
            paymentDetails: [{ transactionId: 'TXN_ERR_1', state: 'COMPLETED' } as any],
          },
        }),
      /Simulated DB constraint failure/
    );

    assert.equal(committed, false);
    assert.equal(rolledBack, true);
    assert.equal(queries.filter((q) => q.sql.includes("SET status = 'paid'")).length, 0);
    assert.equal(queries.filter((q) => q.sql.includes('cart_items')).length, 0);
  } finally {
    connMock.mock.restore();
  }
});

test('concurrent finalization (serialized by FOR UPDATE lock) creates only one order and reduces stock once', async () => {
  const sharedPaymentState: Record<string, any> = {
    id: 'pay-concurrent',
    order_id: null,
    customer_id: 'cust-1',
    delivery_address_id: 'addr-1',
    merchant_transaction_id: 'KANCHAN-CONC',
    subtotal: 800,
    total_savings: 0,
    delivery_fee: 0,
    total_amount: 800,
    amount_paise: 80000,
    status: 'initiated',
    finalized_at: null,
    items_snapshot_json: {
      source: 'cart',
      items: [
        {
          productId: 'prod-1',
          productName: 'Plant 1',
          price: 800,
          discountPerUnit: 0,
          quantity: 1,
          totalPrice: 800,
          totalSavings: 0,
          image: '/1.png',
        },
      ],
    },
    delivery_address_snapshot_json: sampleAddress,
  };

  let lockQueue: Promise<void> = Promise.resolve();
  let ordersInserted = 0;
  let stockDecrements = 0;

  const connMock = mock.method(pool, 'getConnection', async () => {
    let releaseLock: () => void = () => {};
    let pendingStatus: string | null = null;
    let pendingOrderId: string | null = null;
    let pendingTxn: string | null = null;

    return {
      beginTransaction: async () => {
        const prev = lockQueue;
        let resolver!: () => void;
        lockQueue = new Promise<void>((r) => {
          resolver = r;
        });
        releaseLock = resolver;
        await prev;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
          return [[{ ...sharedPaymentState }], []];
        }
        if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
          return [[{ id: 'prod-1', name: 'Plant 1', stock: 5 }], []];
        }
        if (sql.includes('UPDATE products SET stock = stock - ?')) {
          stockDecrements += 1;
          return [[], []];
        }
        if (sql.includes('FROM customer_addresses')) return [[{ id: 'addr-1' }], []];
        if (sql.includes('FROM customers')) {
          return [[{ email: 'aarav@example.com', mobile_number: '9876543210' }], []];
        }
        if (sql.includes('INSERT INTO orders')) {
          ordersInserted += 1;
          pendingOrderId = String(params[0]);
          return [[], []];
        }
        if (sql.includes('UPDATE payments') && sql.includes("SET status = 'paid'")) {
          pendingStatus = 'paid';
          pendingTxn = String(params[2] || '');
          return [[], []];
        }
        if (sql.includes('FROM cart_items') && sql.includes('FOR UPDATE')) {
          return [[{ id: 10, quantity: 1 }], []];
        }
        return [[], []];
      },
      commit: async () => {
        if (pendingStatus === 'paid') {
          sharedPaymentState.status = 'paid';
          sharedPaymentState.order_id = pendingOrderId;
          sharedPaymentState.gateway_transaction_id = pendingTxn;
          sharedPaymentState.finalized_at = new Date();
        }
        releaseLock();
      },
      rollback: async () => {
        releaseLock();
      },
      release: () => {},
    } as any;
  });

  const queryMock = mock.method(pool, 'query', async () => [[], []] as any);

  const statusPayload = {
    orderId: 'OMO-CONC',
    merchantOrderId: 'KANCHAN-CONC',
    state: 'COMPLETED',
    amount: 80000,
    expireAt: Date.now() + 60000,
    paymentDetails: [{ transactionId: 'TXN_CONC_1', state: 'COMPLETED' } as any],
  };

  try {
    const [r1, r2] = await Promise.all([
      finalizeVerifiedPhonePeStatus({
        merchantOrderId: 'KANCHAN-CONC',
        fromCallback: true,
        statusResponse: statusPayload,
      }),
      finalizeVerifiedPhonePeStatus({
        merchantOrderId: 'KANCHAN-CONC',
        fromCallback: false,
        statusResponse: statusPayload,
      }),
    ]);

    assert.equal(r1.status, 'paid');
    assert.equal(r2.status, 'paid');
    assert.equal(r1.orderId, r2.orderId);
    assert.equal(r1.alreadyFinalized, false);
    assert.equal(r2.alreadyFinalized, true);
    assert.equal(ordersInserted, 1);
    assert.equal(stockDecrements, 1);
  } finally {
    connMock.mock.restore();
    queryMock.mock.restore();
  }
});

test('duplicate finalizeVerifiedPhonePeStatus and delayed FAILED/PENDING cannot alter paid payment', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const conn = createFakeConnection(queries, (sql) => {
    if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
      return [
        [
          {
            id: 'pay-1',
            order_id: 'ord-existing',
            customer_id: 'cust-1',
            merchant_transaction_id: 'KANCHAN-ORD-1',
            gateway_transaction_id: 'PP-TXN-999',
            amount_paise: 59900,
            status: 'paid',
            finalized_at: new Date(),
          },
        ],
        [],
      ];
    }
    return [[], []];
  });

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);

  try {
    for (const delayedState of ['COMPLETED', 'FAILED', 'PENDING'] as const) {
      const res = await finalizeVerifiedPhonePeStatus({
        merchantOrderId: 'KANCHAN-ORD-1',
        fromCallback: true,
        statusResponse: {
          orderId: 'OMO-1',
          merchantOrderId: 'KANCHAN-ORD-1',
          state: delayedState,
          amount: 59900,
          expireAt: Date.now() + 60000,
          paymentDetails: [{ transactionId: 'PP-TXN-999', state: delayedState } as any],
        },
      });
      assert.equal(res.status, 'paid');
      assert.equal(res.alreadyFinalized, true);
      assert.equal(res.orderId, 'ord-existing');
    }

    assert.equal(queries.filter((q) => q.sql.includes('INSERT INTO orders')).length, 0);
    assert.equal(queries.filter((q) => q.sql.includes('UPDATE products')).length, 0);
    assert.equal(queries.filter((q) => q.sql.includes('cart_items')).length, 0);
  } finally {
    connMock.mock.restore();
  }
});

test('finalizeVerifiedPhonePeStatus rejects amount mismatch and leaves stock/cart untouched', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const conn = createFakeConnection(queries, (sql) => {
    if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
      return [
        [
          {
            id: 'pay-2',
            order_id: null,
            customer_id: 'cust-1',
            merchant_transaction_id: 'KANCHAN-ORD-2',
            amount_paise: 59900,
            status: 'initiated',
            finalized_at: null,
          },
        ],
        [],
      ];
    }
    return [[], []];
  });

  const connMock = mock.method(pool, 'getConnection', async () => conn as any);

  try {
    const res = await finalizeVerifiedPhonePeStatus({
      merchantOrderId: 'KANCHAN-ORD-2',
      fromCallback: false,
      statusResponse: {
        orderId: 'OMO-2',
        merchantOrderId: 'KANCHAN-ORD-2',
        state: 'COMPLETED',
        amount: 100,
        expireAt: Date.now() + 60000,
        paymentDetails: [],
      },
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.orderId, null);
    assert.equal(queries.filter((q) => q.sql.includes('INSERT INTO orders')).length, 0);
    assert.equal(queries.filter((q) => q.sql.includes('UPDATE products')).length, 0);
  } finally {
    connMock.mock.restore();
  }
});

test('finalizeVerifiedPhonePeStatus keeps failed, cancelled, expired, and pending payments free of stock deduction, orders, or cart clearing', async () => {
  for (const [gatewayState, expectedStatus] of [
    ['FAILED', 'failed'],
    ['PENDING', 'pending'],
    ['CANCELLED', 'failed'],
    ['EXPIRED', 'failed'],
  ] as const) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const conn = createFakeConnection(queries, (sql) => {
      if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
        return [
          [
            {
              id: 'pay-3',
              order_id: null,
              customer_id: 'cust-1',
              merchant_transaction_id: 'KANCHAN-ORD-3',
              amount_paise: 59900,
              status: 'initiated',
              finalized_at: null,
            },
          ],
          [],
        ];
      }
      return [[], []];
    });

    const connMock = mock.method(pool, 'getConnection', async () => conn as any);
    try {
      const res = await finalizeVerifiedPhonePeStatus({
        merchantOrderId: 'KANCHAN-ORD-3',
        fromCallback: false,
        statusResponse: {
          orderId: 'OMO-3',
          merchantOrderId: 'KANCHAN-ORD-3',
          state: gatewayState,
          amount: 59900,
          expireAt: Date.now() + 60000,
          paymentDetails: [],
        },
      });
      assert.equal(res.status, expectedStatus);
      assert.equal(res.orderId, null);
      assert.equal(queries.filter((q) => q.sql.includes('INSERT INTO orders')).length, 0);
      assert.equal(queries.filter((q) => q.sql.includes('UPDATE products')).length, 0);
      assert.equal(queries.filter((q) => q.sql.includes('cart_items')).length, 0);
    } finally {
      connMock.mock.restore();
    }
  }
});

test('handlePhonePeCallback rejects invalid callback authorization signature via official SDK', async () => {
  const saved = {
    PHONEPE_CLIENT_ID: process.env.PHONEPE_CLIENT_ID,
    PHONEPE_CLIENT_SECRET: process.env.PHONEPE_CLIENT_SECRET,
    PHONEPE_CALLBACK_USERNAME: process.env.PHONEPE_CALLBACK_USERNAME,
    PHONEPE_CALLBACK_PASSWORD: process.env.PHONEPE_CALLBACK_PASSWORD,
    PHONEPE_REDIRECT_URL: process.env.PHONEPE_REDIRECT_URL,
    PHONEPE_ENV: process.env.PHONEPE_ENV,
  };
  process.env.PHONEPE_CLIENT_ID = 'test-client';
  process.env.PHONEPE_CLIENT_SECRET = 'test-secret';
  process.env.PHONEPE_CALLBACK_USERNAME = 'cb-user';
  process.env.PHONEPE_CALLBACK_PASSWORD = 'cb-password';
  process.env.PHONEPE_REDIRECT_URL = 'http://localhost:5173/payment';
  process.env.PHONEPE_ENV = 'SANDBOX';

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'payments'")) {
      return [
        [
          'id',
          'order_id',
          'customer_id',
          'delivery_address_id',
          'merchant_transaction_id',
          'phonepe_order_id',
          'gateway_transaction_id',
          'idempotency_key',
          'total_savings',
          'amount_paise',
          'checkout_url',
          'checkout_expires_at',
          'items_snapshot_json',
          'delivery_address_snapshot_json',
          'last_verified_state',
          'failure_reason',
          'last_callback_at',
          'finalized_at',
        ].map((column_name) => ({ column_name })),
        [],
      ];
    }
    if (sql.includes("column_name = 'order_status'")) {
      return [[{ COLUMN_TYPE: "enum('pending','confirmed','payment_failed')" }], []];
    }
    throw new Error(`Unexpected SQL query on invalid callback: ${sql}`);
  });

  const validSha = crypto
    .createHash('sha256')
    .update('cb-user:cb-password')
    .digest('hex');
  const client = StandardCheckoutClient.getInstance(
    'test-client',
    'test-secret',
    1,
    Env.SANDBOX,
    false
  );
  const parsedValid = client.validateCallback(
    'cb-user',
    'cb-password',
    validSha,
    JSON.stringify({
      type: 6,
      payload: { merchantOrderId: 'KANCHAN-1', state: 'COMPLETED' },
    })
  );
  assert.equal(parsedValid.payload.merchantOrderId, 'KANCHAN-1');

  try {
    await assert.rejects(
      () =>
        handlePhonePeCallback(
          'invalid-signature-header',
          JSON.stringify({
            type: 6,
            payload: { merchantOrderId: 'KANCHAN-1', state: 'COMPLETED' },
          })
        ),
      /INVALID_PAYMENT_CALLBACK/
    );
  } finally {
    queryMock.mock.restore();
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});

test('getPaymentStatus forbids reading another customer payment', async () => {
  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'payments'")) {
      return [
        [
          'id',
          'order_id',
          'customer_id',
          'delivery_address_id',
          'merchant_transaction_id',
          'phonepe_order_id',
          'gateway_transaction_id',
          'idempotency_key',
          'total_savings',
          'amount_paise',
          'checkout_url',
          'checkout_expires_at',
          'items_snapshot_json',
          'delivery_address_snapshot_json',
          'last_verified_state',
          'failure_reason',
          'last_callback_at',
          'finalized_at',
        ].map((column_name) => ({ column_name })),
        [],
      ];
    }
    if (sql.includes("column_name = 'order_status'")) {
      return [[{ COLUMN_TYPE: "enum('pending','confirmed','payment_failed')" }], []];
    }
    if (sql.includes('FROM payments WHERE merchant_transaction_id = ?')) {
      return [
        [
          {
            id: 'pay-other',
            customer_id: 'cust-other',
            merchant_transaction_id: 'KANCHAN-OTHER',
            status: 'initiated',
          },
        ],
        [],
      ];
    }
    return [[], []];
  });

  try {
    await assert.rejects(
      () => getPaymentStatus(sampleCustomer, 'KANCHAN-OTHER'),
      /FORBIDDEN_PAYMENT_ACCESS/
    );
  } finally {
    queryMock.mock.restore();
  }
});

test('COD createOrder remains guarded against online payment bypass', () => {
  assert.throws(
    () =>
      orderService.createOrder(sampleCustomer, {
        deliveryAddressId: 'addr-1',
        paymentMethod: 'online',
      }),
    /ONLINE_PAYMENT_REQUIRES_VERIFICATION/
  );
});

test('prepareOnlinePayment rejects cumulative multi-variant quantities exceeding product stock', async () => {
  const saved = {
    PHONEPE_CLIENT_ID: process.env.PHONEPE_CLIENT_ID,
    PHONEPE_CLIENT_SECRET: process.env.PHONEPE_CLIENT_SECRET,
    PHONEPE_REDIRECT_URL: process.env.PHONEPE_REDIRECT_URL,
    PHONEPE_ENV: process.env.PHONEPE_ENV,
  };
  process.env.PHONEPE_CLIENT_ID = 'test-client';
  process.env.PHONEPE_CLIENT_SECRET = 'test-secret';
  process.env.PHONEPE_REDIRECT_URL = 'http://localhost:3000/payment';

  const queryMock = mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes("table_name = 'payments'")) {
      return [
        [
          'id',
          'order_id',
          'customer_id',
          'delivery_address_id',
          'merchant_transaction_id',
          'phonepe_order_id',
          'gateway_transaction_id',
          'idempotency_key',
          'total_savings',
          'amount_paise',
          'checkout_url',
          'checkout_expires_at',
          'items_snapshot_json',
          'delivery_address_snapshot_json',
          'last_verified_state',
          'failure_reason',
          'last_callback_at',
          'finalized_at',
        ].map((column_name) => ({ column_name })),
        [],
      ];
    }
    if (sql.includes("column_name = 'order_status'")) {
      return [[{ COLUMN_TYPE: "enum('pending','confirmed','payment_failed')" }], []];
    }
    if (sql.includes('FROM customer_addresses')) {
      return [
        [
          {
            id: 'addr-1',
            customer_id: sampleCustomer.id,
            name: 'Tester',
            phone: '9999999999',
            pincode: '600001',
            flat_building: '12A',
            street_colony: 'Main St',
            landmark: null,
            tag: 'HOME',
            is_default: 1,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ],
        [],
      ];
    }
    if (sql.includes('FROM cart_items')) {
      return [
        [
          { product_id: 'prod-1', variant: 'Small', pot_type: 'Ceramic', quantity: 3 },
          { product_id: 'prod-1', variant: 'Medium', pot_type: 'Terracotta', quantity: 3 },
        ],
        [],
      ];
    }
    if (sql.includes('FROM products')) {
      return [
        [
          {
            id: 'prod-1',
            name: 'Snake Plant',
            price_numeric: 450,
            original_price: '550',
            stock: 5,
            image: '/img/snake.png',
          },
        ],
        [],
      ];
    }
    return [[], []];
  });

  try {
    await assert.rejects(
      () =>
        prepareOnlinePayment(sampleCustomer, {
          deliveryAddressId: 'addr-1',
          idempotencyKey: 'idem-multi-variant-stock',
        }),
      /INSUFFICIENT_STOCK: Requested quantity \(6\) exceeds available stock \(5\)/
    );
  } finally {
    queryMock.mock.restore();
    Object.entries(saved).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
});
