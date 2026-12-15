'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');
const { createManagedAiProviderService } = require('../services/ai/ai-provider.service');

test('Dashboard Analytics Aggregation (Skill/Feature/Provider Breakdown & Daily Activity)', async (t) => {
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
  const proUser = 'bbbb1111-2222-4333-8444-bbbbbbbbbbbb';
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
      if (token === 'token-pro') return { userId: proUser, email: 'pro@example.com', role: 'authenticated' };
      throw new Error('Invalid JWT');
    },
    async upsertUserFromClaims(_db, claims) {
      return { id: claims.userId, email: claims.email };
    },
  };

  const aiProviderService = createManagedAiProviderService(config, {
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Analytics response.' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 15 },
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

  const sessionId = crypto.randomUUID();
  const requests = [
    { skill: 'mern', mode: 'chat', prompt: 'Q1' },
    { skill: 'mern', mode: 'live_transcription', prompt: 'Q2' },
    { skill: 'javascript', mode: 'chat', prompt: 'Q3' },
  ];

  for (const item of requests) {
    const res = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        sessionId,
        provider: 'gemini',
        mode: item.mode,
        skill: item.skill,
        prompt: item.prompt,
      }),
    });
    assert.strictEqual(res.status, 200);
  }

  const badDays = await fetch(`${baseUrl}/v1/dashboard/analytics?days=12`, {
    headers: { Authorization: 'Bearer token-pro' },
  });
  assert.strictEqual(badDays.status, 400);

  const res7 = await fetch(`${baseUrl}/v1/dashboard/analytics?days=7`, {
    headers: { Authorization: 'Bearer token-pro' },
  });
  assert.strictEqual(res7.status, 200);
  const body = await res7.json();

  assert.strictEqual(body.windowDays, 7);
  assert.strictEqual(body.totals.totalQuestions, 3);
  assert.strictEqual(body.totals.totalSessions, 1);
  assert.strictEqual(body.bySkill[0].skill, 'mern');
  assert.strictEqual(body.bySkill[0].count, 2);
  assert.strictEqual(body.bySkill[0].percentage, 66.7);
  assert.strictEqual(body.byFeature.find((f) => f.feature === 'managed_chat').count, 2);
  assert.strictEqual(body.byFeature.find((f) => f.feature === 'live_transcription').count, 1);
  assert.strictEqual(body.dailyActivity.length, 7);
  assert.strictEqual(body.dailyActivity.reduce((sum, d) => sum + d.count, 0), 3);
});
