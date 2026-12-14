'use strict';

const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');

function createWebhookRouter({ webhookService }) {
  const router = express.Router();
  const webhookRateLimit = createRateLimiter({ windowMs: 60_000, max: 120, keyPrefix: 'webhook' });

  router.post(
    '/dodo',
    webhookRateLimit,
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req, res, next) => {
      try {
        const result = await webhookService.processRawWebhook({
          rawBody: req.body,
          headers: req.headers,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = {
  createWebhookRouter,
};
