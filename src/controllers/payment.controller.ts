import type { IncomingMessage, ServerResponse } from 'node:http';
import * as paymentService from '../services/payment.service.ts';
import * as customerService from '../services/customer.service.ts';
import type { SafeCustomer } from '../types/customer.types.ts';
import type { PrepareOnlinePaymentInput } from '../types/payment.types.ts';
import {
  sendJson,
  parseJsonBody,
  readRawBody,
  PayloadTooLargeError,
} from '../middleware/http.middleware.ts';

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7).trim();
}

async function authenticateRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<SafeCustomer | null> {
  const token = extractBearerToken(req);
  if (!token) {
    sendJson(res, 401, {
      success: false,
      message: 'Unauthorized',
      error: 'Unauthorized: Invalid, missing, or expired session token',
    });
    return null;
  }

  const customer = await customerService.verifySessionToken(token);
  if (!customer) {
    sendJson(res, 401, {
      success: false,
      message: 'Unauthorized',
      error: 'Unauthorized: Invalid, missing, or expired session token',
    });
    return null;
  }

  return customer;
}

function handlePaymentError(
  res: ServerResponse,
  error: unknown,
  fallbackMessage: string
): void {
  if (error instanceof PayloadTooLargeError) {
    sendJson(res, 413, {
      success: false,
      error: error.message,
      message: error.message,
    });
    return;
  }

  const message = error instanceof Error ? error.message : 'Unknown error';

  if (message.startsWith('MIGRATION_REQUIRED')) {
    sendJson(res, 501, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (
    message.startsWith('PHONEPE_CONFIG_MISSING') ||
    message.startsWith('PHONEPE_CONFIG_INVALID')
  ) {
    sendJson(res, 503, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('PHONEPE_GATEWAY_TIMEOUT')) {
    sendJson(res, 504, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('PHONEPE_GATEWAY_ERROR')) {
    sendJson(res, 502, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('FORBIDDEN_PAYMENT_ACCESS')) {
    sendJson(res, 403, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (message.startsWith('INVALID_PAYMENT_CALLBACK')) {
    sendJson(res, 401, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (
    message.startsWith('PRODUCT_NOT_FOUND') ||
    message.startsWith('PAYMENT_NOT_FOUND')
  ) {
    sendJson(res, 404, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (
    message.startsWith('DUPLICATE_PAYMENT_REQUEST') ||
    message.startsWith('IDEMPOTENCY_KEY_CONFLICT') ||
    message.startsWith('INSUFFICIENT_STOCK_AFTER_PAYMENT')
  ) {
    sendJson(res, 409, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  if (
    message.startsWith('EMPTY_CART') ||
    message.startsWith('DELIVERY_ADDRESS_NOT_FOUND') ||
    message.startsWith('OUT_OF_STOCK') ||
    message.startsWith('INSUFFICIENT_STOCK') ||
    message.startsWith('MINIMUM_PAYMENT_AMOUNT') ||
    message.startsWith('PAYMENT_AMOUNT_MISMATCH') ||
    message.startsWith('PAYMENT_VERIFICATION_MISMATCH') ||
    message.startsWith('Validation failed') ||
    message === 'Invalid JSON format'
  ) {
    sendJson(res, 400, {
      success: false,
      error: message,
      message: message.replace(/^[A-Z_]+:\s*/, ''),
    });
    return;
  }

  console.error(fallbackMessage, error);
  sendJson(res, 500, {
    success: false,
    error: fallbackMessage,
  });
}

export const prepareOnlinePayment = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const customer = await authenticateRequest(req, res);
    if (!customer) return;

    const body = await parseJsonBody<PrepareOnlinePaymentInput>(req, res);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    const headerKey = req.headers['idempotency-key'];
    const rawHeaderKey = Array.isArray(headerKey) ? headerKey[0] : headerKey;
    const idempotencyKey =
      typeof rawHeaderKey === 'string' && rawHeaderKey.trim()
        ? rawHeaderKey.trim()
        : body.idempotencyKey;

    const prepared = await paymentService.prepareOnlinePayment(customer, {
      ...body,
      idempotencyKey,
    });

    sendJson(res, 200, {
      success: true,
      data: prepared,
    });
  } catch (error) {
    handlePaymentError(res, error, 'Internal server error while preparing online payment');
  }
};

export const handlePhonePeCallback = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const rawBody = await readRawBody(req, res);
    const authHeaderRaw = req.headers['authorization'];
    const authHeader = Array.isArray(authHeaderRaw)
      ? authHeaderRaw[0]
      : authHeaderRaw;

    const ack = await paymentService.handlePhonePeCallback(authHeader, rawBody);

    sendJson(res, 200, {
      success: true,
      data: ack,
    });
  } catch (error) {
    handlePaymentError(res, error, 'Internal server error while processing PhonePe callback');
  }
};

export const getPaymentStatus = async (
  req: IncomingMessage,
  res: ServerResponse,
  merchantOrderId: string
): Promise<void> => {
  try {
    const customer = await authenticateRequest(req, res);
    if (!customer) return;

    const statusData = await paymentService.getPaymentStatus(
      customer,
      merchantOrderId
    );

    sendJson(res, 200, {
      success: true,
      data: statusData,
    });
  } catch (error) {
    handlePaymentError(res, error, 'Internal server error while checking payment status');
  }
};
