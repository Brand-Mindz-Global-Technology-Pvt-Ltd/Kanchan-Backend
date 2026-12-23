import crypto from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  PhonePeException,
  ResourceNotFound,
  StandardCheckoutPayRequest,
  type OrderStatusResponse,
} from '@phonepe-pg/pg-sdk-node';
import { pool } from '../config/db.ts';
import {
  buildPhonePeRedirectUrl,
  getPhonePeConfig,
  getStandardCheckoutClient,
  withPhonePeTimeout,
} from '../config/phonepe.config.ts';
import type { SafeCustomer } from '../types/customer.types.ts';
import type { CustomerAddress } from '../types/address.types.ts';
import type {
  CheckoutPricingSummary,
  Order,
  OrderItem,
  OrderProduct,
} from '../types/order.types.ts';
import type {
  CheckoutSnapshotPayload,
  CustomerPaymentStatusResponse,
  OnlinePaymentStatus,
  PhonePeCallbackAck,
  PrepareOnlinePaymentInput,
  PreparedOnlinePaymentResponse,
} from '../types/payment.types.ts';
import * as cartService from './cart.service.ts';
import * as orderService from './order.service.ts';
import { COUPON_FEATURE_ENABLED } from '../config/features.ts';
import { calculateCouponSnapshot, finalizeCouponUsage, releaseCouponReservation, reserveCoupon, updateCouponReservationGatewayExpiry, type CouponSnapshot } from './coupon.checkout.service.ts';
import { persistVerifiedCouponConflict } from './payment.reconciliation.service.ts';

interface PaymentRow extends RowDataPacket {
  id: string;
  order_id: string | null;
  customer_id: string;
  delivery_address_id: string;
  provider: string;
  merchant_transaction_id: string;
  phonepe_order_id: string | null;
  gateway_transaction_id: string | null;
  idempotency_key: string | null;
  subtotal: string | number;
  total_savings: string | number;
  coupon_id?: string | null;
  coupon_code?: string | null;
  coupon_discount_amount?: string | number | null;
  coupon_snapshot_json?: unknown;
  delivery_fee: string | number;
  total_amount: string | number;
  amount_paise: string | number;
  currency: string;
  status: OnlinePaymentStatus;
  checkout_url: string | null;
  checkout_expires_at: Date | string | null;
  items_snapshot_json: unknown;
  delivery_address_snapshot_json: unknown;
  gateway_response_json: unknown;
  last_verified_state: string | null;
  failure_reason: string | null;
  last_callback_at: Date | string | null;
  verified_at: Date | string | null;
  finalized_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const REQUIRED_PAYMENTS_COLUMNS = [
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
];

function parsePriceNumeric(priceStr?: string | number | null): number | undefined {
  if (priceStr === undefined || priceStr === null) return undefined;
  if (typeof priceStr === 'number') return priceStr;
  const numericOnly = String(priceStr).replace(/[^0-9.]/g, '');
  const parsed = parseFloat(numericOnly);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const dbErr = error as { code?: string; errno?: number };
  return dbErr.code === 'ER_DUP_ENTRY' || dbErr.errno === 1062;
}

function normalizeIdempotencyKey(rawKey?: string): string {
  const trimmed = rawKey?.trim() || '';
  if (!trimmed) return '';
  if (trimmed.length <= 128) return trimmed;
  return `ik_${crypto.createHash('sha256').update(trimmed).digest('hex')}`;
}

function parseJsonColumn<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return raw as T;
}

function parseSnapshotPayload(raw: unknown): CheckoutSnapshotPayload {
  const parsed = parseJsonColumn<CheckoutSnapshotPayload | OrderItem[]>(raw);
  if (Array.isArray(parsed)) {
    return { source: 'cart', items: parsed };
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
    return {
      source: parsed.source === 'buy_now' ? 'buy_now' : 'cart',
      items: parsed.items,
    };
  }
  return { source: 'cart', items: [] };
}

function buildSnapshotFingerprint(snapshot: CheckoutSnapshotPayload): string {
  const normalized = snapshot.items.map((item) => ({
    productId: item.productId,
    variant: item.variant || '',
    potType: item.potType || '',
    quantity: item.quantity,
    price: Number(item.price),
  }));
  return JSON.stringify({ source: snapshot.source, items: normalized });
}

const TERMINAL_FAILURE_GATEWAY_STATES = new Set(['FAILED', 'CANCELLED', 'EXPIRED']);

export function resolvePhonePeCallbackIdentifiers(payload: {
  merchantOrderId?: string | null;
  originalMerchantOrderId?: string | null;
  orderId?: string | null;
}): { merchantOrderId?: string; gatewayOrderId?: string } {
  const merchantOrderId = payload.merchantOrderId?.trim() || undefined;
  const originalMerchantOrderId = payload.originalMerchantOrderId?.trim() || undefined;
  const gatewayOrderId = payload.orderId?.trim() || undefined;

  if (
    merchantOrderId &&
    originalMerchantOrderId &&
    merchantOrderId !== originalMerchantOrderId
  ) {
    throw new Error(
      'INVALID_PAYMENT_CALLBACK: Conflicting merchant order identifiers were provided'
    );
  }

  const applicationMerchantOrderId = originalMerchantOrderId || merchantOrderId;
  if (!applicationMerchantOrderId && !gatewayOrderId) {
    throw new Error(
      'INVALID_PAYMENT_CALLBACK: Missing merchant or gateway order identifier'
    );
  }

  return {
    ...(applicationMerchantOrderId ? { merchantOrderId: applicationMerchantOrderId } : {}),
    ...(gatewayOrderId ? { gatewayOrderId } : {}),
  };
}

function toIsoString(val: Date | string | null | undefined): string | undefined {
  if (!val) return undefined;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function safeSerializeGatewayPayload(payload: unknown): string {
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ note: 'Unable to serialize gateway response' });
  }
}

/**
 * Checks information_schema before querying `payments` or using post-migration
 * order statuses so pre-migration databases fail safely with HTTP 501.
 */
export async function hasPaymentsMigrationSchema(): Promise<boolean> {
  const [colRows] = await pool.query<RowDataPacket[]>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'payments'`
  );
  const existingCols = new Set(
    colRows.map((r) => String(r['column_name'] || r['COLUMN_NAME'] || '').toLowerCase())
  );

  for (const requiredCol of REQUIRED_PAYMENTS_COLUMNS) {
    if (!existingCols.has(requiredCol)) {
      return false;
    }
  }

  const [orderColRows] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_TYPE
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'orders'
       AND column_name = 'order_status'
     LIMIT 1`
  );
  const orderStatusEnum = String(
    orderColRows[0]?.['COLUMN_TYPE'] || orderColRows[0]?.['column_type'] || ''
  ).toLowerCase();

  return (
    orderStatusEnum.includes("'confirmed'") &&
    orderStatusEnum.includes("'payment_failed'")
  );
}

