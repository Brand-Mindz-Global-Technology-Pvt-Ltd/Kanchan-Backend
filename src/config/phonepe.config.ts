import { StandardCheckoutClient, Env } from '@phonepe-pg/pg-sdk-node';

export type PhonePeEnvironment = 'SANDBOX' | 'PRODUCTION';

export interface PhonePeConfig {
  clientId: string;
  clientSecret: string;
  clientVersion: number;
  env: PhonePeEnvironment;
  redirectUrl: string;
  frontendUrl: string;
  callbackUsername: string;
  callbackPassword: string;
}

const DEFAULT_PHONEPE_TIMEOUT_MS = 15000;

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getPhonePeConfig(options: { requireCallbackAuth?: boolean } = {}): PhonePeConfig {
  const missing: string[] = [];

  const clientId = (process.env.PHONEPE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.PHONEPE_CLIENT_SECRET || '').trim();
  const rawVersion = (process.env.PHONEPE_CLIENT_VERSION || '1').trim();
  const rawEnv = (process.env.PHONEPE_ENV || 'SANDBOX').trim().toUpperCase();
  const callbackUsername = (process.env.PHONEPE_CALLBACK_USERNAME || '').trim();
  const callbackPassword = (process.env.PHONEPE_CALLBACK_PASSWORD || '').trim();
  const frontendUrl = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  const rawRedirectUrl = (process.env.PHONEPE_REDIRECT_URL || '').trim();

  if (!clientId) missing.push('PHONEPE_CLIENT_ID');
  if (!clientSecret) missing.push('PHONEPE_CLIENT_SECRET');

  const effectiveRedirectUrl =
    rawRedirectUrl || (frontendUrl ? `${frontendUrl}/payment` : '');

  if (!effectiveRedirectUrl) {
    missing.push('PHONEPE_REDIRECT_URL or FRONTEND_URL');
  }

  if (options.requireCallbackAuth) {
    if (!callbackUsername) missing.push('PHONEPE_CALLBACK_USERNAME');
    if (!callbackPassword) missing.push('PHONEPE_CALLBACK_PASSWORD');
  }

  if (missing.length > 0) {
    throw new Error(
      `PHONEPE_CONFIG_MISSING: PhonePe gateway configuration is incomplete. Missing environment variable(s): ${missing.join(', ')}.`
    );
  }

  const clientVersion = Number(rawVersion);
  if (!Number.isInteger(clientVersion) || clientVersion < 1) {
    throw new Error(
      'PHONEPE_CONFIG_INVALID: PHONEPE_CLIENT_VERSION must be a positive integer.'
    );
  }

  if (rawEnv !== 'SANDBOX' && rawEnv !== 'PRODUCTION') {
    throw new Error(
      "PHONEPE_CONFIG_INVALID: PHONEPE_ENV must be 'SANDBOX' or 'PRODUCTION'."
    );
  }

  if (!isValidHttpUrl(effectiveRedirectUrl)) {
    throw new Error(
      'PHONEPE_CONFIG_INVALID: PHONEPE_REDIRECT_URL / FRONTEND_URL must be a valid HTTP(S) URL.'
    );
  }

  return {
    clientId,
    clientSecret,
    clientVersion,
    env: rawEnv,
    redirectUrl: effectiveRedirectUrl,
    frontendUrl: frontendUrl || new URL(effectiveRedirectUrl).origin,
    callbackUsername,
    callbackPassword,
  };
}

export function buildPhonePeRedirectUrl(
  baseRedirectUrl: string,
  merchantOrderId: string
): string {
  const url = new URL(baseRedirectUrl);
  url.searchParams.set('merchantOrderId', merchantOrderId);
  return url.toString();
}

export function getStandardCheckoutClient(
  config: PhonePeConfig
): StandardCheckoutClient {
  const sdkEnv = config.env === 'PRODUCTION' ? Env.PRODUCTION : Env.SANDBOX;
  const shouldPublishEvents = config.env === 'PRODUCTION';
  return StandardCheckoutClient.getInstance(
    config.clientId,
    config.clientSecret,
    config.clientVersion,
    sdkEnv,
    shouldPublishEvents
  );
}

export async function withPhonePeTimeout<T>(
  promise: Promise<T>,
  operationName: string,
  timeoutMs: number = DEFAULT_PHONEPE_TIMEOUT_MS
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `PHONEPE_GATEWAY_TIMEOUT: PhonePe ${operationName} timed out after ${timeoutMs}ms.`
        )
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
