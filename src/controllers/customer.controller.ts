import type { IncomingMessage, ServerResponse } from 'node:http';
import * as customerService from '../services/customer.service.ts';
import type {
  RequestRegistrationOtpInput,
  VerifyRegistrationOtpInput,
  LoginCustomerInput,
  GoogleAuthInput,
  RequestPasswordResetOtpInput,
  VerifyPasswordResetOtpInput,
  ResetPasswordWithTokenInput,
  UpdateCustomerProfileInput,
  SafeCustomer,
} from '../types/customer.types.ts';
import { sendJson, parseJsonBody } from '../middleware/http.middleware.ts';
import { consumeAuthRateLimit, type AuthRateLimitAction } from '../services/rate-limit.service.ts';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function getRequestIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]?.trim() || 'unknown';
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function enforceAuthRateLimit(
  req: IncomingMessage,
  res: ServerResponse,
  action: AuthRateLimitAction,
  email: string
): Promise<boolean> {
  const result = await consumeAuthRateLimit({ action, email, ip: getRequestIp(req) });
  if (result.allowed) return true;
  res.setHeader('Retry-After', String(result.retryAfterSeconds));
  sendJson(res, 429, {
    success: false,
    code: 'AUTH_RATE_LIMITED',
    error: 'Too many verification requests. Please try again later.',
  });
  return false;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7).trim();
}

async function authenticateRequest(req: IncomingMessage): Promise<SafeCustomer | null> {
  const token = extractBearerToken(req);
  if (!token) {
    return null;
  }
  const customer = await customerService.verifySessionToken(token);
  return customer ?? null;
}

export const register = async (
  _req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  // Enforce registration Email OTP verification — direct unverified registration is disabled
  sendJson(res, 403, {
    success: false,
    code: 'EMAIL_OTP_REQUIRED',
    error:
      'EMAIL_OTP_REQUIRED: Email OTP verification is required before creating an account. Please request and verify an OTP first.',
  });
};