/**
 * Extracts ONLY a genuine payment-attempt transactionId from PhonePe's `paymentDetails`.
 * Never falls back to `statusResponse.orderId` (PhonePe's order ID) or merchantOrderId.
 * Returns `undefined` (stored as SQL NULL) when no genuine transactionId exists.
 */
export function extractGatewayTransactionId(
  statusResponse: Pick<OrderStatusResponse, 'state' | 'paymentDetails'>
): string | undefined {
  const details = Array.isArray(statusResponse.paymentDetails)
    ? statusResponse.paymentDetails
    : [];

  const gatewayState = String(statusResponse.state || '').toUpperCase();

  if (gatewayState === 'COMPLETED') {
    const completedAttempt = details.find(
      (d) =>
        String(d?.state || '').toUpperCase() === 'COMPLETED' &&
        typeof d?.transactionId === 'string' &&
        d.transactionId.trim().length > 0
    );
    if (completedAttempt?.transactionId) {
      return completedAttempt.transactionId.trim();
    }
    const nonFailedAttempt = details.find(
      (d) =>
        String(d?.state || '').toUpperCase() !== 'FAILED' &&
        typeof d?.transactionId === 'string' &&
        d.transactionId.trim().length > 0
    );
    return nonFailedAttempt?.transactionId?.trim() || undefined;
  }

  const attemptWithTxn = details.find(
    (d) => typeof d?.transactionId === 'string' && d.transactionId.trim().length > 0
  );
  return attemptWithTxn?.transactionId?.trim() || undefined;
}

