import type { CustomerAddress } from './address.types.ts';
import type { Order } from './order.types.ts';

export type AuthProvider = 'local' | 'google' | 'both';

export interface SafeCustomer {
  id: string;
  fullName: string;
  email: string;
  authProvider?: AuthProvider | undefined;
  emailVerified?: boolean | undefined;
  mobileNumber?: string | undefined;
  gender?: string | undefined;
  address?: string | undefined;
  createdAt: string;
}

export interface AdminCustomer extends SafeCustomer {
  totalOrders: number;
  totalSpent: number;
}

export interface AdminCustomerDetails extends SafeCustomer {
  totalOrders: number;
  totalSpent: number;
  addresses: CustomerAddress[];
  orders: Order[];
}

export interface CustomerRecord extends SafeCustomer {
  passwordHash: string | null; // "salt:hash" or null for Google-only accounts - never exposed in responses
  googleSub?: string | undefined; // Google unique subject ('sub') identifier - never exposed in responses
}

export interface AuthSession {
  token: string;
  customerId: string;
  createdAt: string;
  expiresAt: string;
}

export type RegisterCustomerInput = {
  fullName: string;
  email: string;
  password: string;
  confirmPassword?: string | undefined;
  mobileNumber?: string | undefined;
  gender?: string | undefined;
  address?: string | undefined;
};

export type LoginCustomerInput = {
  email: string;
  password: string;
};

export type GoogleAuthInput = {
  credential?: string | undefined;
  idToken?: string | undefined;
};

export interface VerifiedGoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

export type UpdateCustomerProfileInput = {
  fullName?: string | undefined;
  email?: string | undefined;
  mobileNumber?: string | undefined;
  gender?: string | undefined;
  address?: string | undefined;
};

export interface AuthResponseData {
  token: string;
  customer: SafeCustomer;
}

export type RequestRegistrationOtpInput = {
  fullName: string;
  email: string;
  password: string;
  confirmPassword?: string | undefined;
  mobileNumber?: string | undefined;
  gender?: string | undefined;
  address?: string | undefined;
};

export type VerifyRegistrationOtpInput = {
  email: string;
  otp: string;
};

export type RequestPasswordResetOtpInput = {
  email: string;
};

export type VerifyPasswordResetOtpInput = {
  email: string;
  otp: string;
};

export type ResetPasswordWithTokenInput = {
  email: string;
  resetToken: string;
  newPassword: string;
  confirmNewPassword?: string | undefined;
};
