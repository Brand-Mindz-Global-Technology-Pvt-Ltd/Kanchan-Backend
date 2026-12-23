try {
  process.loadEnvFile();
} catch {
  // .env is optional when environment variables are supplied by the process.
}

/** Coupon management remains off until migration 007 has been reviewed and applied. */
export const COUPON_FEATURE_ENABLED =
  String(process.env.COUPON_FEATURE_ENABLED || '').trim().toLowerCase() === 'true';

export const couponFeatureUnavailable = (): Error =>
  new Error('COUPON_FEATURE_UNAVAILABLE: Coupon Management is not enabled on this server.');