function handleOtpOrEmailError(res: ServerResponse, error: unknown, fallbackMessage: string): void {
  const err = error as { message?: string; code?: string };
  const message = err?.message || fallbackMessage;

  if (message.startsWith('MIGRATION_REQUIRED')) {
    sendJson(res, 501, {
      success: false,
      code: 'MIGRATION_REQUIRED',
      error: message.replace(/^MIGRATION_REQUIRED:\s*/, ''),
    });
    return;
  }

  if (
    message.startsWith('EMAIL_CONFIG_MISSING') ||
    message.startsWith('EMAIL_CONFIG_INVALID') ||
    message.startsWith('OTP_CONFIG_MISSING') ||
    message.startsWith('OTP_CONFIG_INVALID')
  ) {
    sendJson(res, 503, {
      success: false,
      code: 'EMAIL_SERVICE_UNAVAILABLE',
      error: 'Verification email service is currently unavailable. Please contact support.',
    });
    return;
  }

  if (
    message.startsWith('EMAIL_DELIVERY_FAILED') ||
    message.startsWith('EMAIL_AUTH_UNSUPPORTED')
  ) {
    sendJson(res, 502, {
      success: false,
      code: 'EMAIL_DELIVERY_FAILED',
      error: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('OTP_COOLDOWN_ACTIVE:')) {
    const parts = message.split(':');
    const retryAfterSeconds = Math.max(1, Number(parts[1]) || 60);
    const cleanMsg = parts.slice(2).join(':').trim() || `Please wait ${retryAfterSeconds} seconds before requesting another code.`;
    res.setHeader('Retry-After', String(retryAfterSeconds));
    sendJson(res, 429, {
      success: false,
      code: 'OTP_COOLDOWN_ACTIVE',
      retryAfterSeconds,
      error: cleanMsg,
    });
    return;
  }

  if (message.startsWith('OTP_MAX_ATTEMPTS_EXCEEDED')) {
    sendJson(res, 429, {
      success: false,
      code: 'OTP_MAX_ATTEMPTS_EXCEEDED',
      error: message.replace(/^OTP_MAX_ATTEMPTS_EXCEEDED:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('OTP_REQUEST_BUSY')) {
    sendJson(res, 429, {
      success: false,
      code: 'OTP_REQUEST_BUSY',
      error: message.replace(/^OTP_REQUEST_BUSY:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('OTP_INVALID:')) {
    const parts = message.split(':');
    const remainingAttempts = Number(parts[1]);
    const cleanMsg = parts.slice(2).join(':').trim() || 'Incorrect verification code.';
    sendJson(res, 400, {
      success: false,
      code: 'OTP_INVALID',
      ...(Number.isFinite(remainingAttempts) ? { remainingAttempts } : {}),
      error: cleanMsg,
    });
    return;
  }

  if (
    message.startsWith('OTP_EXPIRED') ||
    message.startsWith('OTP_NOT_FOUND') ||
    message.startsWith('RESET_TOKEN_INVALID') ||
    message.startsWith('RESET_TOKEN_EXPIRED') ||
    message.startsWith('REGISTRATION_PAYLOAD_MISSING')
  ) {
    const code = message.split(':')[0] || 'OTP_ERROR';
    sendJson(res, 400, {
      success: false,
      code,
      error: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('EMAIL_ALREADY_EXISTS') || err?.code === 'ER_DUP_ENTRY') {
    sendJson(res, 409, {
      success: false,
      code: 'EMAIL_ALREADY_EXISTS',
      error: 'An account with this email address already exists',
    });
    return;
  }

  if (message.startsWith('Validation failed')) {
    sendJson(res, 400, {
      success: false,
      code: 'VALIDATION_ERROR',
      error: message,
    });
    return;
  }

  console.error(fallbackMessage, error);
  sendJson(res, 500, {
    success: false,
    error: fallbackMessage,
  });
}

export const requestRegistrationOtp = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<RequestRegistrationOtpInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, error: 'Invalid or empty JSON request body' });
      return;
    }

    if (!body.fullName || typeof body.fullName !== 'string' || !body.fullName.trim()) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'fullName' is required and must be a non-empty string",
      });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !body.email.trim()) {
      sendJson(res, 400, { success: false, error: "Validation failed: 'email' is required" });
      return;
    }

    const trimmedEmail = body.email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    if (!body.password || typeof body.password !== 'string') {
      sendJson(res, 400, { success: false, error: "Validation failed: 'password' is required" });
      return;
    }

    if (body.password.length < 6) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'password' must be at least 6 characters long",
      });
      return;
    }

    if (body.confirmPassword !== body.password) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'password' and 'confirmPassword' do not match",
      });
      return;
    }

    if (!(await enforceAuthRateLimit(req, res, 'otp_request', trimmedEmail))) return;

    const data = await customerService.requestRegistrationOtp({
      fullName: body.fullName,
      email: trimmedEmail,
      password: body.password,
      confirmPassword: body.confirmPassword,
      mobileNumber: body.mobileNumber,
      gender: body.gender,
      address: body.address,
    });

    sendJson(res, 200, {
      success: true,
      message: 'A 6-digit verification code has been sent to your email address.',
      data,
    });
  } catch (error) {
    handleOtpOrEmailError(res, error, 'Failed to send registration verification code');
  }
};

export const verifyRegistrationOtp = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<VerifyRegistrationOtpInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, error: 'Invalid or empty JSON request body' });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !EMAIL_REGEX.test(body.email.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    if (!body.otp || typeof body.otp !== 'string' || !/^\d{6}$/.test(body.otp.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'otp' must be a 6-digit verification code",
      });
      return;
    }

    if (!(await enforceAuthRateLimit(req, res, 'otp_verify', body.email.trim().toLowerCase()))) return;

    const authData = await customerService.verifyRegistrationOtpAndCreateCustomer({
      email: body.email.trim().toLowerCase(),
      otp: body.otp.trim(),
    });

    sendJson(res, 201, {
      success: true,
      message: 'Email verified and customer registered successfully',
      data: authData,
    });
  } catch (error) {
    handleOtpOrEmailError(res, error, 'Failed to verify registration code');
  }
};

export const requestPasswordResetOtp = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<RequestPasswordResetOtpInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, error: 'Invalid or empty JSON request body' });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !EMAIL_REGEX.test(body.email.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    const normalizedEmail = body.email.trim().toLowerCase();
    if (!(await enforceAuthRateLimit(req, res, 'otp_request', normalizedEmail))) return;

    const data = await customerService.requestPasswordResetOtp(normalizedEmail);

    sendJson(res, 200, {
      success: true,
      message:
        'If an account is registered with that email address, a 6-digit verification code has been sent.',
      data,
    });
  } catch (error) {
    handleOtpOrEmailError(res, error, 'Failed to process forgot-password request');
  }
};

