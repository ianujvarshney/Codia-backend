'use strict';

function createSecurityMiddleware(config) {
  const allowedOriginSet = new Set(config.allowedOrigins || []);

  return function securityMiddleware(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (config.nodeEnv === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      if (allowedOriginSet.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      } else if (req.method === 'OPTIONS') {
        return res.status(403).json({
          error: {
            code: 'CORS_ORIGIN_DENIED',
            message: 'Origin is not allowed.',
          },
        });
      }
    }

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }

    return next();
  };
}

module.exports = {
  createSecurityMiddleware,
};
