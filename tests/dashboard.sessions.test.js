'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');
const { createManagedAiProviderService } = require('../services/ai/ai-provider.service');

test('Session Grouping, AI Recap Summary & Follow-Up Email, Public Shareable Links, and Byte Reclamation', async (t) => {
  const { config: baseConfig } = createTestEnvAndKeys();
  const config = {
    ...baseConfig,
    ai: {
      geminiApiKey: 'AIzaTestGeminiKey1234567890abcdef',
      anthropicApiKey: 'sk-ant-TestAnthropicKey1234567890abcdef',
      geminiModel: 'gemini-2.5-flash',
      claudeModel: 'claude-haiku-5-5',
      requestTimeoutMs: 5000,
    },
  };

  const pool = new InMemoryPgPool();
  const freeUser = 'aaaa1111-2222-4333-8444-aaaaaaaaaaaa';
  const proUser = 'bbbb1111-2222-4333-8444-bbbbbbbbbbbb';

  // Provision proUser with active Pro entitlement
  pool.entitlements.set(proUser, {
    user_id: proUser,
    plan_code: 'pro',
    status: 'active',
    ai_mode: 'managed',
    features: {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    },
    quota: { monthlyQuestions: 500, storageLimitBytes: 26214400 },
    effective_until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    grace_until: null,
  });

  const stubAuthService = {
    async verifyAccessToken(token) {
      if (token === 'token-pro') {
        return { userId: proUser, email: 'pro@example.com', role: 'authenticated' };
      }
      if (token === 'token-free') {
        return { userId: freeUser, email: 'free@example.com', role: 'authenticated' };
      }
      throw new Error('Invalid JWT');
    },
    async upsertUserFromClaims(_db, claims) {
      return { id: claims.userId, email: claims.email, created_at: '2026-12-01T00:00:00.000Z' };
    },
  };

  let recapMode = false;
  const aiProviderService = createManagedAiProviderService(config, {
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: recapMode
                ? JSON.stringify({
                    summaryMarkdown: '## Key Topics\n- Distributed Rate Limiting\n- Redis Sliding Window',
                    followUpEmail: 'Hi Team,\n\nThanks for the interview discussion on rate limiting architecture.',
                  })
                : 'A token bucket rate limiter uses refill rate and burst capacity.',
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 },
      }),
    }),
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

  const proSessionId = crypto.randomUUID();
  const freeSessionId = crypto.randomUUID();

  await t.test('groups chat turns into a session, supports history?sessionId filter, and enforces Pro entitlement on recap', async () => {
    const r1 = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        sessionId: proSessionId,
        sessionTitle: 'Backend System Design Round',
        provider: 'gemini',
        mode: 'chat',
        skill: 'mern',
        prompt: 'How do you implement a distributed rate limiter?',
      }),
    });
    assert.strictEqual(r1.status, 200);

    const r2 = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        sessionId: proSessionId,
        provider: 'gemini',
        mode: 'live_transcription',
        skill: 'mern',
        prompt: 'What about Redis Lua scripts?',
      }),
    });
    assert.strictEqual(r2.status, 200);

    const sessionsRes = await fetch(`${baseUrl}/v1/dashboard/sessions`, {
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(sessionsRes.status, 200);
    const sessionsBody = await sessionsRes.json();
    assert.strictEqual(sessionsBody.total, 1);
    assert.strictEqual(sessionsBody.sessions[0].id, proSessionId);
    assert.strictEqual(sessionsBody.sessions[0].title, 'Backend System Design Round');
    assert.strictEqual(sessionsBody.sessions[0].questionCount, 2);
    assert.strictEqual(sessionsBody.sessions[0].skill, 'mern');

    const histFiltered = await fetch(`${baseUrl}/v1/dashboard/history?sessionId=${proSessionId}`, {
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(histFiltered.status, 200);
    assert.strictEqual((await histFiltered.json()).total, 2);

    // Free user gets session grouping, but AI recap endpoint requires Pro/Team entitlement (403)
    const freeChat = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-free' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        sessionId: freeSessionId,
        prompt: 'Quick JS question',
      }),
    });
    assert.strictEqual(freeChat.status, 200);

    const freeRecapBlocked = await fetch(`${baseUrl}/v1/dashboard/sessions/${freeSessionId}/recap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-free' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(freeRecapBlocked.status, 403);
    assert.strictEqual((await freeRecapBlocked.json()).error.code, 'ENTITLEMENT_REQUIRED');
  });

  await t.test('generates AI summary & follow-up email, renames session, toggles public share without leaking PII, and deletes with reclamation', async () => {
    recapMode = true;
    const recapRes = await fetch(`${baseUrl}/v1/dashboard/sessions/${proSessionId}/recap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ provider: 'gemini' }),
    });
    assert.strictEqual(recapRes.status, 200);
    const recapBody = await recapRes.json();
    assert.ok(recapBody.session.summaryMarkdown.includes('Distributed Rate Limiting'));
    assert.ok(recapBody.session.followUpEmail.includes('Hi Team'));

    // Rename and enable public share
    const shareRes = await fetch(`${baseUrl}/v1/dashboard/sessions/${proSessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ title: 'Stripe Final Round Recap', isShared: true }),
    });
    assert.strictEqual(shareRes.status, 200);
    const shared = await shareRes.json();
    assert.strictEqual(shared.session.title, 'Stripe Final Round Recap');
    assert.strictEqual(shared.session.isShared, true);
    assert.ok(shared.session.shareToken);

    // Public read-only recap returns sanitized notes without userId or email
    const pubRes = await fetch(`${baseUrl}/v1/public/recaps/${shared.session.shareToken}`);
    assert.strictEqual(pubRes.status, 200);
    const pubBody = await pubRes.json();
    assert.strictEqual(pubBody.recap.title, 'Stripe Final Round Recap');
    assert.ok(pubBody.recap.summaryMarkdown.includes('Redis Sliding Window'));
    assert.strictEqual(pubBody.recap.email, undefined);
    assert.strictEqual(pubBody.recap.userId, undefined);

    // Disabling sharing hides public recap immediately
    await fetch(`${baseUrl}/v1/dashboard/sessions/${proSessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ isShared: false }),
    });
    const pubHidden = await fetch(`${baseUrl}/v1/public/recaps/${shared.session.shareToken}`);
    assert.strictEqual(pubHidden.status, 404);

    // User isolation: freeUser cannot read or delete proUser's session
    const crossDetail = await fetch(`${baseUrl}/v1/dashboard/sessions/${proSessionId}`, {
      headers: { Authorization: 'Bearer token-free' },
    });
    assert.strictEqual(crossDetail.status, 404);

    // Delete session with deleteItems=true reclaims storage bytes
    const delRes = await fetch(`${baseUrl}/v1/dashboard/sessions/${proSessionId}?deleteItems=true`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(delRes.status, 200);
    const delBody = await delRes.json();
    assert.strictEqual(delBody.deleted, true);
    assert.strictEqual(delBody.deletedItemsCount, 2);
    assert.ok(delBody.reclaimedBytes > 0);
    assert.strictEqual(pool.historyPreferences.get(proUser).storage_used_bytes, 0);
  });
});
