'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');
const { isValidUuid } = require('../services/billing/checkout-lock.service');
const { extractQuestionText } = require('../services/dashboard/history.service');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createAiRouter({
  requireAuth,
  quotaService,
  aiProviderService,
  historyService = null,
  contextService = null,
  preAuthRateLimit,
  logger = null,
}) {
  const router = express.Router();
  const ipRateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'ai-ip' });
  const aiRateLimit = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: 'ai-user' });

  router.use(express.json({ limit: '6mb' }));

  router.get('/quota', ipRateLimit, requireAuth, aiRateLimit, async (req, res, next) => {
    try {
      const quota = await quotaService.getQuotaSummary(req.auth.userId);
      res.json(quota);
    } catch (err) {
      next(err);
    }
  });

  router.post('/chat', ipRateLimit, requireAuth, aiRateLimit, async (req, res, next) => {
    let reservedRequestId = null;
    try {
      const body = req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          error: { code: 'INVALID_AI_PAYLOAD', message: 'Request body must be a JSON object.' },
        });
      }

      const rawProvider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : 'gemini';
      if (rawProvider !== 'gemini' && rawProvider !== 'claude') {
        return res.status(400).json({
          error: { code: 'INVALID_AI_PAYLOAD', message: 'Unsupported AI provider requested.' },
        });
      }

      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const hasMessages = Array.isArray(body.messages) && body.messages.length > 0;
      const image = isPlainObject(body.image) ? body.image : null;
      if (!prompt && !hasMessages && !image) {
        return res.status(400).json({
          error: { code: 'INVALID_AI_PAYLOAD', message: 'Prompt or image input is required.' },
        });
      }
      if (prompt.length > 32_000) {
        return res.status(400).json({
          error: { code: 'INVALID_AI_PAYLOAD', message: 'Prompt exceeds maximum allowed length.' },
        });
      }

      const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt.slice(0, 16_000) : '';
      const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'chat';
      const requestedFeature = typeof body.feature === 'string' ? body.feature.trim().toLowerCase() : '';
      let featureKey = 'managed_chat';
      if (image || mode === 'screenshot_ocr' || requestedFeature === 'screenshot_ocr') {
        featureKey = 'screenshot_ocr';
      } else if (mode === 'meeting_recap' || requestedFeature === 'meeting_recap') {
        featureKey = 'meeting_recap';
      } else if (mode === 'transcription' || mode === 'live_transcription' || requestedFeature === 'live_transcription') {
        featureKey = 'live_transcription';
      }

      if (body.sessionId !== undefined && body.sessionId !== null && !isValidUuid(body.sessionId)) {
        return res.status(400).json({
          error: { code: 'INVALID_AI_PAYLOAD', message: 'sessionId must be a valid UUID.' },
        });
      }
      const sessionId = isValidUuid(body.sessionId) ? body.sessionId.trim() : null;
      const sessionTitle = typeof body.sessionTitle === 'string' && body.sessionTitle.trim()
        ? body.sessionTitle.trim().slice(0, 140)
        : null;

      const includeResumeContext = body.includeResumeContext === true;
      const requestId = isValidUuid(body.requestId) ? body.requestId.trim() : crypto.randomUUID();

      let resolvedProvider;
      try {
        resolvedProvider = aiProviderService.resolveProviderAndModel(rawProvider);
      } catch (providerCfgErr) {
        return res.status(providerCfgErr.status || 503).json({
          error: {
            code: providerCfgErr.code || 'AI_PROVIDER_NOT_CONFIGURED',
            message: providerCfgErr.message,
          },
        });
      }

      const reservation = await quotaService.reserveQuestionCredit({
        userId: req.auth.userId,
        requestId,
        featureKey,
        includeResumeContext,
        provider: resolvedProvider.provider,
        model: resolvedProvider.model,
      });

      if (!reservation.allowed) {
        return res.status(reservation.status || 402).json({
          error: {
            code: reservation.code || 'QUOTA_EXCEEDED',
            message: reservation.message,
            quota: reservation.quota || null,
          },
        });
      }

      reservedRequestId = reservation.requestId;
      const startedAtMs = Date.now();

      let effectiveSystemPrompt = systemPrompt;
      if (
        contextService &&
        typeof contextService.getPromptInjectionBlock === 'function' &&
        reservation.features?.resume_profile === true
      ) {
        const cloudBlock = await contextService.getPromptInjectionBlock(req.auth.userId).catch(() => '');
        if (cloudBlock) {
          effectiveSystemPrompt = effectiveSystemPrompt
            ? `${effectiveSystemPrompt}\n\n${cloudBlock}`.slice(0, 32_000)
            : cloudBlock.slice(0, 32_000);
        }
      }

      const aiResult = await aiProviderService.generateAnswer({
        provider: resolvedProvider.provider,
        prompt,
        systemPrompt: effectiveSystemPrompt,
        messages: body.messages,
        image,
        maxTokens: body.maxTokens,
      });
      const latencyMs = Math.max(0, Date.now() - startedAtMs);

      await quotaService.commitQuestionUsage({
        requestId: reservedRequestId,
        inputTokens: aiResult.usage?.inputTokens || 0,
        outputTokens: aiResult.usage?.outputTokens || 0,
      }).catch((commitErr) => {
        logger?.warn?.('Failed to finalize AI usage ledger row', {
          requestId: reservedRequestId,
          userId: req.auth.userId,
          err: commitErr,
        });
      });

      let historyResult = null;
      if (historyService && typeof historyService.saveInteractionIfEnabled === 'function') {
        const questionText = extractQuestionText({
          prompt,
          messages: body.messages,
          featureKey,
        });
        historyResult = await historyService.saveInteractionIfEnabled({
          userId: req.auth.userId,
          requestId: reservedRequestId,
          sessionId,
          sessionTitle,
          planCode: reservation.quota?.plan || 'free',
          featureKey,
          mode,
          skill: typeof body.skill === 'string' ? body.skill : null,
          provider: aiResult.provider,
          model: aiResult.model,
          questionText,
          answerText: aiResult.answer,
          inputTokens: aiResult.usage?.inputTokens || 0,
          outputTokens: aiResult.usage?.outputTokens || 0,
          latencyMs,
        }).catch((historyErr) => {
          logger?.warn?.('Failed to persist AI interaction history item', {
            requestId: reservedRequestId,
            userId: req.auth.userId,
            err: historyErr,
          });
          return { saved: false, reason: 'save_error', storage: null };
        });
      }

      reservedRequestId = null;

      return res.json({
        requestId,
        provider: aiResult.provider,
        model: aiResult.model,
        answer: aiResult.answer,
        usage: aiResult.usage,
        quota: reservation.quota,
        history: historyResult ? {
          saved: historyResult.saved,
          reason: historyResult.reason || null,
          entryBytes: historyResult.entryBytes || 0,
          storage: historyResult.storage || null,
        } : null,
      });
    } catch (err) {
      if (reservedRequestId) {
        await quotaService.releaseQuestionCredit({
          requestId: reservedRequestId,
          userId: req.auth.userId,
          errorCode: err?.code || 'AI_PROVIDER_ERROR',
        }).catch((releaseErr) => {
          logger?.warn?.('Failed to release AI credit reservation after error', {
            requestId: reservedRequestId,
            userId: req.auth.userId,
            err: releaseErr,
          });
        });
      }
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createAiRouter,
};