export const verifyPasswordResetOtp = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<VerifyPasswordResetOtpInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, error: 'Invalid or empty JSON request body' });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !EMAIL_REGEX.test(body.email.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    if (!body.otp || typeof body.otp !== 'string' || !/^\d{6}$/.test(body.otp.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'otp' must be a 6-digit verification code",
      });
      return;
    }

    if (!(await enforceAuthRateLimit(req, res, 'otp_verify', body.email.trim().toLowerCase()))) return;

    const data = await customerService.verifyPasswordResetOtp({
      email: body.email.trim().toLowerCase(),
      otp: body.otp.trim(),
    });

    sendJson(res, 200, {
      success: true,
      message: 'Verification code confirmed. You may now set your new password.',
      data,
    });
  } catch (error) {
    handleOtpOrEmailError(res, error, 'Failed to verify password reset code');
  }
};

export const resetPasswordWithOtp = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<ResetPasswordWithTokenInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, error: 'Invalid or empty JSON request body' });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !EMAIL_REGEX.test(body.email.trim())) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    if (!body.resetToken || typeof body.resetToken !== 'string' || !body.resetToken.trim()) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'resetToken' is required",
      });
      return;
    }

    if (!body.newPassword || typeof body.newPassword !== 'string') {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'newPassword' is required",
      });
      return;
    }

    if (body.newPassword.length < 6) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'newPassword' must be at least 6 characters long",
      });
      return;
    }

    if (body.confirmNewPassword !== body.newPassword) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'newPassword' and 'confirmNewPassword' do not match",
      });
      return;
    }

    if (!(await enforceAuthRateLimit(req, res, 'password_reset', body.email.trim().toLowerCase()))) return;

    await customerService.resetPasswordWithVerifiedToken({
      email: body.email.trim().toLowerCase(),
      resetToken: body.resetToken.trim(),
      newPassword: body.newPassword,
    });

    sendJson(res, 200, {
      success: true,
      message: 'Password reset successful. Please sign in with your new password.',
    });
  } catch (error) {
    handleOtpOrEmailError(res, error, 'Failed to reset password');
  }
};

export const login = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<LoginCustomerInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    if (!body.email || typeof body.email !== 'string' || !body.email.trim()) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' is required",
      });
      return;
    }

    const trimmedEmail = body.email.trim();
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'email' must be a valid email address format",
      });
      return;
    }

    if (!body.password || typeof body.password !== 'string') {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'password' is required",
      });
      return;
    }

    const authData = await customerService.loginCustomer({
      email: trimmedEmail,
      password: body.password,
    });

    sendJson(res, 200, {
      success: true,
      message: 'Login successful',
      data: authData,
    });
  } catch (error: unknown) {
    const err = error as { message?: string };
    const message = err?.message || 'Unknown error';
    if (message.startsWith('INVALID_CREDENTIALS')) {
      sendJson(res, 401, { success: false, error: 'Invalid email or password' });
      return;
    }
    sendJson(res, 400, { success: false, error: message });
  }
};

export const googleAuth = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const authenticationStartedAt = Date.now();
  console.info('[GoogleAuth] request received');
  try {
    const body = await parseJsonBody<GoogleAuthInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    const rawToken =
      typeof body.credential === 'string' && body.credential.trim()
        ? body.credential.trim()
        : typeof body.idToken === 'string' && body.idToken.trim()
        ? body.idToken.trim()
        : '';

    if (!rawToken) {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'credential' (Google ID token) is required",
      });
      return;
    }

    const authData = await customerService.loginWithGoogle(rawToken);

    sendJson(res, 200, {
      success: true,
      message: 'Google sign-in successful',
      data: authData,
    });
  } catch (error: unknown) {
    const err = error as { message?: string };
    const message = err?.message || 'Google authentication failed';

    if (message.startsWith('GOOGLE_AUTH_NOT_CONFIGURED')) {
      sendJson(res, 503, {
        success: false,
        error: 'Google sign-in is not configured on the server',
      });
      return;
    }

    if (message.startsWith('GOOGLE_AUTH_MIGRATION_REQUIRED')) {
      sendJson(res, 503, {
        success: false,
        error: 'Google sign-in is unavailable until the database migration is applied',
      });
      return;
    }

    if (message.startsWith('INVALID_GOOGLE_TOKEN')) {
      sendJson(res, 401, {
        success: false,
        error: 'Invalid or expired Google ID token',
      });
      return;
    }

    if (message.startsWith('GOOGLE_EMAIL_NOT_VERIFIED')) {
      sendJson(res, 403, {
        success: false,
        error: 'Google account email must be verified before signing in',
      });
      return;
    }

    if (message.startsWith('GOOGLE_ACCOUNT_CONFLICT')) {
      sendJson(res, 409, {
        success: false,
        error: message.replace(/^GOOGLE_ACCOUNT_CONFLICT:\s*/, ''),
      });
      return;
    }

    sendJson(res, 400, { success: false, error: message });
  } finally {
    console.info(
      `[GoogleAuth] total authentication duration ${Date.now() - authenticationStartedAt}ms`
    );
  }
};

