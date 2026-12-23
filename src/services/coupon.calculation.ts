export function calculateCouponDiscount(subtotal: number, discountType: 'percentage' | 'fixed', discountValue: number): { discountAmount: number; totalPayable: number } {
  const safeSubtotal = Number(Math.max(0, subtotal).toFixed(2));
  const raw = discountType === 'percentage' ? safeSubtotal * discountValue / 100 : discountValue;
  const discountAmount = Number(Math.min(safeSubtotal, Math.max(0, raw)).toFixed(2));
  return { discountAmount, totalPayable: Number(Math.max(0, safeSubtotal - discountAmount).toFixed(2)) };
}
