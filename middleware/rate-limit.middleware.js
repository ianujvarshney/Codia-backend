'use strict';

/**
 * Fixed-window rate limiter keyed by authenticated `req.auth.userId` when
 * mounted after `requireAuth`, or by Express-resolved `req.ip` for public routes.
 *
 * NOTE (Deployment Limitation): Store buckets are process-local in memory.
 * For horizontal multi-instance deployments, replace with a shared distributed
 * store (e.g. Redis) so limits are enforced consistently across instances.
 */
function createRateLimiter({
  windowMs = 60_000,
  max = 30,
  keyPrefix = 'rl',
  nowFn = () => Date.now(),
} = {}) {
  const buckets = new Map();

  return function rateLimitMiddleware(req, res, next) {
    const now = nowFn();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const userKey = req.auth?.userId ? `u:${req.auth.userId}` : `ip:${ip}`;
    const key = `${keyPrefix}:${userKey}`;

    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;

    if (buckets.size > 10000) {
      for (const [k, entry] of buckets.entries()) {
        if (now >= entry.resetAt) buckets.delete(k);
      }
    }

    if (bucket.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please wait before retrying.',
        },
      });
    }

    return next();
  };
}

module.exports = {
  createRateLimiter,
};
