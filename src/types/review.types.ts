export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export interface ReviewImage {
  id: string;
  storagePath: string;
  mimeType: string;
  fileSizeBytes: number;
  sortOrder: number;
}

export interface ProductReview {
  id: string;
  productId: string;
  productName: string;
  customerName: string;
  orderNumber?: string | undefined;
  orderId?: string | undefined;
  orderItemId?: number | undefined;
  rating: number;
  reviewText: string;
  status: ReviewStatus;
  createdAt: string;
  moderatedAt?: string | undefined;
  moderationNote?: string | undefined;
  images: ReviewImage[];
  verifiedPurchase: boolean;
}

export interface ReviewSummary {
  averageRating: number;
  reviewCount: number;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
}
