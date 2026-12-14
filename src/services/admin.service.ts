import crypto from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import type {
  SafeAdmin,
  AdminRecord,
  AdminSession,
  AdminLoginInput,
  AdminAuthResponseData,
  AdminDashboardData,
  DashboardStats,
  DashboardRecentOrder,
  DashboardBestSeller,
  DashboardTimelinePoint,
} from '../types/admin.types.ts';

/**
 * =========================================================================
 * TEMPORARY IN-MEMORY ADMIN & SESSION STORAGE:
 * Admin records and active sessions are stored in-memory for development
 * and testing without a live database.
 * Admin sessions reset when the server restarts.
 * =========================================================================
 */
const adminsByEmail: Map<string, AdminRecord> = new Map();
const adminsById: Map<string, AdminRecord> = new Map();
const activeAdminSessions: Map<string, AdminSession> = new Map();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Secure password hashing using Node.js native crypto scrypt with unique salt
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

// Timing-safe password verification
export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split(':');
    const salt = parts[0];
    const key = parts[1];
    if (!salt || !key) {
      return false;
    }
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    if (keyBuffer.length !== derivedKey.length) {
      return false;
    }
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

// Generate cryptographically secure random authentication token for admin
export function generateAdminToken(): string {
  return `adm_${crypto.randomBytes(32).toString('hex')}`;
}

// Strip sensitive data before returning safe admin profile
export function toSafeAdmin(record: AdminRecord): SafeAdmin {
  return {
    id: record.id,
    name: record.name,
    email: record.email,
    role: 'admin',
    createdAt: record.createdAt,
  };
}

// Provision the initial in-memory admin only when explicit credentials are configured.
// Missing configuration must never create a predictable administrator account.
export const seedInitialAdmin = (): boolean => {
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || '';
  const adminName = (process.env.ADMIN_NAME || 'Kanchan Administrator').trim();

  if (!adminEmail || !EMAIL_REGEX.test(adminEmail) || !adminPassword) {
    return false;
  }

  if (adminsByEmail.has(adminEmail) || adminsById.has('admin-1')) {
    return true;
  }

  const adminRecord: AdminRecord = {
    id: 'admin-1',
    name: adminName,
    email: adminEmail,
    role: 'admin',
    passwordHash: hashPassword(adminPassword),
    createdAt: new Date().toISOString(),
  };

  adminsByEmail.set(adminEmail, adminRecord);
  adminsById.set(adminRecord.id, adminRecord);
  return true;
};

seedInitialAdmin();

export const findAdminById = (id: string): SafeAdmin | undefined => {
  const record = adminsById.get(id.trim());
  return record ? toSafeAdmin(record) : undefined;
};

export const findAdminByEmail = (email: string): AdminRecord | undefined => {
  return adminsByEmail.get(email.trim().toLowerCase());
};

export const loginAdmin = (input: AdminLoginInput): AdminAuthResponseData => {
  const normalizedEmail = input.email.trim().toLowerCase();
  const record = adminsByEmail.get(normalizedEmail);

  if (!record || !verifyPassword(input.password, record.passwordHash)) {
    throw new Error('INVALID_CREDENTIALS: Invalid admin email or password');
  }

  const token = generateAdminToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

  const session: AdminSession = {
    token,
    adminId: record.id,
    createdAt: now.toISOString(),
    expiresAt,
  };

  activeAdminSessions.set(token, session);

  return {
    token,
    admin: toSafeAdmin(record),
  };
};

export const verifyAdminSessionToken = (token: string): SafeAdmin | undefined => {
  const trimmed = token.trim();
  const session = activeAdminSessions.get(trimmed);
  if (!session) {
    return undefined;
  }

  if (new Date(session.expiresAt) < new Date()) {
    activeAdminSessions.delete(trimmed);
    return undefined;
  }

  return findAdminById(session.adminId);
};

export const logoutAdmin = (token: string): boolean => {
  const trimmed = token.trim();
  const session = activeAdminSessions.get(trimmed);
  if (!session) {
    return false;
  }
  activeAdminSessions.delete(trimmed);
  return true;
};