export async function prepareOnlinePayment(
  customer: SafeCustomer,
  input: PrepareOnlinePaymentInput
): Promise<PreparedOnlinePaymentResponse> {
  const schemaReady = await hasPaymentsMigrationSchema();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Online payment requires database migration 002 (payments table and extended order statuses) to be applied.'
    );
  }

  // Validate gateway configuration upfront without mutating stock, cart, or DB
  const phonePeConfig = getPhonePeConfig({ requireCallbackAuth: false });

  const addressId = input.deliveryAddressId?.trim();
  if (!addressId) {
    throw new Error(
      "Validation failed: 'deliveryAddressId' is required and must be a valid address ID"
    );
  }

  const normalizedIdempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  if (!normalizedIdempotencyKey) {
    throw new Error(
      "Validation failed: 'Idempotency-Key' header or 'idempotencyKey' field is required."
    );
  }

  // 1. Validate address ownership and capture immutable address snapshot
  const [addressRows] = await pool.query<RowDataPacket[]>(
    `SELECT id, customer_id, name, phone, pincode, flat_building, street_colony, landmark, tag, is_default, created_at, updated_at
     FROM customer_addresses
     WHERE customer_id = ? AND id = ?
     LIMIT 1`,
    [customer.id, addressId]
  );
  const addrRow = addressRows[0];
  if (!addrRow) {
    throw new Error(
      'DELIVERY_ADDRESS_NOT_FOUND: Selected delivery address does not exist or does not belong to this customer'
    );
  }

  const deliveryAddressSnapshot: CustomerAddress = {
    id: String(addrRow['id']),
    customerId: String(addrRow['customer_id']),
    name: String(addrRow['name']),
    phone: String(addrRow['phone']),
    pincode: String(addrRow['pincode']),
    flatBuilding: String(addrRow['flat_building']),
    streetColony: String(addrRow['street_colony']),
    landmark: addrRow['landmark'] ? String(addrRow['landmark']) : undefined,
    tag: String(addrRow['tag']) as CustomerAddress['tag'],
    isDefault: Boolean(addrRow['is_default']),
    createdAt: toIsoString(addrRow['created_at']) || new Date().toISOString(),
    updatedAt: toIsoString(addrRow['updated_at']) || new Date().toISOString(),
  };

  // 2. Resolve items and validate live product stock & selling prices (read-only)
  let source: 'cart' | 'buy_now' = 'cart';
  let requestedItems: Array<{
    productId: string;
    variantId?: string | undefined;
    quantity: number;
    variant?: string | undefined;
    potType?: string | undefined;
  }> = [];

  if (input.buyNowItem?.productId) {
    source = 'buy_now';
    requestedItems = [
      {
        productId: input.buyNowItem.productId.trim(),
        variantId: input.buyNowItem.variantId,
        quantity: input.buyNowItem.quantity ?? 1,
        variant: input.buyNowItem.variant?.trim() || undefined,
        potType: input.buyNowItem.potType?.trim() || undefined,
      },
    ];
  } else if (Array.isArray(input.items) && input.items.length > 0) {
    source = 'buy_now';
    requestedItems = input.items.map((item) => ({
      productId: String(item.productId || '').trim(),
      variantId: item.variantId,
      quantity: item.quantity ?? 1,
      variant: item.variant?.trim() || undefined,
      potType: item.potType?.trim() || undefined,
    }));
  } else {
    source = 'cart';
    const [cartRows] = await pool.query<RowDataPacket[]>(
      `SELECT product_id, variant_id, variant, pot_type, quantity
       FROM cart_items
       WHERE customer_id = ?
       ORDER BY created_at ASC, id ASC`,
      [customer.id]
    );
    if (cartRows.length === 0) {
      throw new Error(
        'EMPTY_CART: Cannot prepare online payment because the shopping cart is empty'
      );
    }
    requestedItems = cartRows.map((r) => ({
      productId: String(r['product_id']),
      variantId: r['variant_id'] ? String(r['variant_id']) : undefined,
      quantity: Number(r['quantity']) || 1,
      variant: r['variant'] ? String(r['variant']) : undefined,
      potType: r['pot_type'] ? String(r['pot_type']) : undefined,
    }));
  }

  let subtotal = 0;
  let totalSavings = 0;
  let itemCount = 0;
  const snapshotItems: OrderItem[] = [];
  const cumulativeQtyByIdentity = new Map<string, number>();

  for (const item of requestedItems) {
    if (!item.productId) {
      throw new Error("Validation failed: Each item must have a valid 'productId'");
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new Error(
        'Validation failed: Item quantity must be a positive integer greater than 0'
      );
    }

    const [prodRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, name, price_numeric, original_price, stock, variant_type, image
       FROM products
       WHERE id = ?
       LIMIT 1`,
      [item.productId]
    );
    const prod = prodRows[0];
    if (!prod) {
      throw new Error(`PRODUCT_NOT_FOUND: Product '${item.productId}' no longer exists`);
    }

    let selectedVariant: RowDataPacket | undefined;
    if (String(prod['variant_type'] || 'None') !== 'None') {
      if (!item.variantId) throw new Error('VARIANT_REQUIRED: Please select a product variant');
      const [variantRows] = await pool.query<RowDataPacket[]>('SELECT id, label, price, original_price, stock FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1 LIMIT 1', [item.variantId, prod['id']]);
      selectedVariant = variantRows[0];
      if (!selectedVariant) throw new Error('VARIANT_NOT_FOUND: Selected product variant is unavailable');
    }
    const stock = selectedVariant ? Number(selectedVariant['stock']) : Number(prod['stock']) || 0;
    if (stock <= 0) {
      throw new Error(
        `OUT_OF_STOCK: Product '${prod['name']}' is currently out of stock (available stock: 0)`
      );
    }
    const prodId = String(prod['id']);
    const stockIdentity = selectedVariant ? "variant:" + String(selectedVariant['id']) : "product:" + prodId;
    const nextCumulativeQty = (cumulativeQtyByIdentity.get(stockIdentity) || 0) + item.quantity;
    if (nextCumulativeQty > stock) {
      throw new Error(
        `INSUFFICIENT_STOCK: Requested quantity (${nextCumulativeQty}) exceeds available stock (${stock}) for '${prod['name']}'`
      );
    }
    cumulativeQtyByIdentity.set(stockIdentity, nextCumulativeQty);

    const effectivePrice = selectedVariant ? Number(selectedVariant['price']) : Number(prod['price_numeric']) || 0;
    const origNumeric = parsePriceNumeric(selectedVariant ? selectedVariant['original_price'] : prod['original_price']);
    const hasOffer = origNumeric !== undefined && origNumeric > effectivePrice;
    const normalPrice = hasOffer ? origNumeric! : effectivePrice;
    const discountPerUnit = hasOffer ? normalPrice - effectivePrice : 0;
    const itemTotal = effectivePrice * item.quantity;
    const itemSavings = discountPerUnit * item.quantity;

    subtotal += itemTotal;
    totalSavings += itemSavings;
    itemCount += item.quantity;

    snapshotItems.push({
      productId: String(prod['id']),
      variantId: selectedVariant ? String(selectedVariant['id']) : undefined,
      productName: String(prod['name']),
      variant: selectedVariant ? String(selectedVariant['label']) : item.variant,
      potType: item.potType,
      price: effectivePrice,
      originalPrice: hasOffer ? normalPrice : undefined,
      discountPerUnit,
      quantity: item.quantity,
      totalPrice: itemTotal,
      totalSavings: itemSavings,
      image: String(prod['image'] || ''),
    });
  }

  const pricingCalc = orderService.calculateOrderPricing(subtotal);
  let couponSnapshot: CouponSnapshot | undefined;
  if (COUPON_FEATURE_ENABLED && input.couponCode?.trim()) {
    couponSnapshot = await calculateCouponSnapshot(input.couponCode, pricingCalc.subtotal);
    pricingCalc.discount = couponSnapshot.discountAmount;
    pricingCalc.totalPayable = Number(Math.max(0, pricingCalc.subtotal - couponSnapshot.discountAmount + pricingCalc.deliveryFee).toFixed(2));
  }
  const amountPaise = Math.round(pricingCalc.totalPayable * 100);
  if (!Number.isInteger(amountPaise) || amountPaise < 100) {
    throw new Error(
      'MINIMUM_PAYMENT_AMOUNT: Online payment requires a payable total of at least \u20B91.00'
    );
  }

  const pricingSummary: CheckoutPricingSummary = {
    customerId: customer.id,
    items: snapshotItems,
    itemCount,
    subtotal: pricingCalc.subtotal,
    totalSavings,
    discount: pricingCalc.discount,
    deliveryFee: pricingCalc.deliveryFee,
    isFreeShipping: pricingCalc.isFreeShipping,
    freeShippingThreshold: pricingCalc.freeShippingThreshold,
    totalPayable: pricingCalc.totalPayable,
    ...(couponSnapshot ? { couponCode: couponSnapshot.code, couponDiscountAmount: couponSnapshot.discountAmount } : {}),
    currency: 'INR',
  };

  const snapshotPayload: CheckoutSnapshotPayload = {
    source,
    items: snapshotItems,
  };
  const newFingerprint = buildSnapshotFingerprint(snapshotPayload);

  // 3. Reserve idempotent payment record in MySQL WITHOUT holding lock across HTTP call
  let paymentId = `pay-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let merchantOrderId = `KANCHAN-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [existingRows] = await connection.query<PaymentRow[]>(
      `SELECT *
       FROM payments
       WHERE customer_id = ? AND idempotency_key = ?
       LIMIT 1
       FOR UPDATE`,
      [customer.id, normalizedIdempotencyKey]
    );

    const existing = existingRows[0];
    if (existing) {
      const existingFingerprint = buildSnapshotFingerprint(
        parseSnapshotPayload(existing.items_snapshot_json)
      );
      if (
        existing.delivery_address_id !== addressId ||
        Number(existing.amount_paise) !== amountPaise ||
        existingFingerprint !== newFingerprint
      ) {
        throw new Error(
          'IDEMPOTENCY_KEY_CONFLICT: This idempotency key was already used for a different cart or address.'
        );
      }

      if (existing.status === 'paid' || existing.order_id) {
        throw new Error(
          'DUPLICATE_PAYMENT_REQUEST: Payment for this idempotency key has already been completed.'
        );
      }

      if (existing.status === 'failed') {
        throw new Error(
          'DUPLICATE_PAYMENT_REQUEST: The previous payment attempt for this idempotency key failed. Please retry checkout.'
        );
      }

      if (!existing.checkout_url) {
        throw new Error(
          'DUPLICATE_PAYMENT_REQUEST: Online payment initiation for this idempotency key is already in progress.'
        );
      }

      if (
        existing.checkout_expires_at &&
        new Date(existing.checkout_expires_at).getTime() <= Date.now() + 5000
      ) {
        throw new Error(
          'DUPLICATE_PAYMENT_REQUEST: The previous PhonePe checkout session has expired. Please start a fresh payment attempt.'
        );
      }

      await connection.commit();
      return {
        merchantOrderId: existing.merchant_transaction_id,
        checkoutUrl: existing.checkout_url,
        expiresAt: toIsoString(existing.checkout_expires_at) || null,
        provider: 'phonepe',
        status: existing.status === 'pending' ? 'pending' : 'initiated',
        pricing: pricingSummary,
        reused: true,
      };
    }

    try {
      if (couponSnapshot) {
        await connection.query(
          `INSERT INTO payments (id, order_id, customer_id, delivery_address_id, provider, merchant_transaction_id, idempotency_key, subtotal, total_savings, coupon_id, coupon_code, coupon_discount_amount, coupon_snapshot_json, delivery_fee, total_amount, amount_paise, currency, status, checkout_url, items_snapshot_json, delivery_address_snapshot_json)
           VALUES (?, NULL, ?, ?, 'phonepe', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'initiated', NULL, ?, ?)`,
          [paymentId, customer.id, addressId, merchantOrderId, normalizedIdempotencyKey, pricingCalc.subtotal, totalSavings, couponSnapshot.id, couponSnapshot.code, couponSnapshot.discountAmount, JSON.stringify(couponSnapshot), pricingCalc.deliveryFee, pricingCalc.totalPayable, amountPaise, JSON.stringify(snapshotPayload), JSON.stringify(deliveryAddressSnapshot)]
        );
        await reserveCoupon(connection, couponSnapshot, paymentId, customer.id, null);
      } else {
        await connection.query(
          `INSERT INTO payments (id, order_id, customer_id, delivery_address_id, provider, merchant_transaction_id, idempotency_key, subtotal, total_savings, delivery_fee, total_amount, amount_paise, currency, status, checkout_url, items_snapshot_json, delivery_address_snapshot_json)
           VALUES (?, NULL, ?, ?, 'phonepe', ?, ?, ?, ?, ?, ?, ?, 'INR', 'initiated', NULL, ?, ?)`,
          [paymentId, customer.id, addressId, merchantOrderId, normalizedIdempotencyKey, pricingCalc.subtotal, totalSavings, pricingCalc.deliveryFee, pricingCalc.totalPayable, amountPaise, JSON.stringify(snapshotPayload), JSON.stringify(deliveryAddressSnapshot)]
        );
      }
      await connection.commit();
    } catch (insertError) {
      await connection.rollback();

      if (!isDuplicateKeyError(insertError)) {
        throw insertError;
      }

      // Concurrent duplicate race hit uq_payments_customer_idempotency
      const [racedRows] = await pool.query<PaymentRow[]>(
        `SELECT *
         FROM payments
         WHERE customer_id = ? AND idempotency_key = ?
         LIMIT 1`,
        [customer.id, normalizedIdempotencyKey]
      );
      const raced = racedRows[0];
      if (raced) {
        const racedFingerprint = buildSnapshotFingerprint(
          parseSnapshotPayload(raced.items_snapshot_json)
        );
        if (
          raced.delivery_address_id !== addressId ||
          Number(raced.amount_paise) !== amountPaise ||
          racedFingerprint !== newFingerprint
        ) {
          throw new Error(
            'IDEMPOTENCY_KEY_CONFLICT: This idempotency key was already used for a different cart or address.'
          );
        }
        if (
          raced.checkout_url &&
          (raced.status === 'initiated' || raced.status === 'pending') &&
          (!raced.checkout_expires_at ||
            new Date(raced.checkout_expires_at).getTime() > Date.now() + 5000)
        ) {
          return {
            merchantOrderId: raced.merchant_transaction_id,
            checkoutUrl: raced.checkout_url,
            expiresAt: toIsoString(raced.checkout_expires_at) || null,
            provider: 'phonepe',
            status: raced.status === 'pending' ? 'pending' : 'initiated',
            pricing: pricingSummary,
            reused: true,
          };
        }
      }

      throw new Error(
        'DUPLICATE_PAYMENT_REQUEST: Concurrent online payment initiation detected for this idempotency key.'
      );
    }
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // Already rolled back or committed
    }
    throw error;
  } finally {
    connection.release();
  }

  // 4. Create hosted Standard Checkout session via PhonePe SDK
  try {
    const redirectUrl = buildPhonePeRedirectUrl(
      phonePeConfig.redirectUrl,
      merchantOrderId
    );
    const client = getStandardCheckoutClient(phonePeConfig);

    const payRequest = StandardCheckoutPayRequest.builder()
      .merchantOrderId(merchantOrderId)
      .amount(amountPaise)
      .redirectUrl(redirectUrl)
      .message(`Kanchan Garden Order ${merchantOrderId}`)
      .build();

    const payResponse = await withPhonePeTimeout(
      client.pay(payRequest),
      'StandardCheckoutClient.pay'
    );

    if (!payResponse?.redirectUrl) {
      throw new Error('PhonePe gateway response did not include a redirectUrl.');
    }

    const expiresAtDate =
      typeof payResponse.expireAt === 'number' && payResponse.expireAt > 0
        ? new Date(payResponse.expireAt)
        : null;

    await pool.query(
      `UPDATE payments
       SET phonepe_order_id = ?,
           checkout_url = ?,
           checkout_expires_at = ?,
           last_verified_state = ?,
           gateway_response_json = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        payResponse.orderId || null,
        payResponse.redirectUrl,
        expiresAtDate,
        payResponse.state || null,
        safeSerializeGatewayPayload({
          orderId: payResponse.orderId,
          state: payResponse.state,
          expireAt: payResponse.expireAt,
        }),
        paymentId,
      ]
    );
     if (COUPON_FEATURE_ENABLED) {
       const connection = await pool.getConnection();
       try {
         await connection.beginTransaction();
         await updateCouponReservationGatewayExpiry(connection, paymentId, expiresAtDate);
         await connection.commit();
       } catch (error) {
         await connection.rollback();
         throw error;
       } finally {
         connection.release();
       }
     }

    return {
      merchantOrderId,
      checkoutUrl: payResponse.redirectUrl,
      expiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
      provider: 'phonepe',
      status: 'initiated',
      pricing: pricingSummary,
      reused: false,
    };
  } catch (sdkError) {
    // Coupon-backed attempts remain pending on uncertain gateway creation outcomes.
    // A timeout or malformed response does not prove that PhonePe cannot later succeed.
    if (COUPON_FEATURE_ENABLED && couponSnapshot) {
      await pool.query(
        `UPDATE payments
         SET status = 'pending', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'initiated' AND order_id IS NULL`,
        ['PhonePe checkout initiation outcome is uncertain; awaiting verified gateway status', paymentId]
      ).catch(() => {});
    } else {
      await pool.query(
        `UPDATE payments
         SET status = 'failed', failure_reason = ?, finalized_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'initiated' AND order_id IS NULL`,
        ['PhonePe checkout initiation failed', paymentId]
      ).catch(() => {});
    }

    console.error('PhonePe Standard Checkout initiation failed:', {
      merchantOrderId,
      error: sdkError instanceof Error ? sdkError.message : 'Unknown SDK error',
    });

    if (
      sdkError instanceof Error &&
      (sdkError.message.startsWith('PHONEPE_GATEWAY_TIMEOUT') ||
        sdkError.message.startsWith('PHONEPE_CONFIG_'))
    ) {
      throw sdkError;
    }

    throw new Error(
      'PHONEPE_GATEWAY_ERROR: Unable to initiate PhonePe checkout session right now. Please try again.'
    );
  }
}

