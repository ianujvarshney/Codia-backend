'use strict';

const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');
const { isValidUuid } = require('../services/billing/checkout-lock.service');
const { DashboardError } = require('../services/dashboard/history.service');
const { parseResumeBuffer } = require('../services/dashboard/resume-parser.service');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createDashboardRouter({ requireAuth, historyService, sessionService = null, contextService = null, preAuthRateLimit }) {
  const router = express.Router();
  const ipRateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'dashboard-ip' });
  const userRateLimit = createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'dashboard-user' });

  if (contextService) {
    // Allow larger base64 payloads strictly for PDF/DOCX resume text extraction
    router.post(
      '/context/extract-resume',
      ipRateLimit,
      requireAuth,
      userRateLimit,
      express.json({ limit: '15mb' }),
      async (req, res, next) => {
        try {
          if (!isPlainObject(req.body)) {
            throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
          }
          const rawB64 = typeof req.body.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';
          if (!rawB64) {
            throw new DashboardError('INVALID_PAYLOAD', 'dataBase64 is required.', 400);
          }
          const commaIdx = rawB64.indexOf(',');
          const pureBase64 = commaIdx !== -1 && rawB64.slice(0, commaIdx).includes('base64')
            ? rawB64.slice(commaIdx + 1)
            : rawB64;
          const buffer = Buffer.from(pureBase64, 'base64');
          const extracted = await parseResumeBuffer({
            buffer,
            fileName: req.body.fileName,
            mimeType: req.body.mimeType,
          });
          return res.json(extracted);
        } catch (err) {
          return next(err);
        }
      }
    );

    const handleUpsertContext = async (req, res, next) => {
      try {
        if (!isPlainObject(req.body)) {
          throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
        }
        const result = await contextService.upsertUserAiContext(req.auth.userId, req.body);
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    };

    // Allow up to 8mb JSON on /context upserts for optional <=5MB original resumeFileBase64
    router.put('/context', ipRateLimit, requireAuth, userRateLimit, express.json({ limit: '8mb' }), handleUpsertContext);
    router.patch('/context', ipRateLimit, requireAuth, userRateLimit, express.json({ limit: '8mb' }), handleUpsertContext);
  }

  router.use(express.json({ limit: '128kb' }));

  router.get('/overview', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      const overview = await historyService.getDashboardOverview(req.auth.userId, {
        user: req.user || { id: req.auth.userId, email: req.auth.email || null },
      });
      return res.json(overview);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/analytics', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      const analytics = await historyService.getDashboardAnalytics(req.auth.userId, req.query || {});
      return res.json(analytics);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/history', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      const result = await historyService.listHistory(req.auth.userId, req.query || {});
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/history/:requestId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      if (!isValidUuid(req.params.requestId)) {
        throw new DashboardError('INVALID_REQUEST_ID', 'History requestId must be a valid UUID.', 400);
      }
      const item = await historyService.getHistoryItem(req.auth.userId, req.params.requestId);
      return res.json({ item });
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/history/:requestId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      if (!isValidUuid(req.params.requestId)) {
        throw new DashboardError('INVALID_REQUEST_ID', 'History requestId must be a valid UUID.', 400);
      }
      if (!isPlainObject(req.body)) {
        throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
      }
      const item = await historyService.updateHistoryItem(req.auth.userId, req.params.requestId, {
        isStarred: req.body.isStarred,
      });
      return res.json({ item });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/history/:requestId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      if (!isValidUuid(req.params.requestId)) {
        throw new DashboardError('INVALID_REQUEST_ID', 'History requestId must be a valid UUID.', 400);
      }
      const result = await historyService.deleteHistoryItem(req.auth.userId, req.params.requestId);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/history', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      const result = await historyService.clearAllHistory(req.auth.userId);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/preferences', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
      }
      const result = await historyService.updatePreferences(req.auth.userId, {
        saveHistoryContent: req.body.saveHistoryContent,
      });
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/offers/redeem', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
      }
      const result = await historyService.redeemOffer(req.auth.userId, {
        code: req.body.code,
      });
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  if (sessionService) {
    router.get('/sessions', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        const result = await sessionService.listSessions(req.auth.userId, req.query || {});
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });

    router.get('/sessions/:sessionId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        if (!isValidUuid(req.params.sessionId)) {
          throw new DashboardError('INVALID_SESSION_ID', 'sessionId must be a valid UUID.', 400);
        }
        const detail = await sessionService.getSessionDetail(req.auth.userId, req.params.sessionId);
        return res.json(detail);
      } catch (err) {
        return next(err);
      }
    });

    router.patch('/sessions/:sessionId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        if (!isValidUuid(req.params.sessionId)) {
          throw new DashboardError('INVALID_SESSION_ID', 'sessionId must be a valid UUID.', 400);
        }
        if (!isPlainObject(req.body)) {
          throw new DashboardError('INVALID_PAYLOAD', 'Request body must be a JSON object.', 400);
        }
        const result = await sessionService.updateSession(req.auth.userId, req.params.sessionId, {
          title: req.body.title,
          isShared: req.body.isShared,
        });
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });

    router.post('/sessions/:sessionId/recap', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        if (!isValidUuid(req.params.sessionId)) {
          throw new DashboardError('INVALID_SESSION_ID', 'sessionId must be a valid UUID.', 400);
        }
        const body = isPlainObject(req.body) ? req.body : {};
        const result = await sessionService.generateSessionRecap(req.auth.userId, req.params.sessionId, {
          provider: body.provider,
        });
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });

    router.delete('/sessions/:sessionId', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        if (!isValidUuid(req.params.sessionId)) {
          throw new DashboardError('INVALID_SESSION_ID', 'sessionId must be a valid UUID.', 400);
        }
        const deleteItems = String(req.query?.deleteItems || '').toLowerCase() === 'true';
        const result = await sessionService.deleteSession(req.auth.userId, req.params.sessionId, { deleteItems });
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });
  }

  if (contextService) {
    router.get('/context', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        const result = await contextService.getUserAiContext(req.auth.userId);
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });

    router.get('/context/download-resume', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        const { buffer, fileName, mimeType } = await contextService.getDownloadableResume(req.auth.userId);
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.setHeader('Content-Length', String(buffer.length));
        return res.status(200).send(buffer);
      } catch (err) {
        return next(err);
      }
    });

    router.delete('/context', ipRateLimit, requireAuth, userRateLimit, async (req, res, next) => {
      try {
        const result = await contextService.clearUserAiContext(req.auth.userId);
        return res.json(result);
      } catch (err) {
        return next(err);
      }
    });
  }

  return router;
}

module.exports = {
  createDashboardRouter,
};
