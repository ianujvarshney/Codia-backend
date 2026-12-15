'use strict';

const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');

function createPublicRouter({ sessionService, preAuthRateLimit }) {
  const router = express.Router();
  const rateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'public-ip' });

  router.get('/recaps/:shareToken', rateLimit, async (req, res, next) => {
    try {
      const recap = await sessionService.getPublicRecapByShareToken(req.params.shareToken);
      return res.json({ recap });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createPublicRouter,
};
