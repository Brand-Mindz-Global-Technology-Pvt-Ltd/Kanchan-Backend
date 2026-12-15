export type VariantType = 'None' | 'Size' | 'Weight' | 'Volume';

export interface ProductVariant {
  id: string;
  productId: string;
  label: string;
  price: number;
  originalPrice?: number | undefined;
  stock: number;
  sortOrder: number;
}

export type ProductVariantInput = {
  id?: string | undefined;
  label: string;
  price: number;
  originalPrice?: number | undefined;
  stock: number;
};

export interface Product {
  id: string;
  name: string;
  subtitle: string;
  badge?: string | undefined;
  badgeBg?: string | undefined;
  originalPrice: string;
  price: string;
  priceNumeric: number;
  rating: number;
  reviewCount?: number;
  image: string;
  images?: string[] | undefined;
  category: string;
  light: string;
  stock: number;
  variantType: VariantType;
  variants: ProductVariant[];
  description: string;
}

export type CreateProductInput = {
  name: string;
  subtitle?: string;
  badge?: string | undefined;
  badgeBg?: string | undefined;
  originalPrice?: string;
  price: string;
  priceNumeric?: number;
  rating?: number;
  image?: string;
  images?: string[] | undefined;
  category: string;
  light?: string;
  stock?: number;
  variantType?: VariantType;
  variants?: ProductVariantInput[];
  description?: string;
};

export type UpdateProductInput = Partial<CreateProductInput>;

export const PRODUCT_CATEGORIES = [
  'Tropical', 'Low Light', 'Air Purifying', 'Flowering', 'Succulents', 'Outdoor',
] as const;

export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];