import type { Response, NextFunction, Request } from 'express';
import { CORS_ALLOWED_HEADERS } from '@cogitator-ai/server-shared';
import type { CorsConfig } from '../types.js';

function isOriginAllowed(origin: string, allowed: CorsConfig['origin']): boolean {
  if (typeof allowed === 'string') {
    return allowed === '*' || allowed === origin;
  }

  if (Array.isArray(allowed)) {
    return allowed.includes(origin);
  }

  if (typeof allowed === 'function') {
    return allowed(origin);
  }

  return false;
}

export function createCorsMiddleware(config: CorsConfig) {
  const {
    origin,
    credentials = origin !== '*',
    methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders = [...CORS_ALLOWED_HEADERS],
    exposedHeaders = [
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
    maxAge = 86400,
  } = config;

  return (req: Request, res: Response, next: NextFunction) => {
    const requestOrigin = req.headers.origin;
    let allowed = false;

    if (origin === '*' && !credentials) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      allowed = true;
    } else {
      res.setHeader('Vary', 'Origin');
      if (requestOrigin && (origin === '*' || isOriginAllowed(requestOrigin, origin))) {
        res.setHeader('Access-Control-Allow-Origin', requestOrigin);
        allowed = true;
      }
    }

    if (allowed && credentials) {
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }

    if (allowed && exposedHeaders.length > 0) {
      res.setHeader('Access-Control-Expose-Headers', exposedHeaders.join(', '));
    }

    if (req.method === 'OPTIONS') {
      if (allowed) {
        res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
        res.setHeader('Access-Control-Allow-Headers', allowedHeaders.join(', '));
        res.setHeader('Access-Control-Max-Age', maxAge.toString());
      }
      res.status(204).end();
      return;
    }

    next();
  };
}
