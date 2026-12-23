import type { IncomingMessage, ServerResponse } from 'node:http';
import { authenticateAdminRequest } from './admin.controller.ts';
import { sendJson } from '../middleware/http.middleware.ts';
import { pool } from '../config/db.ts';
import { listUnresolvedPaymentReconciliations } from '../services/payment.reconciliation.service.ts';
import { COUPON_FEATURE_ENABLED } from '../config/features.ts';

export async function listUnresolved(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!COUPON_FEATURE_ENABLED) {
    sendJson(res, 503, { success: false, code: 'COUPON_FEATURE_UNAVAILABLE', error: 'Coupon Management is not enabled on this server.' });
    return;
  }
  if (!authenticateAdminRequest(req, res)) return;
  try {
    sendJson(res, 200, { success: true, data: await listUnresolvedPaymentReconciliations(pool) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load payment reconciliations';
    sendJson(res, message.startsWith('MIGRATION_REQUIRED') ? 503 : 500, { success: false, error: message });
  }
}
