'use strict';

const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');

function createAuthRouter({ requireAuth, preAuthRateLimit }) {
  const router = express.Router();
  const ipRateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'auth-ip' });
  const authRateLimit = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: 'auth' });

  router.get('/session', ipRateLimit, requireAuth, authRateLimit, (req, res) => {
    res.json({
      authenticated: true,
      user: {
        userId: req.auth.userId,
        email: req.auth.email,
        dodoCustomerLinked: Boolean(req.user?.dodo_customer_id),
      },
    });
  });

  return router;
}

module.exports = {
  createAuthRouter,
};
