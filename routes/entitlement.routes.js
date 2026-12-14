'use strict';

const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');

function createEntitlementRouter({ requireAuth, entitlementService, preAuthRateLimit }) {
  const router = express.Router();
  const ipRateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'entitlements-ip' });
  const entitlementRateLimit = createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'entitlements' });
  const publicKeyRateLimit = createRateLimiter({ windowMs: 60_000, max: 120, keyPrefix: 'public-key' });

  router.get('/me', ipRateLimit, requireAuth, entitlementRateLimit, async (req, res, next) => {
    try {
      const issued = await entitlementService.issueEntitlementForUser(req.auth.userId);
      res.json(issued);
    } catch (err) {
      next(err);
    }
  });

  router.get('/public-key', publicKeyRateLimit, (_req, res) => {
    res.json(entitlementService.getPublicKeyMetadata());
  });

  return router;
}

module.exports = {
  createEntitlementRouter,
};
