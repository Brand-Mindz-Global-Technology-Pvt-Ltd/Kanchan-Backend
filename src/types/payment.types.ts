import type {
  BuyNowItemInput,
  CheckoutPricingSummary,
  Order,
  OrderItem,
} from './order.types.ts';

export type OnlinePaymentStatus =
  | 'initiated'
  | 'pending'
  | 'paid'
  | 'failed'
  | 'refunded';

export interface PrepareOnlinePaymentInput {
  deliveryAddressId: string;
  buyNowItem?: BuyNowItemInput | undefined;
  items?: BuyNowItemInput[] | undefined;
  idempotencyKey?: string | undefined;
  couponCode?: string | undefined;
}

export interface CheckoutSnapshotPayload {
  source: 'cart' | 'buy_now';
  items: OrderItem[];
  couponCode?: string | undefined;
  couponDiscountAmount?: number | undefined;
}

export interface PreparedOnlinePaymentResponse {
  merchantOrderId: string;
  checkoutUrl: string;
  expiresAt: string | null;
  provider: 'phonepe';
  status: 'initiated' | 'pending';
  pricing: CheckoutPricingSummary;
  reused: boolean;
}

export interface CustomerPaymentStatusResponse {
  merchantOrderId: string;
  provider: 'phonepe';
  status: OnlinePaymentStatus;
  gatewayState?: string | undefined;
  gatewayTransactionId?: string | undefined;
  failureReason?: string | undefined;
  totalAmount: number;
  currency: 'INR';
  verifiedAt?: string | undefined;
  finalizedAt?: string | undefined;
  order?: Order | undefined;
}

export interface PhonePeCallbackAck {
  received: boolean;
  merchantOrderId: string;
  status: OnlinePaymentStatus;
}
