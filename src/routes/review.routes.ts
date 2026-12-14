import type { IncomingMessage, ServerResponse } from 'node:http';
import * as reviewController from '../controllers/review.controller.ts';

export const handleReviewRoutes = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method?.toUpperCase();
  if (pathname === '/api/reviews/create') { if (method === 'POST') { await reviewController.create(req, res); return true; } return false; }
  if (pathname === '/api/reviews/my') { if (method === 'GET') { await reviewController.my(req, res); return true; } return false; }
  if (pathname.startsWith('/api/reviews/')) {
    const parts = pathname.slice('/api/reviews/'.length).split('/');
    if (parts.length === 3 && parts[1] === 'photos' && parts[0] && method === 'POST') { await reviewController.uploadPhoto(req, res, decodeURIComponent(parts[0]), url); return true; }
    if (parts.length === 3 && parts[1] === 'images' && parts[0] && parts[2] && (method === 'GET' || method === 'HEAD')) { await reviewController.serveImage(req, res, decodeURIComponent(parts[0]), decodeURIComponent(parts[2])); return true; }
  }
  return false;
};
