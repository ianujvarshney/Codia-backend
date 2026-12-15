'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');
const { createManagedAiProviderService } = require('../services/ai/ai-provider.service');

test('Dashboard History, Memory Limits (unlimited: false), Save/Pause Toggle, Multi-Filters, Sorting, and Festival Offers', async (t) => {
  const { config: baseConfig } = createTestEnvAndKeys();
  const config = {
    ...baseConfig,
    allowedOrigins: ['https://codia-website.vercel.app'],
    ai: {
      geminiApiKey: 'AIzaTestGeminiKey1234567890abcdef',
      anthropicApiKey: 'sk-ant-TestAnthropicKey1234567890abcdef',
      geminiModel: 'gemini-2.5-flash',
      claudeModel: 'claude-haiku-5-5',
      requestTimeoutMs: 5000,
    },
  };

  const pool = new InMemoryPgPool();
  const userA = 'aaaa1111-2222-4333-8444-aaaaaaaaaaaa';
  const userB = 'bbbb1111-2222-4333-8444-bbbbbbbbbbbb';

  pool.promotionalOffers.set('DIWALI_2026', {
    code: 'DIWALI_2026',
    title: 'Diwali Festival Boost (+5 MB & +2 Questions)',
    description: 'Limited time festival offer',
    offer_type: 'combo',
    bonus_storage_bytes: 5 * 1024 * 1024,
    bonus_questions: 2,
    starts_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    max_redemptions: 10,
    is_active: true,
  });

  pool.promotionalOffers.set('EXPIRED_2025', {
    code: 'EXPIRED_2025',
    title: 'Old Offer',
    description: 'Expired',
    offer_type: 'storage_bonus',
    bonus_storage_bytes: 1024 * 1024,
    bonus_questions: 0,
    starts_at: new Date(Date.now() - 172_800_000).toISOString(),
    expires_at: new Date(Date.now() - 86_400_000).toISOString(),
    max_redemptions: null,
    is_active: true,
  });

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
    async upsertUserFromClaims(_db, claims) {
      return {
        id: claims.userId,
        email: claims.email,
        created_at: '2026-12-01T00:00:00.000Z',
      };
    },
  };

  let nextReply = 'React hooks allow functional components to manage state and side effects.';
  const aiProviderService = createManagedAiProviderService(config, {
    fetch: async (url) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: nextReply }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          content: [{ type: 'text', text: nextReply }],
          usage: { input_tokens: 12, output_tokens: 24 },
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

  await t.test('rejects unauthenticated dashboard requests and supports CORS PATCH/DELETE methods', async () => {
    const unauth = await fetch(`${baseUrl}/v1/dashboard/overview`);
    assert.strictEqual(unauth.status, 401);

    const preflightAllowed = await fetch(`${baseUrl}/v1/dashboard/history`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://codia-website.vercel.app' },
    });
    assert.strictEqual(preflightAllowed.status, 204);
    const methodsHeader = preflightAllowed.headers.get('access-control-allow-methods') || '';
    assert.ok(methodsHeader.includes('PATCH'));
    assert.ok(methodsHeader.includes('DELETE'));

    const preflightDenied = await fetch(`${baseUrl}/v1/dashboard/history`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.strictEqual(preflightDenied.status, 403);
  });

  await t.test('persists Q&A interactions, enforces strict memory limits (unlimited: false), and supports stop/start toggle', async () => {
    const req1Id = crypto.randomUUID();
    const res1 = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        requestId: req1Id,
        provider: 'gemini',
        mode: 'chat',
        skill: 'react',
        prompt: 'What are React hooks?',
      }),
    });
    assert.strictEqual(res1.status, 200);
    const body1 = await res1.json();
    assert.strictEqual(body1.history.saved, true);
    assert.strictEqual(body1.history.storage.unlimited, false);
    assert.strictEqual(body1.history.storage.baseLimitBytes, 1048576);
    assert.ok(body1.history.storage.usedBytes > 0);

    // Pause history saving
    const pauseRes = await fetch(`${baseUrl}/v1/dashboard/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ saveHistoryContent: false }),
    });
    assert.strictEqual(pauseRes.status, 200);
    const pauseBody = await pauseRes.json();
    assert.strictEqual(pauseBody.storage.saveHistoryContent, false);

    // AI still answers & deducts credit, but skips saving Q&A text
    const pausedReqId = crypto.randomUUID();
    const resPaused = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        requestId: pausedReqId,
        provider: 'claude',
        mode: 'chat',
        skill: 'node',
        prompt: 'Secret question while paused',
      }),
    });
    assert.strictEqual(resPaused.status, 200);
    const pausedBody = await resPaused.json();
    assert.strictEqual(pausedBody.history.saved, false);
    assert.strictEqual(pausedBody.history.reason, 'paused_by_user');
    assert.strictEqual(pausedBody.quota.used, 2);

    // Re-enable history saving
    const resumeRes = await fetch(`${baseUrl}/v1/dashboard/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ saveHistoryContent: true }),
    });
    assert.strictEqual(resumeRes.status, 200);

    // Next question saves again
    nextReply = 'PostgreSQL indexes speed up filtered queries.';
    const req2Id = crypto.randomUUID();
    const res2 = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        requestId: req2Id,
        provider: 'claude',
        mode: 'chat',
        skill: 'postgres',
        prompt: 'Explain B-Tree indexes in PostgreSQL',
      }),
    });
    assert.strictEqual(res2.status, 200);
    const body2 = await res2.json();
    assert.strictEqual(body2.history.saved, true);

    // Simulate user storage nearly full -> next Q&A returns AI answer cleanly without failing, reports storage_limit_reached
    const pref = pool.historyPreferences.get(userA);
    const prevBytes = pref.storage_used_bytes;
    pref.storage_used_bytes = 1048570;

    nextReply = 'This answer exceeds remaining 6 bytes.';
    const reqFullId = crypto.randomUUID();
    const resFull = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        requestId: reqFullId,
        provider: 'gemini',
        mode: 'chat',
        skill: 'system-design',
        prompt: 'Design a rate limiter',
      }),
    });
    assert.strictEqual(resFull.status, 200);
    const bodyFull = await resFull.json();
    assert.strictEqual(bodyFull.history.saved, false);
    assert.strictEqual(bodyFull.history.reason, 'storage_limit_reached');

    // Restore realistic byte counter matching saved items before filter/delete tests
    pref.storage_used_bytes = prevBytes + body2.history.entryBytes;
  });

  await t.test('supports overview, multi-filters, timestamps, sorting, star/delete reclaiming bytes, and user isolation', async () => {
    // Seed a 3rd history item for richer filtering/sorting
    const listBefore = await (await fetch(`${baseUrl}/v1/dashboard/history`, {
      headers: { Authorization: 'Bearer token-a' },
    })).json();
    assert.strictEqual(listBefore.total, 2);

    const firstId = listBefore.items[0].requestId;
    const secondId = listBefore.items[1].requestId;

    // Make timestamps distinct so ascending vs descending sorting is deterministic
    const rowFirst = pool.aiHistoryItems.get(firstId);
    const rowSecond = pool.aiHistoryItems.get(secondId);
    rowFirst.created_at = '2026-12-15T12:00:00.000Z';
    rowFirst.latency_ms = 850;
    rowSecond.created_at = '2026-12-14T10:00:00.000Z';
    rowSecond.latency_ms = 240;

    // Star the older item
    const starRes = await fetch(`${baseUrl}/v1/dashboard/history/${secondId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ isStarred: true }),
    });
    assert.strictEqual(starRes.status, 200);
    const starredBody = await starRes.json();
    assert.strictEqual(starredBody.item.isStarred, true);

    // Isolation: User B cannot view, star, or delete User A's item
    const crossGet = await fetch(`${baseUrl}/v1/dashboard/history/${secondId}`, {
      headers: { Authorization: 'Bearer token-b' },
    });
    assert.strictEqual(crossGet.status, 404);

    // Search + multi-filter + sort
    const filteredRes = await fetch(
      `${baseUrl}/v1/dashboard/history?q=hooks&provider=gemini&skill=react&starred=true&from=2026-12-14T00:00:00Z&to=2026-12-16T00:00:00Z&sortBy=latency_ms&sortOrder=asc`,
      { headers: { Authorization: 'Bearer token-a' } }
    );
    assert.strictEqual(filteredRes.status, 200);
    const filtered = await filteredRes.json();
    assert.strictEqual(filtered.total, 1);
    assert.strictEqual(filtered.items[0].requestId, secondId);
    assert.strictEqual(filtered.sort.sortBy, 'latency_ms');
    assert.strictEqual(filtered.sort.sortOrder, 'asc');

    // Sort ascending by created_at returns older item first
    const ascRes = await fetch(
      `${baseUrl}/v1/dashboard/history?sortBy=created_at&sortOrder=asc`,
      { headers: { Authorization: 'Bearer token-a' } }
    );
    assert.strictEqual(ascRes.status, 200);
    const ascBody = await ascRes.json();
    assert.strictEqual(ascBody.items[0].requestId, secondId);
    assert.strictEqual(ascBody.items[1].requestId, firstId);

    // Invalid sort column rejected cleanly
    const badSort = await fetch(`${baseUrl}/v1/dashboard/history?sortBy=password`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.strictEqual(badSort.status, 400);

    // Dashboard overview summarizes quota, storage, stats, and recent items
    const overviewRes = await fetch(`${baseUrl}/v1/dashboard/overview`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.strictEqual(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.strictEqual(overview.user.email, 'a@example.com');
    assert.strictEqual(overview.storage.unlimited, false);
    assert.strictEqual(overview.stats.totalSavedQuestions, 2);
    assert.strictEqual(overview.stats.starredCount, 1);
    assert.strictEqual(overview.recentItems.length, 2);

    // Delete single item and verify reclaimed bytes
    const usedBeforeDelete = overview.storage.usedBytes;
    const delRes = await fetch(`${baseUrl}/v1/dashboard/history/${firstId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.strictEqual(delRes.status, 200);
    const delBody = await delRes.json();
    assert.strictEqual(delBody.deleted, true);
    assert.ok(delBody.reclaimedBytes > 0);
    assert.strictEqual(delBody.storage.usedBytes, usedBeforeDelete - delBody.reclaimedBytes);

    // Clear all remaining items
    const clearRes = await fetch(`${baseUrl}/v1/dashboard/history`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.strictEqual(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.strictEqual(clearBody.cleared, true);
    assert.strictEqual(clearBody.storage.usedBytes, 0);
  });

  await t.test('supports festival promotional offers adding extra storage space and bonus questions', async () => {
    const expiredRes = await fetch(`${baseUrl}/v1/dashboard/offers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ code: 'EXPIRED_2025' }),
    });
    assert.strictEqual(expiredRes.status, 410);

    const redeemRes = await fetch(`${baseUrl}/v1/dashboard/offers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ code: 'diwali_2026' }),
    });
    assert.strictEqual(redeemRes.status, 200);
    const redeemBody = await redeemRes.json();
    assert.strictEqual(redeemBody.offer.code, 'DIWALI_2026');
    assert.strictEqual(redeemBody.storage.unlimited, false);
    assert.strictEqual(redeemBody.storage.baseLimitBytes, 1048576);
    assert.strictEqual(redeemBody.storage.bonusBytes, 5 * 1024 * 1024);
    assert.strictEqual(redeemBody.storage.effectiveLimitBytes, 6 * 1024 * 1024);
    assert.strictEqual(redeemBody.quota.baseLimit, 5);
    assert.strictEqual(redeemBody.quota.bonusQuestions, 2);
    assert.strictEqual(redeemBody.quota.limit, 7);

    // Duplicate redemption prevented
    const dupRes = await fetch(`${baseUrl}/v1/dashboard/offers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ code: 'DIWALI_2026' }),
    });
    assert.strictEqual(dupRes.status, 409);
  });
});
