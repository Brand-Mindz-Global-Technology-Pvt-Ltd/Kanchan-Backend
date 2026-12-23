import crypto from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import type {
  Order,
  OrderItem,
  OrderProduct,
  CreateOrderInput,
  PaymentMethod,
  PaymentStatus,
  OrderStatus,
  CheckoutPricingSummary,
} from '../types/order.types.ts';
import type { SafeCustomer } from '../types/customer.types.ts';
import type { CustomerAddress } from '../types/address.types.ts';
import * as cartService from './cart.service.ts';
import { COUPON_FEATURE_ENABLED } from '../config/features.ts';
import { applyCouponToSummary, calculateCouponSnapshot } from './coupon.checkout.service.ts';

interface OrderRow extends RowDataPacket {
  id: string;
  order_number: string;
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address: string;
  delivery_address_id: string | null;
  delivery_address_json: any;
  item_count: number;
  subtotal: string | number;
  total_savings: string | number;
  coupon_code?: string | null;
  coupon_discount_amount?: string | number | null;
  delivery_fee: string | number;
  free_shipping_threshold: string | number;
  total_amount: string | number;
  payment_method: PaymentMethod;
  payment_status: PaymentStatus;
  transaction_id?: string | null;
  merchant_transaction_id?: string | null;
  payment_collected_at?: Date | string | null;
  order_status: OrderStatus;
  order_date: Date | string;
  stock_restored: number | boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OrderItemRow extends RowDataPacket {
  id: number;
  order_id: string;
  product_id: string;
  product_name: string;
  variant: string | null;
  pot_type: string | null;
  price: string | number;
  original_price: string | number | null;
  discount_per_unit: string | number;
  quantity: number;
  total_price: string | number;
  total_savings: string | number;
  coupon_code?: string | null;
  coupon_discount_amount?: string | number | null;
  image: string;
  created_at: Date | string;
}

interface CheckoutCartPricingInput {
  product_id: string;
  variant_id: string | null;
  variant: string | null;
  pot_type: string | null;
  quantity: number;
  product_name: string;
  product_image: string | null;
  variant_type: string | null;
  product_price_numeric: string | number;
  product_original_price: string | number | null;
  product_stock: string | number;
  variant_db_id: string | null;
  variant_label?: string | null;
  variant_price: string | number | null;
  variant_original_price: string | number | null;
  variant_stock: string | number | null;
}
interface CheckoutCartRow extends RowDataPacket, CheckoutCartPricingInput {}

export const FREE_SHIPPING_THRESHOLD = 0;
export const STANDARD_DELIVERY_FEE = 0;

export function calculateOrderPricing(subtotal: number): {
  subtotal: number;
  discount: number;
  deliveryFee: number;
  isFreeShipping: boolean;
  freeShippingThreshold: number;
  totalPayable: number;
} {
  const safeSubtotal = Math.max(0, Number(subtotal) || 0);
  const isFreeShipping = true;
  const deliveryFee = 0;
  const discount = 0;
  const totalPayable = Math.max(0, safeSubtotal - discount + deliveryFee);

  return {
    subtotal: safeSubtotal,
    discount,
    deliveryFee,
    isFreeShipping,
    freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
    totalPayable,
  };
}

export function calculateCheckoutItemPricing(row: CheckoutCartPricingInput): {
  price: number;
  originalPrice?: number;
  discountPerUnit: number;
  quantity: number;
  totalPrice: number;
  totalSavings: number;
} {
  const quantity = Number(row.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error('INVALID_QUANTITY: Cart quantity must be a positive integer');
  const isVariantProduct = String(row.variant_type || 'None') !== 'None';
  if (isVariantProduct && !row.variant_id) throw new Error('VARIANT_REQUIRED: Cart item is missing its selected variant');
  if (!isVariantProduct && row.variant_id) throw new Error('VARIANT_PRODUCT_MISMATCH: A normal product cannot reference a variant');
  const hasVariant = Boolean(row.variant_id);
  if (hasVariant && (!row.variant_db_id || row.variant_db_id !== row.variant_id)) throw new Error('VARIANT_NOT_FOUND: Selected product variant is unavailable');
  const price = hasVariant ? Number(row.variant_price) : Number(row.product_price_numeric);
  const stock = hasVariant ? Number(row.variant_stock) : Number(row.product_stock);
  if (!Number.isFinite(price) || price <= 0) throw new Error('INVALID_PRICE: Cart item has no valid selling price');
  if (!Number.isFinite(stock) || stock < quantity) throw new Error('INSUFFICIENT_STOCK: Requested quantity exceeds available stock');
  const parsedOriginalPrice = parsePriceNumeric(hasVariant ? row.variant_original_price : row.product_original_price);
  const originalPrice = parsedOriginalPrice !== undefined && parsedOriginalPrice > price ? parsedOriginalPrice : undefined;
  const discountPerUnit = originalPrice ? originalPrice - price : 0;
  return { price, ...(originalPrice !== undefined ? { originalPrice } : {}), discountPerUnit, quantity, totalPrice: price * quantity, totalSavings: discountPerUnit * quantity };
}
// In-memory cache synced with MySQL to support synchronous downstream modules (e.g. admin controller)
const ordersById: Map<string, Order> = new Map();

export function registerOrderInCache(order: Order): void {
  ordersById.set(order.id, order);
}

function parsePriceNumeric(priceStr?: string | number | null): number | undefined {
  if (priceStr === undefined || priceStr === null) return undefined;
  if (typeof priceStr === 'number') return priceStr;
  const numericOnly = String(priceStr).replace(/[^0-9.]/g, '');
  const parsed = parseFloat(numericOnly);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function mapRowToOrderItem(row: OrderItemRow): OrderItem {
  return {
    id: Number(row.id),
    productId: row.product_id,
    variantId: row.variant_id ?? undefined,
    productName: row.product_name,
    variant: row.variant ?? undefined,
    potType: row.pot_type ?? undefined,
    price: Number(row.price),
    originalPrice: row.original_price != null ? Number(row.original_price) : undefined,
    discountPerUnit: Number(row.discount_per_unit) || 0,
    quantity: row.quantity,
    totalPrice: Number(row.total_price),
    totalSavings: Number(row.total_savings) || 0,
    image: row.image,
  };
}

function mapRowToOrder(row: OrderRow, items: OrderItem[]): Order {
  let deliveryAddress: CustomerAddress;
  if (row.delivery_address_json) {
    deliveryAddress = typeof row.delivery_address_json === 'string'
      ? JSON.parse(row.delivery_address_json)
      : row.delivery_address_json;
  } else {
    deliveryAddress = {
      id: row.delivery_address_id || '',
      customerId: row.customer_id,
      name: row.customer_name,
      phone: row.customer_phone,
      pincode: '',
      flatBuilding: '',
      streetColony: row.customer_address,
      tag: 'HOME',
      isDefault: false,
      createdAt: '',
      updatedAt: '',
    };
  }

  const orderProducts: OrderProduct[] = items.map(item => ({
    productId: item.productId,
    variantId: item.variantId,
    variant: item.variant,
    originalPrice: item.originalPrice,
    productName: item.productName,
    quantity: item.quantity,
    price: item.price,
  }));

  const orderDateStr = row.order_date instanceof Date
    ? row.order_date.toISOString().split('T')[0]!
    : String(row.order_date).split('T')[0]!;

  const createdAtStr = row.created_at instanceof Date
    ? row.created_at.toISOString()
    : String(row.created_at);

  const updatedAtStr = row.updated_at instanceof Date
    ? row.updated_at.toISOString()
    : String(row.updated_at);

  return {
    id: row.id,
    orderNumber: row.order_number,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    customerAddress: row.customer_address,
    deliveryAddress,
    items,
    products: orderProducts,
    itemCount: row.item_count,
    subtotal: Number(row.subtotal),
    totalSavings: Number(row.total_savings),
    ...(row.coupon_code ? { couponCode: String(row.coupon_code) } : {}),
    ...(row.coupon_discount_amount !== null && row.coupon_discount_amount !== undefined ? { couponDiscountAmount: Number(row.coupon_discount_amount) } : {}),
    deliveryFee: Number(row.delivery_fee),
    freeShippingThreshold: Number(row.free_shipping_threshold),
    totalAmount: Number(row.total_amount),
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    ...(row['transaction_id'] ? { transactionId: String(row['transaction_id']) } : {}),
    ...(row['merchant_transaction_id'] ? { merchantTransactionId: String(row['merchant_transaction_id']) } : {}),
    ...(row['payment_collected_at']
      ? {
          paymentCollectedAt:
            row['payment_collected_at'] instanceof Date
              ? row['payment_collected_at'].toISOString()
              : String(row['payment_collected_at']),
        }
      : {}),
    orderStatus: row.order_status,
    orderDate: orderDateStr,
    stockRestored: Boolean(row.stock_restored),
    createdAt: createdAtStr,
    updatedAt: updatedAtStr,
  };
}

export async function getCheckoutSummary(customerId: string, couponCode?: string): Promise<CheckoutPricingSummary> {
  const [rows] = await pool.query<CheckoutCartRow[]>(
    `SELECT c.product_id, c.variant_id, c.variant, c.pot_type, c.quantity,
       p.name as product_name, p.price_numeric as product_price_numeric,
       p.original_price as product_original_price, p.stock as product_stock,
       p.variant_type, p.image as product_image,
       v.id as variant_db_id, v.label as variant_label, v.price as variant_price,
       v.original_price as variant_original_price, v.stock as variant_stock
     FROM cart_items c
     JOIN products p ON c.product_id = p.id
     LEFT JOIN product_variants v ON v.id = c.variant_id
      AND v.product_id = c.product_id AND v.is_active = 1
     WHERE c.customer_id = ?
     ORDER BY c.created_at ASC, c.id ASC`,
    [customerId]
  );
  const items: OrderItem[] = [];
  let subtotal = 0;
  let totalSavings = 0;
  let itemCount = 0;
  for (const row of rows) {
    const pricedItem = calculateCheckoutItemPricing(row);
    subtotal += pricedItem.totalPrice;
    totalSavings += pricedItem.totalSavings;
    itemCount += pricedItem.quantity;
    items.push({
      productId: String(row.product_id),
      productName: String(row.product_name),
      variantId: row.variant_id ? String(row.variant_id) : undefined,
      variant: (row.variant_label ?? row.variant) ? String(row.variant_label ?? row.variant) : undefined,
      potType: row.pot_type ? String(row.pot_type) : undefined,
      price: pricedItem.price,
      originalPrice: pricedItem.originalPrice,
      discountPerUnit: pricedItem.discountPerUnit,
      quantity: pricedItem.quantity,
      totalPrice: pricedItem.totalPrice,
      totalSavings: pricedItem.totalSavings,
      image: String(row.product_image || ''),
    });
  }
  const pricing = calculateOrderPricing(subtotal);
  let summary: CheckoutPricingSummary = { customerId, items, itemCount, subtotal: pricing.subtotal, totalSavings,
    discount: pricing.discount, deliveryFee: pricing.deliveryFee,
    isFreeShipping: pricing.isFreeShipping, freeShippingThreshold: pricing.freeShippingThreshold,
    totalPayable: pricing.totalPayable, currency: 'INR' };
  if (COUPON_FEATURE_ENABLED && couponCode?.trim()) { summary = applyCouponToSummary(summary, await calculateCouponSnapshot(couponCode, summary.subtotal)); }
  return summary;
}
export function createOrder(
  customer: SafeCustomer,
  input: CreateOrderInput
): Promise<Order> & Order {
  // Reject non-COD payment methods on the direct COD order creation endpoint
  if (input.paymentMethod !== undefined && input.paymentMethod !== 'cod') {
    throw new Error(
      'ONLINE_PAYMENT_REQUIRES_VERIFICATION: Online payment orders cannot be created through the COD endpoint without verified payment.'
    );
  }

  // Synchronous fallback stub to satisfy sync callers if any
  const syncFallbackOrder: Order = {
    id: `ord-${Date.now()}`,
    orderNumber: `ORD-${Date.now()}`,
    customerId: customer.id,
    customerName: customer.fullName,
    customerEmail: customer.email,
    customerPhone: customer.mobileNumber || '',
    customerAddress: '',
    deliveryAddress: {
      id: input.deliveryAddressId || '',
      customerId: customer.id,
      name: customer.fullName,
      phone: customer.mobileNumber || '',
      pincode: '',
      flatBuilding: '',
      streetColony: '',
      tag: 'HOME',
      isDefault: false,
      createdAt: '',
      updatedAt: '',
    },
    items: [],
    products: [],
    itemCount: 0,
    subtotal: 0,
    totalSavings: 0,
    deliveryFee: 0,
    freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
    totalAmount: 0,
    paymentMethod: input.paymentMethod === 'cod' ? 'cod' : 'online',
    paymentStatus: 'pending',
    orderStatus: 'pending',
    orderDate: new Date().toISOString().split('T')[0]!,
    stockRestored: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  syncFallbackOrder.paymentMethod = 'cod';

  const promise = (async () => {
    // 1. Validate deliveryAddressId
    const rawAddressId =
      input.deliveryAddressId ||
      (input as any).shippingAddressId ||
      (input as any).deliveryAddress?.id ||
      (input as any).shippingAddress?.id;

    if (!rawAddressId || typeof rawAddressId !== 'string' || !rawAddressId.trim()) {
      throw new Error("Validation failed: 'deliveryAddressId' is required and must be a valid address ID");
    }
    const addressId = rawAddressId.trim();

    // 2. Verify delivery address belongs to the authenticated customer in MySQL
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

    const deliveryAddress: CustomerAddress = {
      id: addrRow['id'],
      customerId: addrRow['customer_id'],
      name: addrRow['name'],
      phone: addrRow['phone'],
      pincode: addrRow['pincode'],
      flatBuilding: addrRow['flat_building'],
      streetColony: addrRow['street_colony'],
      landmark: addrRow['landmark'] ?? undefined,
      tag: addrRow['tag'],
      isDefault: Boolean(addrRow['is_default']),
      createdAt:
        addrRow['created_at'] instanceof Date
          ? addrRow['created_at'].toISOString()
          : String(addrRow['created_at']),
      updatedAt:
        addrRow['updated_at'] instanceof Date
          ? addrRow['updated_at'].toISOString()
          : String(addrRow['updated_at']),
    };

    // 3. Determine if Buy Now or Cart Checkout
    let isBuyNow = false;
    let rawItems: {
      productId: string;
      quantity: number;
      variantId?: string | undefined;
      variant?: string | undefined;
      potType?: string | undefined;
    }[] = [];

    if (input.buyNowItem && input.buyNowItem.productId) {
      isBuyNow = true;
      rawItems = [
        {
          productId: input.buyNowItem.productId,
          quantity: input.buyNowItem.quantity ?? 1,
          variantId: input.buyNowItem.variantId,
          variant: input.buyNowItem.variant,
          potType: input.buyNowItem.potType,
        },
      ];
    } else if (Array.isArray(input.items) && input.items.length > 0) {
      isBuyNow = Boolean(input.isBuyNow ?? true);
      rawItems = input.items.map((i) => ({
        productId: i.productId,
        quantity: i.quantity ?? 1,
        variantId: i.variantId,
        variant: i.variant,
        potType: i.potType,
      }));
    } else {
      isBuyNow = false;
      const [cartRows] = await pool.query<RowDataPacket[]>(
        `SELECT ci.product_id, ci.variant_id, ci.variant, ci.pot_type, ci.quantity
         FROM cart_items ci
         WHERE ci.customer_id = ?
         ORDER BY ci.created_at ASC`,
        [customer.id]
      );

      if (cartRows.length === 0) {
        throw new Error('EMPTY_CART: Cannot create an order because the shopping cart is empty');
      }

      rawItems = cartRows.map((r) => ({
        productId: r['product_id'],
        variantId: r['variant_id'] || undefined,
        quantity: Number(r['quantity']),
        variant: r['variant'] || undefined,
        potType: r['pot_type'] || undefined,
      }));
    }

    // Validate raw items input
    for (const item of rawItems) {
      if (!item.productId || typeof item.productId !== 'string' || !item.productId.trim()) {
        throw new Error("Validation failed: Each item must have a valid 'productId'");
      }
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new Error('Validation failed: Item quantity must be a positive integer greater than 0');
      }
    }

    // 4. Begin MySQL Transaction for Atomic Stock Verification, Decrement & Order Creation
    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      const orderItems: OrderItem[] = [];
      const orderProducts: OrderProduct[] = [];
      let subtotal = 0;
      let totalSavings = 0;

      // Validate products and lock rows FOR UPDATE to prevent race conditions
      for (const item of rawItems) {
        const [prodRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, name, category, price, original_price, price_numeric, stock, variant_type, image
           FROM products
           WHERE id = ?
           FOR UPDATE`,
          [item.productId.trim()]
        );

        const prod = prodRows[0];
        if (!prod) {
          throw new Error(`PRODUCT_NOT_FOUND: Product '${item.productId}' no longer exists`);
        }

        let selectedVariant: RowDataPacket | undefined;
        if (String(prod['variant_type'] || 'None') !== 'None') {
          if (!item.variantId) throw new Error('VARIANT_REQUIRED: Please select a product variant');
          const [variantRows] = await connection.query<RowDataPacket[]>('SELECT id, label, price, original_price, stock FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1 FOR UPDATE', [item.variantId, prod['id']]);
          selectedVariant = variantRows[0];
          if (!selectedVariant) throw new Error('VARIANT_NOT_FOUND: Selected product variant is unavailable');
        }
        const currentStock = selectedVariant ? Number(selectedVariant['stock']) : Number(prod['stock']);
        if (currentStock <= 0) {
          throw new Error(
            `OUT_OF_STOCK: Product '${prod['name']}' is currently out of stock (available stock: 0)`
          );
        }
        if (item.quantity > currentStock) {
          throw new Error(
            `INSUFFICIENT_STOCK: Requested quantity (${item.quantity}) exceeds available stock (${currentStock}) for '${prod['name']}'`
          );
        }

        // Server-side calculation only - never trust frontend prices
        const priceNumeric = selectedVariant ? Number(selectedVariant['price']) : Number(prod['price_numeric']);
        const origNumeric = parsePriceNumeric(selectedVariant ? selectedVariant['original_price'] : prod['original_price']);
        const hasOffer = origNumeric !== undefined && origNumeric > priceNumeric;
        const normalPrice = hasOffer ? origNumeric! : priceNumeric;
        const effectivePrice = priceNumeric;
        const discountPerUnit = hasOffer ? normalPrice - effectivePrice : 0;
        const itemTotal = effectivePrice * item.quantity;
        const itemSavings = discountPerUnit * item.quantity;

        subtotal += itemTotal;
        totalSavings += itemSavings;

        orderItems.push({
          productId: prod['id'],
          variantId: selectedVariant ? String(selectedVariant['id']) : undefined,
          productName: prod['name'],
          variant: selectedVariant ? String(selectedVariant['label']) : item.variant,
          potType: item.potType,
          price: effectivePrice,
          originalPrice: hasOffer ? normalPrice : undefined,
          discountPerUnit,
          quantity: item.quantity,
          totalPrice: itemTotal,
          totalSavings: itemSavings,
          image: prod['image'],
        });

        orderProducts.push({
          productId: prod['id'],
          variantId: selectedVariant ? String(selectedVariant['id']) : undefined,
          productName: prod['name'],
          quantity: item.quantity,
          price: effectivePrice,
        });

        // Decrement stock in MySQL inside transaction
        await connection.query(
          selectedVariant ? 'UPDATE product_variants SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?' : 'UPDATE products SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [item.quantity, selectedVariant ? selectedVariant['id'] : prod['id']]
        );
      }

      // Delivery fee & authoritative total calculation
      const pricing = calculateOrderPricing(subtotal);
      const deliveryFee = pricing.deliveryFee;
      const totalAmount = pricing.totalPayable;

      // Enforce COD-only on direct order creation (online orders require verified gateway flow)
      const paymentMethod: PaymentMethod = 'cod';
      const now = new Date();
      const orderId = `ord-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const orderNumber = `ORD-${now.getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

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

      const orderDateStr = now.toISOString().split('T')[0]!;
      const itemCount = orderItems.reduce((acc, i) => acc + i.quantity, 0);

      // Insert Order record
      await connection.query(
        `INSERT INTO orders (
          id, order_number, customer_id, customer_name, customer_email, customer_phone,
          customer_address, delivery_address_id, delivery_address_json, item_count,
          subtotal, total_savings, delivery_fee, free_shipping_threshold, total_amount,
          payment_method, payment_status, order_status, order_date, stock_restored,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, 0, ?, ?)`,
        [
          orderId,
          orderNumber,
          customer.id,
          deliveryAddress.name || customer.fullName,
          customer.email,
          deliveryAddress.phone || customer.mobileNumber || '',
          formattedAddress,
          deliveryAddress.id,
          JSON.stringify(deliveryAddress),
          itemCount,
          subtotal,
          totalSavings,
          deliveryFee,
          FREE_SHIPPING_THRESHOLD,
          totalAmount,
          paymentMethod,
          orderDateStr,
          now,
          now,
        ]
      );

      // Insert Order Items
      for (const item of orderItems) {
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

      // If Cart Checkout, clear the customer's cart atomically in the transaction
      if (!isBuyNow) {
        await connection.query('DELETE FROM cart_items WHERE customer_id = ?', [customer.id]);
      }

      // Commit the transaction
      await connection.commit();

      // If Cart Checkout, also clear the in-memory cart cache
      if (!isBuyNow) {
        cartService.clearCart(customer.id);
      }

      const newOrder: Order = {
        id: orderId,
        orderNumber,
        customerId: customer.id,
        customerName: deliveryAddress.name || customer.fullName,
        customerEmail: customer.email,
        customerPhone: deliveryAddress.phone || customer.mobileNumber || '',
        customerAddress: formattedAddress,
        deliveryAddress: { ...deliveryAddress },
        items: orderItems,
        products: orderProducts,
        itemCount,
        subtotal,
        totalSavings,
        deliveryFee,
        freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
        totalAmount,
        paymentMethod,
        paymentStatus: 'pending',
        orderStatus: 'pending',
        orderDate: orderDateStr,
        stockRestored: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      ordersById.set(newOrder.id, newOrder);
      return newOrder;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  })();

  return Object.assign(promise, syncFallbackOrder) as any;
}

export function getOrdersByCustomer(customerId: string): Promise<Order[]> & Order[] {
  const cachedList: Order[] = [];
  for (const o of ordersById.values()) {
    if (o.customerId === customerId) {
      cachedList.push({ ...o });
    }
  }
  cachedList.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const promise = (async () => {
    const [orderRows] = await pool.query<OrderRow[]>(
      'SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC',
      [customerId]
    );

    if (orderRows.length === 0) {
      return [];
    }

    const orderIds = orderRows.map((r) => r.id);
    const [itemRows] = await pool.query<OrderItemRow[]>(
      `SELECT * FROM order_items WHERE order_id IN (${orderIds.map(() => '?').join(',')}) ORDER BY id ASC`,
      orderIds
    );

    const itemsByOrderId = new Map<string, OrderItem[]>();
    for (const itemRow of itemRows) {
      const list = itemsByOrderId.get(itemRow.order_id) || [];
      list.push(mapRowToOrderItem(itemRow));
      itemsByOrderId.set(itemRow.order_id, list);
    }

    const orders = orderRows.map((r) => {
      const order = mapRowToOrder(r, itemsByOrderId.get(r.id) || []);
      ordersById.set(order.id, order);
      return order;
    });

    return orders;
  })();

  return Object.assign(cachedList, {
    then: (resolve: any, reject: any) => promise.then(resolve, reject),
    catch: (reject: any) => promise.catch(reject),
    finally: (cb: any) => promise.finally(cb),
  }) as any;
}

export function getOrderById(
  customerId: string,
  orderId: string
): (Promise<Order | undefined> & Order) | undefined {
  const trimmed = orderId.trim();
  const cached = ordersById.get(trimmed);
  const validCached = cached && cached.customerId === customerId ? cached : undefined;

  const promise = (async () => {
    const [orderRows] = await pool.query<OrderRow[]>(
      'SELECT * FROM orders WHERE id = ? AND customer_id = ? LIMIT 1',
      [trimmed, customerId]
    );
    const row = orderRows[0];
    if (!row) {
      if (cached && cached.customerId === customerId) {
        ordersById.delete(trimmed);
      }
      return undefined;
    }

    const [itemRows] = await pool.query<OrderItemRow[]>(
      'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
      [row.id]
    );

    const items = itemRows.map(mapRowToOrderItem);
    const order = mapRowToOrder(row, items);
    ordersById.set(order.id, order);
    return order;
  })();

  if (validCached) {
    return Object.assign(promise, validCached) as any;
  }
  return promise as any;
}

export function cancelOrder(
  customerId: string,
  orderId: string
): Promise<Order> & Order {
  const cached = ordersById.get(orderId.trim());
  const fallbackOrder = cached && cached.customerId === customerId ? cached : ({} as Order);

  const promise = (async () => {
    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      const [rows] = await connection.query<OrderRow[]>(
        'SELECT * FROM orders WHERE id = ? AND customer_id = ? FOR UPDATE',
        [orderId.trim(), customerId]
      );
      const row = rows[0];
      if (!row) {
        throw new Error(`ORDER_NOT_FOUND: Order with ID '${orderId}' not found`);
      }

      if (row.order_status === 'cancelled') {
        throw new Error(`ORDER_ALREADY_CANCELLED: Order '${row.order_number}' is already cancelled`);
      }

      if (row.order_status !== 'pending' && row.order_status !== 'processing') {
        throw new Error(
          `ORDER_CANNOT_BE_CANCELLED: Order '${row.order_number}' with status '${row.order_status}' cannot be cancelled`
        );
      }

      const [itemRows] = await connection.query<OrderItemRow[]>(
        'SELECT * FROM order_items WHERE order_id = ?',
        [row.id]
      );

      // Restore stock only once when an order is cancelled
      if (!row.stock_restored) {
        for (const item of itemRows) {
          await connection.query(
            item.variant_id
              ? 'UPDATE product_variants SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND product_id = ?'
              : 'UPDATE products SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            item.variant_id ? [item.quantity, item.variant_id, item.product_id] : [item.quantity, item.product_id]
          );
        }
      }

      const now = new Date();
      await connection.query(
        'UPDATE orders SET order_status = ?, stock_restored = 1, updated_at = ? WHERE id = ?',
        ['cancelled', now, row.id]
      );

      await connection.commit();

      const items = itemRows.map(mapRowToOrderItem);
      const updatedOrder = mapRowToOrder(
        {
          ...row,
          order_status: 'cancelled',
          stock_restored: 1,
          updated_at: now,
        },
        items
      );

      ordersById.set(updatedOrder.id, updatedOrder);
      return updatedOrder;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  })();

  return Object.assign(promise, fallbackOrder) as any;
}

export function getAllOrders(status?: string, paymentStatus?: string): Promise<Order[]> & Order[] {
  const normalizedStatus = status?.trim().toLowerCase();
  const normalizedPaymentStatus = paymentStatus?.trim().toLowerCase();
  const cachedList: Order[] = [];
  for (const o of ordersById.values()) {
    const matchesOrder = !normalizedStatus || o.orderStatus.toLowerCase() === normalizedStatus;
    const matchesPayment = !normalizedPaymentStatus || o.paymentStatus.toLowerCase() === normalizedPaymentStatus;
    if (matchesOrder && matchesPayment) {
      cachedList.push({ ...o });
    }
  }
  cachedList.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const promise = (async () => {
    let query = 'SELECT * FROM orders';
    const conditions: string[] = [];
    const params: string[] = [];
    if (normalizedStatus) {
      conditions.push('LOWER(order_status) = ?');
      params.push(normalizedStatus);
    }
    if (normalizedPaymentStatus) {
      conditions.push('LOWER(payment_status) = ?');
      params.push(normalizedPaymentStatus);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY created_at DESC';

    const [orderRows] = await pool.query<OrderRow[]>(query, params);
    if (orderRows.length === 0) {
      return [];
    }

    const orderIds = orderRows.map((r) => r.id);
    const [itemRows] = await pool.query<OrderItemRow[]>(
      `SELECT * FROM order_items WHERE order_id IN (${orderIds.map(() => '?').join(',')}) ORDER BY id ASC`,
      orderIds
    );

    const itemsByOrderId = new Map<string, OrderItem[]>();
    for (const itemRow of itemRows) {
      const list = itemsByOrderId.get(itemRow.order_id) || [];
      list.push(mapRowToOrderItem(itemRow));
      itemsByOrderId.set(itemRow.order_id, list);
    }

    const orders = orderRows.map((r) => {
      const order = mapRowToOrder(r, itemsByOrderId.get(r.id) || []);
      ordersById.set(order.id, order);
      return order;
    });

    return orders;
  })();

  return Object.assign(cachedList, {
    then: (resolve: any, reject: any) => promise.then(resolve, reject),
    catch: (reject: any) => promise.catch(reject),
    finally: (cb: any) => promise.finally(cb),
  }) as any;
}

const CORE_COD_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'pending',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
]);

async function isOrderStatusSupportedInDb(
  connection: PoolConnection,
  status: OrderStatus
): Promise<boolean> {
  if (CORE_COD_ORDER_STATUSES.has(status)) {
    return true;
  }
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COLUMN_TYPE
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'orders'
       AND column_name = 'order_status'
     LIMIT 1`
  );
  const columnType = String(rows[0]?.['COLUMN_TYPE'] || '').toLowerCase();
  return columnType.includes(`'${status.toLowerCase()}'`);
}

async function hasPaymentCollectedAtColumn(
  connection: PoolConnection
): Promise<boolean> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT 1 AS has_col
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'orders'
       AND column_name = 'payment_collected_at'
     LIMIT 1`
  );
  return rows.length > 0;
}

export function updateOrderStatusByAdmin(
  orderId: string,
  newStatus: OrderStatus
): Promise<Order> & Order {
  const cached = ordersById.get(orderId.trim());
  const fallbackOrder = cached ? { ...cached, orderStatus: newStatus } : ({} as Order);

  const promise = (async () => {
    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      const statusSupported = await isOrderStatusSupportedInDb(connection, newStatus);
      if (!statusSupported) {
        throw new Error(
          `UNSUPPORTED_ORDER_STATUS: Order status '${newStatus}' is not enabled in the current database schema until migration 002 is applied.`
        );
      }

      const [rows] = await connection.query<OrderRow[]>(
        'SELECT * FROM orders WHERE id = ? FOR UPDATE',
        [orderId.trim()]
      );
      const row = rows[0];
      if (!row) {
        throw new Error(`ORDER_NOT_FOUND: Order with ID '${orderId}' not found`);
      }

      if (row.order_status === 'cancelled' && newStatus !== 'cancelled') {
        throw new Error(
          `ORDER_ALREADY_CANCELLED: Order '${row.order_number}' is already cancelled and its status cannot be changed`
        );
      }

      const [itemRows] = await connection.query<OrderItemRow[]>(
        'SELECT * FROM order_items WHERE order_id = ?',
        [row.id]
      );

      let stockRestored = Boolean(row.stock_restored);
      if (newStatus === 'cancelled' && !stockRestored) {
        for (const item of itemRows) {
          await connection.query(
            item.variant_id
              ? 'UPDATE product_variants SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND product_id = ?'
              : 'UPDATE products SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            item.variant_id ? [item.quantity, item.variant_id, item.product_id] : [item.quantity, item.product_id]
          );
        }
        stockRestored = true;
      }

      const now = new Date();
      await connection.query(
        'UPDATE orders SET order_status = ?, stock_restored = ?, updated_at = ? WHERE id = ?',
        [newStatus, stockRestored ? 1 : 0, now, row.id]
      );

      await connection.commit();

      const items = itemRows.map(mapRowToOrderItem);
      const updatedOrder = mapRowToOrder(
        {
          ...row,
          order_status: newStatus,
          stock_restored: stockRestored ? 1 : 0,
          updated_at: now,
        },
        items
      );

      ordersById.set(updatedOrder.id, updatedOrder);
      return updatedOrder;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  })();

  return Object.assign(promise, fallbackOrder) as any;
}

export async function markCodOrderPaidByAdmin(orderId: string): Promise<Order> {
  const connection = await pool.getConnection();
  await connection.beginTransaction();

  try {
    const [rows] = await connection.query<OrderRow[]>(
      'SELECT * FROM orders WHERE id = ? FOR UPDATE',
      [orderId.trim()]
    );
    const row = rows[0];
    if (!row) {
      throw new Error(`ORDER_NOT_FOUND: Order with ID '${orderId}' not found`);
    }

    if (row.payment_method !== 'cod') {
      throw new Error(
        `ONLINE_PAYMENT_CANNOT_BE_MARKED_PAID_BY_ADMIN: Order '${row.order_number}' uses online payment and cannot be manually marked as collected.`
      );
    }

    if (row.order_status === 'cancelled') {
      throw new Error(
        `ORDER_CANCELLED_PAYMENT_UPDATE_FORBIDDEN: Cancelled order '${row.order_number}' cannot be marked as paid.`
      );
    }

    if (row.payment_status === 'paid') {
      throw new Error(
        `PAYMENT_ALREADY_PAID: Order '${row.order_number}' payment is already marked as paid.`
      );
    }

    if (row.payment_status !== 'pending') {
      throw new Error(
        `INVALID_PAYMENT_STATUS_TRANSITION: Order '${row.order_number}' has payment status '${row.payment_status}' and cannot be marked as collected.`
      );
    }

    const now = new Date();
    const hasCollectedAt = await hasPaymentCollectedAtColumn(connection);

    if (hasCollectedAt) {
      await connection.query(
        'UPDATE orders SET payment_status = ?, payment_collected_at = ?, updated_at = ? WHERE id = ?',
        ['paid', now, now, row.id]
      );
    } else {
      await connection.query(
        'UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?',
        ['paid', now, row.id]
      );
    }

    const [itemRows] = await connection.query<OrderItemRow[]>(
      'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
      [row.id]
    );

    await connection.commit();

    const items = itemRows.map(mapRowToOrderItem);
    const updatedOrder = mapRowToOrder(
      {
        ...row,
        payment_status: 'paid',
        ...(hasCollectedAt ? { payment_collected_at: now } : {}),
        updated_at: now,
      },
      items
    );

    ordersById.set(updatedOrder.id, updatedOrder);
    return updatedOrder;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