async function applySelectiveCartCleanup(
  connection: PoolConnection,
  customerId: string,
  items: OrderItem[]
): Promise<void> {
  for (const item of items) {
    const normVariant = item.variant ? item.variant.trim() : '';
    const normPotType = item.potType ? item.potType.trim() : '';

    const [cartRows] = await connection.query<RowDataPacket[]>(
      `SELECT id, quantity
       FROM cart_items
       WHERE customer_id = ? AND product_id = ? AND variant = ? AND pot_type = ?
       LIMIT 1
       FOR UPDATE`,
      [customerId, item.productId, normVariant, normPotType]
    );

    const row = cartRows[0];
    if (!row) {
      // Exact snapshot (product_id, variant, pot_type) row no longer in cart; do not remove other variants
      continue;
    }

    const existingQty = Number(row['quantity']) || 0;
    if (existingQty <= item.quantity) {
      await connection.query('DELETE FROM cart_items WHERE id = ?', [row['id']]);
    } else {
      await connection.query(
        'UPDATE cart_items SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [item.quantity, row['id']]
      );
    }
  }
}

/**
 * Atomically finalizes a PhonePe payment using row-level locking (`FOR UPDATE`)
 * after server-side verification (`getOrderStatus`).
 * Guarantees stock deduction, order creation, and selective cart cleanup run at most once.
 */
