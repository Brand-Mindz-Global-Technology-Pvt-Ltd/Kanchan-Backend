export type CouponDiscountType = 'percentage' | 'fixed';
export type CouponStatus = 'active' | 'inactive';

export interface Coupon {
  id: string;
  code: string;
  discountType: CouponDiscountType;
  discountValue: number;
  minimumOrderValue: number;
  expiryDate: string;
  usageLimit: number;
  usageCount: number;
  reservedCount: number;
  remainingUsage: number;
  status: CouponStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CouponInput {
  code: string;
  discountType: CouponDiscountType;
  discountValue: number;
  minimumOrderValue: number;
  expiryDate: string;
  usageLimit: number;
  status?: CouponStatus;
}

export interface CouponValidationResult {
  coupon: Coupon;
  discountAmount: number;
  subtotal: number;
  deliveryFee: number;
  totalPayable: number;
}
