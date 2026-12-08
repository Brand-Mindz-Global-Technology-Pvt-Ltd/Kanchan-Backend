export interface SafeAdmin {
  id: string;
  name: string;
  email: string;
  role: 'admin';
  createdAt: string;
}

export interface AdminRecord extends SafeAdmin {
  passwordHash: string; // "salt:hash" - never exposed in responses
}

export interface AdminSession {
  token: string;
  adminId: string;
  createdAt: string;
  expiresAt: string;
}

export interface AdminLoginInput {
  email: string;
  password: string;
}

export interface AdminAuthResponseData {
  token: string;
  admin: SafeAdmin;
}

export interface DashboardStats {
  realizedRevenue: number;
  pendingCodRevenue: number;
  totalOrders: number;
  pendingOrders: number;
  totalProducts: number;
  totalCustomers: number;
  lowStockCount: number;
  outOfStockCount: number;
}

export interface DashboardRecentOrder {
  id: string;
  orderNumber: string;
  customerName: string;
  orderDate: string;
  totalAmount: number;
  orderStatus: string;
  paymentMethod: string;
  paymentStatus: string;
}

export interface DashboardBestSeller {
  productId: string;
  name: string;
  category: string;
  price: string | number;
  image: string;
  soldQuantity: number;
  totalRevenue: number;
}

export interface DashboardTimelinePoint {
  date: string;
  dailyOrders: number;
  grossSales: number;
  realizedRevenue: number;
}

export interface AdminDashboardData {
  stats: DashboardStats;
  latestOrders: DashboardRecentOrder[];
  bestSellingProducts: DashboardBestSeller[];
  revenueTimeline: DashboardTimelinePoint[];
}