export async function finalizeVerifiedPhonePeStatus(params: {
  merchantOrderId: string;
  statusResponse: OrderStatusResponse;
  fromCallback: boolean;
}): Promise<{
  status: OnlinePaymentStatus;
  orderId: string | null;
  alreadyFinalized: boolean;
  gatewayTransactionId?: string | undefined;
  failureReason?: string | undefined;
}> {
  const { merchantOrderId, statusResponse, fromCallback } = params;
  const gatewayState = String(statusResponse.state || '').toUpperCase();
  const gatewayTxnId = extractGatewayTransactionId(statusResponse);
  const failureReason = statusResponse.detailedErrorCode ||
    statusResponse.errorCode ||
    (TERMINAL_FAILURE_GATEWAY_STATES.has(gatewayState)
      ? 'Payment was declined, cancelled, or expired at PhonePe'
      : undefined);

  const connection = await pool.getConnection();
  let committedOrder: Order | null = null;
  let customerIdForCartSync: string | null = null;
  let postRollbackFailureNote: string | null = null;
  let paymentRowIdForPostRollback: string | null = null;

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query<PaymentRow[]>(
      `SELECT *
       FROM payments
       WHERE merchant_transaction_id = ?
       LIMIT 1
       FOR UPDATE`,
      [merchantOrderId]
    );

    const payment = rows[0];
    if (!payment) {
      throw new Error(`PAYMENT_NOT_FOUND: Payment record '${merchantOrderId}' not found`);
    }

    paymentRowIdForPostRollback = payment.id;

    // 1. Idempotent duplicate & terminal state protection:
    // Already paid payments must NEVER be finalized twice or downgraded by delayed FAILED/PENDING callbacks.
    if (payment.status === 'paid') {
      if (fromCallback) {
        await connection.query(
          'UPDATE payments SET last_callback_at = CURRENT_TIMESTAMP WHERE id = ?',
          [payment.id]
        );
      }
      await connection.commit();
      return {
        status: 'paid',
        orderId: payment.order_id,
        alreadyFinalized: true,
        gatewayTransactionId: payment.gateway_transaction_id || undefined,
      };
    }

    // Already finalized as failed (terminal): delayed PENDING/FAILED/COMPLETED must not mutate
    if (payment.status === 'failed' && payment.finalized_at) {
      if (fromCallback) {
        await connection.query(
          'UPDATE payments SET last_callback_at = CURRENT_TIMESTAMP WHERE id = ?',
          [payment.id]
        );
      }
      await connection.commit();
      return {
        status: 'failed',
        orderId: null,
        alreadyFinalized: true,
        gatewayTransactionId: payment.gateway_transaction_id || undefined,
        failureReason: payment.failure_reason || failureReason,
      };
    }

    // Never regress an already-failed terminal payment unless a genuine COMPLETED state arrives?
    // Even if finalized as failed, only COMPLETED wasn't finalized as paid; check amount strictly first.
    if (
      statusResponse.merchantOrderId &&
      statusResponse.merchantOrderId !== payment.merchant_transaction_id
    ) {
      throw new Error(
        'PAYMENT_VERIFICATION_MISMATCH: Gateway merchantOrderId does not match payment record.'
      );
    }

    const expectedPaise = Number(payment.amount_paise);
    const verifiedPaise = Number(statusResponse.amount);
    if (
      !Number.isFinite(verifiedPaise) ||
      verifiedPaise !== expectedPaise
    ) {
      const mismatchReason = `Verified gateway amount (${verifiedPaise}) does not match expected amount (${expectedPaise})`;
      await connection.query(
        `UPDATE payments
         SET status = 'failed',
             last_verified_state = ?,
             failure_reason = ?,
             gateway_response_json = ?,
             verified_at = CURRENT_TIMESTAMP,
             finalized_at = CURRENT_TIMESTAMP,
             ${fromCallback ? 'last_callback_at = CURRENT_TIMESTAMP,' : ''}
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND order_id IS NULL`,
        [
          gatewayState || 'AMOUNT_MISMATCH',
          mismatchReason.slice(0, 255),
          safeSerializeGatewayPayload(statusResponse),
          payment.id,
        ]
      );
      await releaseCouponReservation(connection, payment.id);
      await connection.commit();
      return {
        status: 'failed',
        orderId: null,
        alreadyFinalized: false,
        failureReason: mismatchReason,
      };
    }

    if (gatewayState === 'COMPLETED') {
      const snapshot = parseSnapshotPayload(payment.items_snapshot_json);
      const deliveryAddress = parseJsonColumn<CustomerAddress>(
        payment.delivery_address_snapshot_json
      );
      const paymentCouponSnapshot = COUPON_FEATURE_ENABLED && payment.coupon_snapshot_json ? parseJsonColumn<CouponSnapshot>(payment.coupon_snapshot_json) : null;

      if (!snapshot.items.length || !deliveryAddress) {
        throw new Error(
          'CORRUPT_PAYMENT_SNAPSHOT: Payment checkout snapshot is incomplete.'
        );
      }

      // Lock product rows FOR UPDATE and decrement stock once
      const orderProducts: OrderProduct[] = [];
      for (const item of snapshot.items) {
        const [prodRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, name, stock FROM products WHERE id = ? FOR UPDATE',
          [item.productId]
        );
        const prod = prodRows[0];
        if (!prod) {
          postRollbackFailureNote = `Product '${item.productName}' no longer exists`;
          throw new Error(`PRODUCT_NOT_FOUND: ${postRollbackFailureNote}`);
        }
        let selectedVariant: RowDataPacket | undefined;
        if (item.variantId) {
          const [variantRows] = await connection.query<RowDataPacket[]>('SELECT id, stock FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1 FOR UPDATE', [item.variantId, prod['id']]);
          selectedVariant = variantRows[0];
          if (!selectedVariant) throw new Error('VARIANT_NOT_FOUND: Selected product variant is unavailable');
        }
        const currentStock = selectedVariant ? Number(selectedVariant['stock']) : Number(prod['stock']) || 0;
        if (currentStock < item.quantity) {
          postRollbackFailureNote = `INSUFFICIENT_STOCK_AFTER_PAYMENT: Needed ${item.quantity}, available ${currentStock} for '${prod['name']}'`;
          throw new Error(postRollbackFailureNote);
        }

        await connection.query(
          selectedVariant ? 'UPDATE product_variants SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?' : 'UPDATE products SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [item.quantity, selectedVariant ? selectedVariant['id'] : prod['id']]
        );

        orderProducts.push({
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          price: item.price,
        });
      }

      const now = new Date();
      const orderId = `ord-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const orderNumber = `ORD-${now.getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const orderDateStr = now.toISOString().split('T')[0]!;
      const itemCount = snapshot.items.reduce((sum, i) => sum + i.quantity, 0);
      const subtotal = Number(payment.subtotal);
      const totalSavings = Number(payment.total_savings) || 0;
      const deliveryFee = Number(payment.delivery_fee);
      const totalAmount = Number(payment.total_amount);

      const formattedAddress = [
        deliveryAddress.name,
        deliveryAddress.flatBuilding,
        deliveryAddress.streetColony,
        deliveryAddress.landmark ? `Landmark: ${deliveryAddress.landmark}` : undefined,
        `Pincode: ${deliveryAddress.pincode}`,
        `Phone: ${deliveryAddress.phone}`,
      ]
        .filter(Boolean)
        .join(', ');

      // Check if delivery_address_id still exists (FK constraint on orders.delivery_address_id)
      const [addrCheckRows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM customer_addresses WHERE id = ? LIMIT 1',
        [payment.delivery_address_id]
      );
      const validAddressId = addrCheckRows[0] ? payment.delivery_address_id : null;

      // Read customer contact fields BEFORE inserting orders so orders has complete customer info in one INSERT
      const [custRows] = await connection.query<RowDataPacket[]>(
        'SELECT email, mobile_number FROM customers WHERE id = ? LIMIT 1',
        [payment.customer_id]
      );
      const customerEmail = String(custRows[0]?.['email'] || '');
      const customerPhone = deliveryAddress.phone || String(custRows[0]?.['mobile_number'] || '');

      if (paymentCouponSnapshot) {
        await connection.query(
          `INSERT INTO orders (id, order_number, customer_id, customer_name, customer_email, customer_phone, customer_address, delivery_address_id, delivery_address_json, item_count, subtotal, total_savings, coupon_code, coupon_discount_amount, delivery_fee, free_shipping_threshold, total_amount, payment_method, payment_status, transaction_id, merchant_transaction_id, order_status, order_date, stock_restored, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', 'paid', ?, ?, 'confirmed', ?, 0, ?, ?)`,
          [orderId, orderNumber, payment.customer_id, deliveryAddress.name, customerEmail, customerPhone, formattedAddress, validAddressId, JSON.stringify(deliveryAddress), itemCount, subtotal, totalSavings, paymentCouponSnapshot.code, paymentCouponSnapshot.discountAmount, deliveryFee, orderService.FREE_SHIPPING_THRESHOLD, totalAmount, gatewayTxnId || null, payment.merchant_transaction_id, orderDateStr, now, now]
        );
      } else {
        await connection.query(
          `INSERT INTO orders (id, order_number, customer_id, customer_name, customer_email, customer_phone, customer_address, delivery_address_id, delivery_address_json, item_count, subtotal, total_savings, delivery_fee, free_shipping_threshold, total_amount, payment_method, payment_status, transaction_id, merchant_transaction_id, order_status, order_date, stock_restored, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', 'paid', ?, ?, 'confirmed', ?, 0, ?, ?)`,
          [orderId, orderNumber, payment.customer_id, deliveryAddress.name, customerEmail, customerPhone, formattedAddress, validAddressId, JSON.stringify(deliveryAddress), itemCount, subtotal, totalSavings, deliveryFee, orderService.FREE_SHIPPING_THRESHOLD, totalAmount, gatewayTxnId || null, payment.merchant_transaction_id, orderDateStr, now, now]
        );
      }

      for (const item of snapshot.items) {
        await connection.query(
          `INSERT INTO order_items (
            order_id, product_id, variant_id, product_name, variant, pot_type, price,
            original_price, discount_per_unit, quantity, total_price, total_savings,
            image, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            item.productId,
            item.variantId || null,
            item.productName,
            item.variant || null,
            item.potType || null,
            item.price,
            item.originalPrice || null,
            item.discountPerUnit,
            item.quantity,
            item.totalPrice,
            item.totalSavings,
            item.image,
            now,
          ]
        );
      }

      if (paymentCouponSnapshot) {
        await finalizeCouponUsage(connection, paymentCouponSnapshot, payment.id, orderId, payment.customer_id);
      }

      // Clear ONLY the purchased snapshot items/quantities when prepared from cart
      if (snapshot.source === 'cart') {
        await applySelectiveCartCleanup(connection, payment.customer_id, snapshot.items);
        customerIdForCartSync = payment.customer_id;
      }

      await connection.query(
        `UPDATE payments
         SET status = 'paid',
             order_id = ?,
             phonepe_order_id = COALESCE(?, phonepe_order_id),
             gateway_transaction_id = COALESCE(?, gateway_transaction_id),
             last_verified_state = 'COMPLETED',
             failure_reason = NULL,
             gateway_response_json = ?,
             verified_at = ?,
             finalized_at = ?,
             ${fromCallback ? 'last_callback_at = ?,' : ''}
             updated_at = ?
         WHERE id = ?`,
        fromCallback
          ? [
              orderId,
              statusResponse.orderId || null,
              gatewayTxnId || null,
              safeSerializeGatewayPayload(statusResponse),
              now,
              now,
              now,
              now,
              payment.id,
            ]
          : [
              orderId,
              statusResponse.orderId || null,
              gatewayTxnId || null,
              safeSerializeGatewayPayload(statusResponse),
              now,
              now,
              now,
              payment.id,
            ]
      );

      await connection.commit();

      committedOrder = {
        id: orderId,
        orderNumber,
        customerId: payment.customer_id,
        customerName: deliveryAddress.name,
        customerEmail,
        customerPhone,
        customerAddress: formattedAddress,
        deliveryAddress,
        items: snapshot.items,
        products: orderProducts,
        itemCount,
        subtotal,
        totalSavings,
        ...(paymentCouponSnapshot ? { couponCode: paymentCouponSnapshot.code, couponDiscountAmount: paymentCouponSnapshot.discountAmount } : {}),
        deliveryFee,
        freeShippingThreshold: orderService.FREE_SHIPPING_THRESHOLD,
        totalAmount,
        paymentMethod: 'online',
        paymentStatus: 'paid',
        transactionId: gatewayTxnId,
        merchantTransactionId: payment.merchant_transaction_id,
        orderStatus: 'confirmed',
        orderDate: orderDateStr,
        stockRestored: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      orderService.registerOrderInCache(committedOrder);
      if (customerIdForCartSync) {
        await cartService.getCart(customerIdForCartSync).catch(() => {});
      }

      return {
        status: 'paid',
        orderId,
        alreadyFinalized: false,
        gatewayTransactionId: gatewayTxnId,
      };
    }

    if (TERMINAL_FAILURE_GATEWAY_STATES.has(gatewayState)) {
      await connection.query(
        `UPDATE payments
         SET status = 'failed',
             phonepe_order_id = COALESCE(?, phonepe_order_id),
             gateway_transaction_id = COALESCE(?, gateway_transaction_id),
             last_verified_state = ?,
             failure_reason = ?,
             gateway_response_json = ?,
             verified_at = CURRENT_TIMESTAMP,
             finalized_at = CURRENT_TIMESTAMP,
             ${fromCallback ? 'last_callback_at = CURRENT_TIMESTAMP,' : ''}
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND order_id IS NULL AND status != 'paid'`,
        [
          statusResponse.orderId || null,
          gatewayTxnId || null,
          gatewayState,
          (failureReason || 'Payment failed at gateway').slice(0, 255),
          safeSerializeGatewayPayload(statusResponse),
          payment.id,
        ]
      );
      await releaseCouponReservation(connection, payment.id);
      await connection.commit();
      return {
        status: 'failed',
        orderId: null,
        alreadyFinalized: false,
        gatewayTransactionId: gatewayTxnId,
        failureReason,
      };
    }

    // Non-terminal (PENDING / INITIATED) — never overwrite paid or failed, never deduct stock, never clear cart, never create order
    await connection.query(
      `UPDATE payments
       SET status = 'pending',
           phonepe_order_id = COALESCE(?, phonepe_order_id),
           gateway_transaction_id = COALESCE(?, gateway_transaction_id),
           last_verified_state = ?,
           gateway_response_json = ?,
           ${fromCallback ? 'last_callback_at = CURRENT_TIMESTAMP,' : ''}
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND order_id IS NULL AND status IN ('initiated', 'pending')`,
      [
        statusResponse.orderId || null,
        gatewayTxnId || null,
        gatewayState || 'PENDING',
        safeSerializeGatewayPayload(statusResponse),
        payment.id,
      ]
    );
    await connection.commit();

    return {
      status: 'pending',
      orderId: null,
      alreadyFinalized: false,
      gatewayTransactionId: gatewayTxnId,
    };
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // Ignore rollback errors
    }

    const errorMessage = error instanceof Error ? error.message : 'Unknown payment finalization error';
    if (errorMessage.startsWith('COUPON_USAGE_RECONCILIATION_REQUIRED') && paymentRowIdForPostRollback) {
      try {
        await persistVerifiedCouponConflict({
          paymentId: paymentRowIdForPostRollback,
          gatewayTransactionId: gatewayTxnId,
          statusResponse,
          reason: errorMessage,
        });
        return {
          status: 'pending',
          orderId: null,
          alreadyFinalized: false,
          gatewayTransactionId: gatewayTxnId,
          failureReason: 'PhonePe confirmed payment success; order reconciliation requires authorized admin review.',
        };
      } catch (reconciliationError) {
        throw new Error('PAYMENT_RECONCILIATION_PERSISTENCE_FAILED: ' + (reconciliationError instanceof Error ? reconciliationError.message : 'Unable to persist reconciliation record'));
      }
    }
    if (postRollbackFailureNote && paymentRowIdForPostRollback) {
      await pool
        .query(
          `UPDATE payments
           SET last_verified_state = 'COMPLETED',
               gateway_transaction_id = COALESCE(?, gateway_transaction_id),
               failure_reason = ?,
               gateway_response_json = ?,
               verified_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND order_id IS NULL`,
          [
            gatewayTxnId || null,
            postRollbackFailureNote.slice(0, 255),
            safeSerializeGatewayPayload(statusResponse),
            paymentRowIdForPostRollback,
          ]
        )
        .catch(() => {});
    }

    throw error;
  } finally {
    connection.release();
  }
}

export async function handlePhonePeCallback(
  authorizationHeader: string | undefined,
  rawBody: string
): Promise<PhonePeCallbackAck> {
  const schemaReady = await hasPaymentsMigrationSchema();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: PhonePe callback processing requires database migration 002.'
    );
  }

  const phonePeConfig = getPhonePeConfig({ requireCallbackAuth: true });

  const authToken = (authorizationHeader || '').trim();
  if (!authToken || !rawBody.trim()) {
    throw new Error('INVALID_PAYMENT_CALLBACK: Missing callback authorization or payload');
  }

  const client = getStandardCheckoutClient(phonePeConfig);

  let callbackResponse;
  try {
    callbackResponse = client.validateCallback(
      phonePeConfig.callbackUsername,
      phonePeConfig.callbackPassword,
      authToken,
      rawBody
    );
  } catch (err) {
    if (err instanceof PhonePeException || err instanceof SyntaxError) {
      throw new Error('INVALID_PAYMENT_CALLBACK: Callback signature or payload verification failed');
    }
    throw new Error('INVALID_PAYMENT_CALLBACK: Unable to verify callback payload');
  }

  const payload = callbackResponse?.payload;
  if (!payload) {
    throw new Error('INVALID_PAYMENT_CALLBACK: Missing verified callback payload');
  }

  const identifiers = resolvePhonePeCallbackIdentifiers(payload);
  let payment: PaymentRow | undefined;

  if (identifiers.merchantOrderId) {
    const [merchantRows] = await pool.query<PaymentRow[]>(
      'SELECT * FROM payments WHERE merchant_transaction_id = ? LIMIT 1',
      [identifiers.merchantOrderId]
    );
    payment = merchantRows[0];

    if (!payment) {
      throw new Error('PAYMENT_NOT_FOUND: No matching payment record found for verified callback');
    }

    if (
      identifiers.gatewayOrderId &&
      payment.phonepe_order_id &&
      identifiers.gatewayOrderId !== payment.phonepe_order_id
    ) {
      throw new Error(
        'INVALID_PAYMENT_CALLBACK: Gateway order identifier conflicts with the payment record'
      );
    }
  } else if (identifiers.gatewayOrderId) {
    const [gatewayRows] = await pool.query<PaymentRow[]>(
      'SELECT * FROM payments WHERE phonepe_order_id = ? LIMIT 1',
      [identifiers.gatewayOrderId]
    );
    payment = gatewayRows[0];

    if (!payment) {
      throw new Error('PAYMENT_NOT_FOUND: No matching payment record found for verified callback');
    }
  }

  if (!payment) {
    throw new Error('PAYMENT_NOT_FOUND: No matching payment record found for verified callback');
  }

  if (
    typeof payload.amount === 'number' &&
    payload.amount !== Number(payment.amount_paise)
  ) {
    throw new Error('PAYMENT_AMOUNT_MISMATCH: Callback amount does not match payment record');
  }

  // Always verify payment state server-to-server via PhonePe getOrderStatus API
  const statusResponse = await withPhonePeTimeout(
    client.getOrderStatus(payment.merchant_transaction_id, true),
    'StandardCheckoutClient.getOrderStatus'
  );

  const result = await finalizeVerifiedPhonePeStatus({
    merchantOrderId: payment.merchant_transaction_id,
    statusResponse,
    fromCallback: true,
  });

  return {
    received: true,
    merchantOrderId: payment.merchant_transaction_id,
    status: result.status,
  };
}

export async function getPaymentStatus(
  customer: SafeCustomer,
  merchantOrderId: string
): Promise<CustomerPaymentStatusResponse> {
  const schemaReady = await hasPaymentsMigrationSchema();
  if (!schemaReady) {
    throw new Error(
      'MIGRATION_REQUIRED: Payment status tracking requires database migration 002.'
    );
  }

  const trimmedOrderId = merchantOrderId.trim();
  if (!trimmedOrderId) {
    throw new Error("Validation failed: 'merchantOrderId' is required");
  }

  const [rows] = await pool.query<PaymentRow[]>(
    'SELECT * FROM payments WHERE merchant_transaction_id = ? LIMIT 1',
    [trimmedOrderId]
  );
  const payment = rows[0];
  if (!payment) {
    throw new Error(`PAYMENT_NOT_FOUND: Payment '${trimmedOrderId}' not found`);
  }

  if (payment.customer_id !== customer.id) {
    throw new Error(
      'FORBIDDEN_PAYMENT_ACCESS: You are not authorized to access this payment.'
    );
  }

  // Already finalized as paid with order
  if (payment.status === 'paid' && payment.order_id) {
    const order = await orderService.getOrderById(customer.id, payment.order_id);
    return {
      merchantOrderId: payment.merchant_transaction_id,
      provider: 'phonepe',
      status: 'paid',
      gatewayState: payment.last_verified_state || 'COMPLETED',
      gatewayTransactionId: payment.gateway_transaction_id || undefined,
      totalAmount: Number(payment.total_amount),
      currency: 'INR',
      verifiedAt: toIsoString(payment.verified_at),
      finalizedAt: toIsoString(payment.finalized_at),
      order: order || undefined,
    };
  }

  // Already finalized as failed
  if (payment.status === 'failed' && payment.finalized_at) {
    return {
      merchantOrderId: payment.merchant_transaction_id,
      provider: 'phonepe',
      status: 'failed',
      gatewayState: payment.last_verified_state || 'FAILED',
      gatewayTransactionId: payment.gateway_transaction_id || undefined,
      failureReason: payment.failure_reason || undefined,
      totalAmount: Number(payment.total_amount),
      currency: 'INR',
      verifiedAt: toIsoString(payment.verified_at),
      finalizedAt: toIsoString(payment.finalized_at),
    };
  }

  // Verify live status server-to-server with PhonePe API
  const phonePeConfig = getPhonePeConfig({ requireCallbackAuth: false });
  const client = getStandardCheckoutClient(phonePeConfig);

  let statusResponse: OrderStatusResponse;
  try {
    statusResponse = await withPhonePeTimeout(
      client.getOrderStatus(payment.merchant_transaction_id, true),
      'StandardCheckoutClient.getOrderStatus'
    );
  } catch (err) {
    if (err instanceof ResourceNotFound) {
      return {
        merchantOrderId: payment.merchant_transaction_id,
        provider: 'phonepe',
        status: payment.status,
        gatewayState: payment.last_verified_state || 'INITIATED',
        totalAmount: Number(payment.total_amount),
        currency: 'INR',
      };
    }

    if (err instanceof Error && err.message.startsWith('PHONEPE_GATEWAY_TIMEOUT')) {
      throw err;
    }

    console.error('PhonePe getOrderStatus error:', {
      merchantOrderId: payment.merchant_transaction_id,
      error: err instanceof Error ? err.message : 'Unknown error',
    });
    throw new Error(
      'PHONEPE_GATEWAY_ERROR: Unable to verify payment status with PhonePe right now.'
    );
  }

  const finalization = await finalizeVerifiedPhonePeStatus({
    merchantOrderId: payment.merchant_transaction_id,
    statusResponse,
    fromCallback: false,
  });

  // Reload updated payment row & order if created
  const [updatedRows] = await pool.query<PaymentRow[]>(
    'SELECT * FROM payments WHERE id = ? LIMIT 1',
    [payment.id]
  );
  const updatedPayment = updatedRows[0] || payment;
  const order =
    finalization.status === 'paid' && (finalization.orderId || updatedPayment.order_id)
      ? await orderService.getOrderById(
          customer.id,
          (finalization.orderId || updatedPayment.order_id)!
        )
      : undefined;

  return {
    merchantOrderId: updatedPayment.merchant_transaction_id,
    provider: 'phonepe',
    status: finalization.status,
    gatewayState: updatedPayment.last_verified_state || statusResponse.state,
    gatewayTransactionId:
      updatedPayment.gateway_transaction_id || finalization.gatewayTransactionId,
    failureReason: updatedPayment.failure_reason || finalization.failureReason,
    totalAmount: Number(updatedPayment.total_amount),
    currency: 'INR',
    verifiedAt: toIsoString(updatedPayment.verified_at),
    finalizedAt: toIsoString(updatedPayment.finalized_at),
    order: order || undefined,
  };
}
