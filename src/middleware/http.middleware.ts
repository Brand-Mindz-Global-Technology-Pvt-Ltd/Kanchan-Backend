import type { IncomingMessage, ServerResponse } from 'node:http';

export const MAX_BODY_SIZE = 1024 * 1024; // 1 MB = 1,048,576 bytes

export class PayloadTooLargeError extends Error {
  readonly statusCode: number = 413;
  constructor(message = 'Payload Too Large: Request body exceeds the 1MB limit') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

const CORS_ALLOWLIST = new Set([
  'http://localhost:3000',
  'http://localhost:5173',
  'https://organicterracegarden.com',
]);

export function getCorsOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  if (CORS_ALLOWLIST.has(origin)) return origin;
  const configuredFrontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  return configuredFrontendUrl === origin ? origin : undefined;
}

export const setCorsHeaders = (res: ServerResponse, origin?: string): void => {
  const allowedOrigin = getCorsOrigin(origin);
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key');
};

export const sendJson = (res: ServerResponse, statusCode: number, data: unknown): void => {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
};

export const readRawBody = async (
  req: IncomingMessage,
  res?: ServerResponse
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const response = res || (req as unknown as { res?: ServerResponse }).res;
    let bytesReceived = 0;
    let isOversized = false;
    let body = '';

    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (!Number.isNaN(contentLength) && contentLength > MAX_BODY_SIZE) {
        isOversized = true;
        const error = new PayloadTooLargeError(
          `Payload Too Large: Request body size (${contentLength} bytes) exceeds the 1MB limit`
        );

        req.on('data', () => {});
        req.resume();

        if (response && !response.headersSent && !response.writableEnded) {
          sendJson(response, 413, {
            success: false,
            error: error.message,
            message: error.message,
          });
        }

        reject(error);
        return;
      }
    }

    req.on('data', (chunk: Buffer) => {
      if (isOversized) return;

      bytesReceived += chunk.length;
      if (bytesReceived > MAX_BODY_SIZE) {
        isOversized = true;
        body = '';

        req.removeAllListeners('data');
        req.on('data', () => {});
        req.resume();

        const error = new PayloadTooLargeError(
          `Payload Too Large: Request body exceeds the 1MB limit (${bytesReceived} bytes received)`
        );

        if (response && !response.headersSent && !response.writableEnded) {
          sendJson(response, 413, {
            success: false,
            error: error.message,
            message: error.message,
          });
        }

        reject(error);
        return;
      }

      body += chunk.toString('utf8');
    });

    req.on('end', () => {
      if (isOversized) return;
      resolve(body);
    });

    req.on('error', (err: Error) => {
      if (isOversized) return;
      reject(err);
    });
  });
};

export const parseJsonBody = async <T = unknown>(
  req: IncomingMessage,
  res?: ServerResponse
): Promise<T | null> => {
  const rawBody = await readRawBody(req, res);
  if (!rawBody.trim()) {
    return null;
  }
  try {
    return JSON.parse(rawBody) as T;
  } catch {
    throw new Error('Invalid JSON format');
  }
};

