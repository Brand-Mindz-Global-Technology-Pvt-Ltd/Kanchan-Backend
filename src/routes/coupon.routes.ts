import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../middleware/http.middleware.ts';
import * as controller from '../controllers/coupon.controller.ts';
export async function handleCouponRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const method = req.method?.toUpperCase(); const path = url.pathname;
  if (path === '/api/coupons/validate') { if (method !== 'POST') { sendJson(res, 405, { success: false, error: 'Method Not Allowed' }); return true; } await controller.validate(req, res); return true; }
  if (path === '/api/admin/coupons') { if (method === 'GET') await controller.list(req, res); else { sendJson(res, 405, { success: false, error: 'Method Not Allowed' }); } return true; }
  if (path === '/api/admin/coupons/create') { if (method === 'POST') await controller.create(req, res); else sendJson(res, 405, { success: false, error: 'Method Not Allowed' }); return true; }
  const match = path.match(/^\/api\/admin\/coupons\/([^/]+)$/); if (match) { if (method === 'PATCH') await controller.update(req, res, decodeURIComponent(match[1]!)); else if (method === 'DELETE') await controller.remove(req, res, decodeURIComponent(match[1]!)); else sendJson(res, 405, { success: false, error: 'Method Not Allowed' }); return true; }
  return false;
}