export const getProfile = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const customer = await authenticateRequest(req);
    if (!customer) {
      sendJson(res, 401, {
        success: false,
        error: 'Unauthorized: Invalid, missing, or expired session token',
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      data: customer,
    });
  } catch (error: unknown) {
    const err = error as { message?: string };
    const message = err?.message || 'Unknown error';
    sendJson(res, 500, { success: false, error: message });
  }
};

export const updateProfile = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const customer = await authenticateRequest(req);
    if (!customer) {
      sendJson(res, 401, {
        success: false,
        error: 'Unauthorized: Invalid, missing, or expired session token',
      });
      return;
    }

    const body = await parseJsonBody<UpdateCustomerProfileInput>(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    // Validate submitted fields
    if (body.fullName !== undefined) {
      if (typeof body.fullName !== 'string' || !body.fullName.trim()) {
        sendJson(res, 400, {
          success: false,
          error: "Validation failed: 'fullName' must be a non-empty string",
        });
        return;
      }
    }

    if (body.email !== undefined) {
      if (typeof body.email !== 'string' || !body.email.trim()) {
        sendJson(res, 400, {
          success: false,
          error: "Validation failed: 'email' must be a non-empty string",
        });
        return;
      }
      if (!EMAIL_REGEX.test(body.email.trim())) {
        sendJson(res, 400, {
          success: false,
          error: "Validation failed: 'email' must be a valid email address format",
        });
        return;
      }
    }

    if (body.mobileNumber !== undefined && typeof body.mobileNumber !== 'string') {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'mobileNumber' must be a string",
      });
      return;
    }

    if (body.gender !== undefined && typeof body.gender !== 'string') {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'gender' must be a string",
      });
      return;
    }

    if (body.address !== undefined && typeof body.address !== 'string') {
      sendJson(res, 400, {
        success: false,
        error: "Validation failed: 'address' must be a string",
      });
      return;
    }

    const updatedCustomer = await customerService.updateCustomerProfile(customer.id, body);

    sendJson(res, 200, {
      success: true,
      message: 'Profile updated successfully',
      data: updatedCustomer,
    });
  } catch (error: unknown) {
    const err = error as { message?: string; code?: string };
    const message = err?.message || 'Unknown error';
    if (message.startsWith('EMAIL_ALREADY_EXISTS') || err?.code === 'ER_DUP_ENTRY') {
      sendJson(res, 400, {
        success: false,
        error: message.startsWith('EMAIL_ALREADY_EXISTS')
          ? message
          : 'EMAIL_ALREADY_EXISTS: Email is already registered to another account',
      });
      return;
    }
    sendJson(res, 400, { success: false, error: message });
  }
};

export const logout = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, {
        success: false,
        message: 'Unauthorized',
      });
      return;
    }

    const customer = await customerService.verifySessionToken(token);
    if (!customer) {
      sendJson(res, 401, {
        success: false,
        message: 'Unauthorized',
      });
      return;
    }

    const loggedOut = await customerService.logoutCustomer(token);
    if (!loggedOut) {
      sendJson(res, 401, {
        success: false,
        message: 'Unauthorized',
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      message: 'Logged out successfully',
    });
  } catch {
    sendJson(res, 500, {
      success: false,
      message: 'Internal server error',
    });
  }
};