export async function getDashboardMetrics(): Promise<AdminDashboardData> {
  // 1. Core summary statistics:
  // - Realized revenue: Paid orders OR delivered COD orders (excluding cancelled)
  // - Pending COD revenue: In-transit/pending COD orders where payment is not yet collected
  // - Total orders, pending orders
  const [orderMetrics] = await pool.query<RowDataPacket[]>(`
    SELECT 
      COUNT(*) AS total_orders,
      COALESCE(SUM(CASE WHEN order_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_orders,
      COALESCE(SUM(
        CASE 
          WHEN order_status != 'cancelled' AND (
            payment_status = 'paid' OR (payment_method = 'cod' AND order_status = 'delivered')
          ) THEN total_amount 
          ELSE 0 
        END
      ), 0) AS realized_revenue,
      COALESCE(SUM(
        CASE 
          WHEN order_status != 'cancelled' AND payment_method = 'cod' AND order_status IN ('pending', 'processing', 'shipped') AND payment_status != 'paid'
          THEN total_amount 
          ELSE 0 
        END
      ), 0) AS pending_cod_revenue
    FROM orders
  `);

  // Products stock metrics: Total products, low-stock products (1 to 10), out-of-stock (<= 0)
  const [productMetrics] = await pool.query<RowDataPacket[]>(`
    SELECT 
      COUNT(*) AS total_products,
      COALESCE(SUM(CASE WHEN stock > 0 AND stock <= 10 THEN 1 ELSE 0 END), 0) AS low_stock_count,
      COALESCE(SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END), 0) AS out_of_stock_count
    FROM products
  `);

  // Total customers count
  const [customerMetrics] = await pool.query<RowDataPacket[]>(`
    SELECT COUNT(*) AS total_customers FROM customers
  `);

  const statsRow: Record<string, any> = orderMetrics[0] || {};
  const prodRow: Record<string, any> = productMetrics[0] || {};
  const custRow: Record<string, any> = customerMetrics[0] || {};

  const stats: DashboardStats = {
    realizedRevenue: Number(Number(statsRow.realized_revenue || 0).toFixed(2)),
    pendingCodRevenue: Number(Number(statsRow.pending_cod_revenue || 0).toFixed(2)),
    totalOrders: Number(statsRow.total_orders || 0),
    pendingOrders: Number(statsRow.pending_orders || 0),
    totalProducts: Number(prodRow.total_products || 0),
    totalCustomers: Number(custRow.total_customers || 0),
    lowStockCount: Number(prodRow.low_stock_count || 0),
    outOfStockCount: Number(prodRow.out_of_stock_count || 0),
  };

  // 2. Latest 5 orders
  const [recentOrderRows] = await pool.query<RowDataPacket[]>(`
    SELECT id, order_number, customer_name, order_date, total_amount, order_status, payment_method, payment_status
    FROM orders
    ORDER BY created_at DESC
    LIMIT 5
  `);

  const latestOrders: DashboardRecentOrder[] = recentOrderRows.map((r) => ({
    id: String(r.id),
    orderNumber: String(r.order_number),
    customerName: String(r.customer_name),
    orderDate: r.order_date instanceof Date ? r.order_date.toISOString().split('T')[0]! : String(r.order_date).split('T')[0]!,
    totalAmount: Number(r.total_amount) || 0,
    orderStatus: String(r.order_status),
    paymentMethod: String(r.payment_method),
    paymentStatus: String(r.payment_status),
  }));

  // 3. Top 3 best-selling products from eligible completed sales.
  const [bestSellerRows] = await pool.query<RowDataPacket[]>(`
    SELECT
      sales.product_id,
      COALESCE(p.name, sales.historical_product_name) AS product_name,
      COALESCE(p.category, 'General') AS category,
      COALESCE(p.price, sales.historical_price) AS price,
      COALESCE(p.image, sales.historical_image) AS image,
      sales.total_sold_quantity,
      sales.total_sold_revenue
    FROM (
      SELECT
        oi.product_id,
        MIN(oi.product_name) AS historical_product_name,
        MIN(oi.price) AS historical_price,
        MIN(oi.image) AS historical_image,
        CAST(SUM(oi.quantity) AS UNSIGNED) AS total_sold_quantity,
        COALESCE(SUM(oi.total_price), 0) AS total_sold_revenue
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      WHERE o.order_status NOT IN ('pending', 'cancelled', 'payment_failed')
        AND o.payment_status NOT IN ('failed', 'refunded')
        AND (
          (o.payment_method = 'online' AND o.payment_status = 'paid')
          OR
          (o.payment_method = 'cod' AND o.order_status = 'delivered')
        )
      GROUP BY oi.product_id
    ) AS sales
    LEFT JOIN products p ON sales.product_id = p.id
    ORDER BY sales.total_sold_quantity DESC, sales.product_id ASC
    LIMIT 3
  `);
  const bestSellingProducts: DashboardBestSeller[] = bestSellerRows.map((r) => ({
    productId: String(r.product_id),
    name: String(r.product_name),
    category: String(r.category),
    price: r.price,
    image: String(r.image || ''),
    soldQuantity: Number(r.total_sold_quantity) || 0,
    totalRevenue: Number(Number(r.total_sold_revenue || 0).toFixed(2)),
  }));
  // 4. Last 14 days revenue timeline
  const [timelineRows] = await pool.query<RowDataPacket[]>(`
    SELECT 
      DATE_FORMAT(order_date, '%Y-%m-%d') AS timeline_date,
      COUNT(*) AS daily_orders,
      COALESCE(SUM(total_amount), 0) AS daily_gross_sales,
      COALESCE(SUM(
        CASE 
          WHEN payment_status = 'paid' OR (payment_method = 'cod' AND order_status = 'delivered') 
          THEN total_amount 
          ELSE 0 
        END
      ), 0) AS daily_realized_revenue
    FROM orders
    WHERE order_status != 'cancelled'
      AND order_date >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
    GROUP BY order_date
    ORDER BY order_date ASC
  `);

  const revenueTimeline: DashboardTimelinePoint[] = timelineRows.map((r) => ({
    date: String(r.timeline_date),
    dailyOrders: Number(r.daily_orders) || 0,
    grossSales: Number(Number(r.daily_gross_sales || 0).toFixed(2)),
    realizedRevenue: Number(Number(r.daily_realized_revenue || 0).toFixed(2)),
  }));

  return {
    stats,
    latestOrders,
    bestSellingProducts,
    revenueTimeline,
  };
}

