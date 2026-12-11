import type { IncomingMessage, ServerResponse } from 'node:http';
import * as paymentController from '../controllers/payment.controller.ts';
import { sendJson } from '../middleware/http.middleware.ts';

export const handlePaymentRoutes = async (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> => {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method?.toUpperCase();

  // POST /api/payments/online/prepare
  if (pathname === '/api/payments/online/prepare') {
    if (method === 'POST') {
      await paymentController.prepareOnlinePayment(req, res);
      return true;
    }
    sendJson(res, 405, {
      success: false,
      error: `Method ${method} Not Allowed on /api/payments/online/prepare`,
    });
    return true;
  }

  // POST /api/payments/callback (PhonePe Server-to-Server Callback)
  if (pathname === '/api/payments/callback') {
    if (method === 'POST') {
      await paymentController.handlePhonePeCallback(req, res);
      return true;
    }
    sendJson(res, 405, {
      success: false,
      error: `Method ${method} Not Allowed on /api/payments/callback`,
    });
    return true;
  }

  // GET /api/payments/status/:merchantOrderId
  if (pathname.startsWith('/api/payments/status/')) {
    const subPath = pathname.slice('/api/payments/status/'.length);
    const parts = subPath.split('/');
    if (parts.length === 1 && parts[0]) {
      const merchantOrderId = decodeURIComponent(parts[0]);
      if (method === 'GET') {
        await paymentController.getPaymentStatus(req, res, merchantOrderId);
        return true;
      }
      sendJson(res, 405, {
        success: false,
        error: `Method ${method} Not Allowed on /api/payments/status/${merchantOrderId}`,
      });
      return true;
    }
  }

  return false;
};
