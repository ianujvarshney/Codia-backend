'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');
const { createManagedAiProviderService } = require('../services/ai/ai-provider.service');
const { sanitizeText } = require('../services/logger.service');

function signStandardWebhook({ webhookId, timestampSec, payloadObj, secret }) {
  const rawBody = JSON.stringify(payloadObj);
  const keyBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto
    .createHmac('sha256', keyBytes)
    .update(`${webhookId}.${timestampSec}.${rawBody}`, 'utf8')
    .digest('base64');
  return { rawBody, signatureHeader: `v1,${sig}` };
}

test('Managed AI Proxy, Server Quota Enforcement (5 Free / 500 Pro / 2000 Team), and Webhook Sync', async (t) => {
  const { config: baseConfig } = createTestEnvAndKeys();
  const config = {
    ...baseConfig,
    ai: {
      geminiApiKey: 'AIzaTestGeminiKey1234567890abcdef',
      anthropicApiKey: 'sk-ant-TestAnthropicKey1234567890abcdef',
      geminiModel: 'gemini-2.5-flash',
      claudeModel: 'claude-3-5-sonnet-latest',
      requestTimeoutMs: 5000,
    },
  };
  const pool = new InMemoryPgPool();
  const userA = 'aaaa1111-2222-4333-8444-aaaaaaaaaaaa';
  const userB = 'bbbb1111-2222-4333-8444-bbbbbbbbbbbb';
  let activeAuthUser = userA;

  const stubAuthService = {
    async verifyAccessToken(token) {
      if (token === 'token-b') {
        return { userId: userB, email: 'b@example.com', role: 'authenticated' };
      }
      if (token === 'token-a') {
        return { userId: userA, email: 'a@example.com', role: 'authenticated' };
      }
      throw new Error('Invalid JWT');
    },
    async upsertUserFromClaims(claims) {
      return { id: claims.userId, email: claims.email };
    },
  };

  let failProvider = false;
  const providerCalls = [];
  const aiProviderService = createManagedAiProviderService(config, {
    fetch: async (url, init) => {
      providerCalls.push({ url, init });
      if (failProvider) {
        return {
          ok: false,
          status: 500,
          text: async () => JSON.stringify({ error: { message: 'Upstream temporary error' } }),
        };
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        assert.strictEqual(init.headers['x-goog-api-key'], config.ai.geminiApiKey);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Gemini managed answer' }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 18 },
          }),
        };
      }
      assert.strictEqual(init.headers['x-api-key'], config.ai.anthropicApiKey);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          content: [{ type: 'text', text: 'Claude managed answer' }],
          usage: { input_tokens: 15, output_tokens: 25 },
        }),
      };
    },
  });

  const app = createApp({
    config,
    pool,
    services: {
      authService: stubAuthService,
      aiProviderService,
      rateLimits: { preAuthMax: 200 },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await t.test('rejects unauthenticated requests to /v1/ai/quota and /v1/ai/chat', async () => {
    const qRes = await fetch(`${baseUrl}/v1/ai/quota`);
    assert.strictEqual(qRes.status, 401);

    const cRes = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', prompt: 'Hello' }),
    });
    assert.strictEqual(cRes.status, 401);
  });

  await t.test('seeds 5 free questions, blocks premium features for Free, refunds failed calls, and enforces concurrency limit', async () => {
    const q1 = await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.strictEqual(q1.status, 200);
    const q1Body = await q1.json();
    assert.strictEqual(q1Body.plan, 'free');
    assert.strictEqual(q1Body.limit, 5);
    assert.strictEqual(q1Body.used, 0);
    assert.strictEqual(q1Body.remaining, 5);
    assert.strictEqual(q1Body.lifetimeLimit, true);

    // Free user cannot use screenshot_ocr, meeting_recap, or resume context without charging a credit
    const ocrBlocked = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        provider: 'gemini',
        prompt: 'Solve screenshot',
        feature: 'screenshot_ocr',
        image: { mimeType: 'image/png', data: 'aGVsbG8=' },
      }),
    });
    assert.strictEqual(ocrBlocked.status, 403);
    assert.strictEqual((await ocrBlocked.json()).error.code, 'ENTITLEMENT_REQUIRED');

    const resumeBlocked = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        provider: 'gemini',
        prompt: 'Help me answer',
        includeResumeContext: true,
      }),
    });
    assert.strictEqual(resumeBlocked.status, 403);

    // Upstream failure refunds credit
    failProvider = true;
    const failedRes = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ provider: 'gemini', prompt: 'Question 1 fails' }),
    });
    assert.strictEqual(failedRes.status, 502);
    failProvider = false;

    const afterRefund = await (await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(afterRefund.used, 0);
    assert.strictEqual(afterRefund.remaining, 5);

    // Concurrent burst of 8 requests on Free account -> strictly 5 succeed, 3 hit 402 QUOTA_EXCEEDED
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => fetch(`${baseUrl}/v1/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
        body: JSON.stringify({
          provider: idx % 2 === 0 ? 'gemini' : 'claude',
          prompt: `Free question ${idx + 1}`,
        }),
      }))
    );
    const statuses = burst.map((r) => r.status);
    assert.strictEqual(statuses.filter((s) => s === 200).length, 5);
    assert.strictEqual(statuses.filter((s) => s === 402).length, 3);

    const qExhausted = await (await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(qExhausted.used, 5);
    assert.strictEqual(qExhausted.remaining, 0);
  });

  await t.test('Dodo subscription webhooks unlock Pro (500), reset on renewal, and restore exact Free remaining on cancel', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    pool.users.set(userA, { id: userA, email: 'a@example.com', dodo_customer_id: null });

    const activatePayload = {
      type: 'subscription.active',
      timestamp: new Date(nowSec * 1000).toISOString(),
      data: {
        subscription_id: 'sub_quota_pro_1',
        product_id: config.dodo.proProductId,
        status: 'active',
        next_billing_date: new Date((nowSec + 30 * 86400) * 1000).toISOString(),
        customer: { customer_id: 'cus_quota_pro_1' },
        metadata: { codia_user_id: userA },
      },
    };
    const signedAct = signStandardWebhook({
      webhookId: 'msg_quota_act_1',
      timestampSec: nowSec,
      payloadObj: activatePayload,
      secret: config.dodo.webhookSecret,
    });
    const whAct = await fetch(`${baseUrl}/v1/webhooks/dodo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': 'msg_quota_act_1',
        'webhook-timestamp': String(nowSec),
        'webhook-signature': signedAct.signatureHeader,
      },
      body: signedAct.rawBody,
    });
    assert.strictEqual(whAct.status, 200);

    const qPro = await (await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(qPro.plan, 'pro');
    assert.strictEqual(qPro.limit, 500);
    assert.strictEqual(qPro.used, 0);
    assert.strictEqual(qPro.remaining, 500);

    // Pro user can use screenshot OCR + resume context
    const proOcrRes = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        provider: 'claude',
        prompt: 'Solve screenshot',
        feature: 'screenshot_ocr',
        includeResumeContext: true,
        image: { mimeType: 'image/jpg', data: 'aGVsbG8=' },
      }),
    });
    assert.strictEqual(proOcrRes.status, 200);
    const proOcrBody = await proOcrRes.json();
    assert.strictEqual(proOcrBody.answer, 'Claude managed answer');
    assert.strictEqual(proOcrBody.quota.used, 1);
    assert.strictEqual(proOcrBody.quota.remaining, 499);

    // Renewal resets monthly usage to 0
    const renewPayload = {
      ...activatePayload,
      type: 'subscription.renewed',
      timestamp: new Date((nowSec + 60) * 1000).toISOString(),
      data: {
        ...activatePayload.data,
        next_billing_date: new Date((nowSec + 60 * 86400) * 1000).toISOString(),
      },
    };
    const signedRen = signStandardWebhook({
      webhookId: 'msg_quota_ren_1',
      timestampSec: nowSec + 60,
      payloadObj: renewPayload,
      secret: config.dodo.webhookSecret,
    });
    const whRen = await fetch(`${baseUrl}/v1/webhooks/dodo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': 'msg_quota_ren_1',
        'webhook-timestamp': String(nowSec + 60),
        'webhook-signature': signedRen.signatureHeader,
      },
      body: signedRen.rawBody,
    });
    assert.strictEqual(whRen.status, 200);

    const qRenewed = await (await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(qRenewed.used, 0);
    assert.strictEqual(qRenewed.remaining, 500);

    // Cancellation restores user's exact prior Free usage (5/5 already spent -> 0 remaining, no free reset)
    const cancelPayload = {
      ...activatePayload,
      type: 'subscription.cancelled',
      timestamp: new Date((nowSec + 120) * 1000).toISOString(),
      data: {
        ...activatePayload.data,
        status: 'cancelled',
      },
    };
    const signedCan = signStandardWebhook({
      webhookId: 'msg_quota_can_1',
      timestampSec: nowSec + 120,
      payloadObj: cancelPayload,
      secret: config.dodo.webhookSecret,
    });
    const whCan = await fetch(`${baseUrl}/v1/webhooks/dodo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': 'msg_quota_can_1',
        'webhook-timestamp': String(nowSec + 120),
        'webhook-signature': signedCan.signatureHeader,
      },
      body: signedCan.rawBody,
    });
    assert.strictEqual(whCan.status, 200);

    const qCancelled = await (await fetch(`${baseUrl}/v1/ai/quota`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(qCancelled.plan, 'free');
    assert.strictEqual(qCancelled.limit, 5);
    assert.strictEqual(qCancelled.used, 5);
    assert.strictEqual(qCancelled.remaining, 0);
  });

  await t.test('logger redacts Gemini and Anthropic API keys', () => {
    const red = sanitizeText(`gemini=${config.ai.geminiApiKey} claude=${config.ai.anthropicApiKey}`);
    assert.strictEqual(red.includes('AIzaTest'), false);
    assert.strictEqual(red.includes('sk-ant-Test'), false);
  });

  await t.test('loadConfig defaults CLAUDE_MODEL to lowest-tier Haiku and falls back from failed Gemini to Claude Haiku', async () => {
    const { env: rawEnv } = createTestEnvAndKeys();
    const { loadConfig } = require('../config/env');
    const cfg = loadConfig(rawEnv);
    assert.strictEqual(cfg.ai.claudeModel, 'claude-haiku-5-5');

    const fallbackService = createManagedAiProviderService({
      ai: {
        geminiApiKey: 'AIzaBadOrLeakedKey1234567890',
        anthropicApiKey: 'sk-ant-BackupHaikuKey1234567890',
        geminiModel: 'gemini-2.5-flash',
        claudeModel: cfg.ai.claudeModel,
        requestTimeoutMs: 5000,
      },
    }, {
      fetch: async (url, init) => {
        if (url.includes('generativelanguage.googleapis.com')) {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: { message: 'API key reported as leaked.' } }),
          };
        }
        const parsedBody = JSON.parse(init.body);
        assert.strictEqual(parsedBody.model, 'claude-haiku-5-5');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            content: [{ type: 'text', text: 'Fallback Haiku answer' }],
            usage: { input_tokens: 10, output_tokens: 12 },
          }),
        };
      },
    });

    const fallbackResult = await fallbackService.generateAnswer({
      provider: 'gemini',
      prompt: 'Explain closures briefly',
    });
    assert.strictEqual(fallbackResult.provider, 'claude');
    assert.strictEqual(fallbackResult.model, 'claude-haiku-5-5');
    assert.strictEqual(fallbackResult.answer, 'Fallback Haiku answer');
  });

  void activeAuthUser;
});
