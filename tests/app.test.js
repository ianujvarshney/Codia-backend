'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { loadConfig } = require('../config/env');
const { createApp } = require('../app');

test('createApp Trust Proxy Configuration & Layered Rate Limiting Integration', async (t) => {
  const { env } = createTestEnvAndKeys();

  await t.test('disables trust proxy by default, applies valid config, and rejects invalid TRUST_PROXY values', () => {
    const defaultCfg = loadConfig(env);
    assert.strictEqual(defaultCfg.trustProxy, false);
    const defaultApp = createApp({ config: defaultCfg, pool: new InMemoryPgPool() });
    assert.strictEqual(defaultApp.get('trust proxy'), false);

    const hopCfg = loadConfig({ ...env, TRUST_PROXY: '1' });
    const hopApp = createApp({ config: hopCfg, pool: new InMemoryPgPool() });
    assert.strictEqual(hopApp.get('trust proxy'), 1);

    const cidrCfg = loadConfig({ ...env, TRUST_PROXY: 'loopback' });
    const cidrApp = createApp({ config: cidrCfg, pool: new InMemoryPgPool() });
    assert.strictEqual(cidrApp.get('trust proxy'), 'loopback');

    assert.throws(() => loadConfig({ ...env, TRUST_PROXY: 'true' }), /TRUST_PROXY cannot be "true"/);
    assert.throws(() => loadConfig({ ...env, TRUST_PROXY: '99' }), /between 1 and 10/);
    assert.throws(() => loadConfig({ ...env, TRUST_PROXY: 'not-valid' }), /Invalid TRUST_PROXY/);
  });

  await t.test('ignores X-Forwarded-For when trust proxy is disabled and blocks pre-auth floods before JWT verification', async () => {
    const pool = new InMemoryPgPool();
    let verifyCalls = 0;
    const authService = {
      async verifyAccessToken() {
        verifyCalls += 1;
        const err = new Error('Invalid token');
        err.code = 'AUTH_FAILED';
        err.status = 401;
        throw err;
      },
      async upsertUserFromClaims() {
        return null;
      },
    };

    const app = createApp({
      config: loadConfig(env),
      pool,
      services: {
        authService,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      },
    });
    const srv = app.listen(0);
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      // Pre-auth IP limiter allows 60/min; varying X-Forwarded-For must be ignored because trustProxy is false
      for (let i = 0; i < 60; i += 1) {
        const res = await fetch(`${baseUrl}/v1/auth/session`, {
          headers: {
            Authorization: 'Bearer invalid-token',
            'X-Forwarded-For': `198.51.100.${i + 1}`,
          },
        });
        assert.strictEqual(res.status, 401);
      }
      assert.strictEqual(verifyCalls, 60);

      // Request #61 is rejected by pre-auth IP limiter BEFORE requireAuth runs verifyAccessToken
      const throttled = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: {
          Authorization: 'Bearer invalid-token',
          'X-Forwarded-For': '198.51.100.250',
        },
      });
      assert.strictEqual(throttled.status, 429);
      assert.strictEqual((await throttled.json()).error.code, 'RATE_LIMIT_EXCEEDED');
      assert.strictEqual(verifyCalls, 60);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  await t.test('uses trusted req.ip with TRUST_PROXY=1 and enforces pre-auth IP limit before post-auth user limit on createApp', async () => {
    const pool = new InMemoryPgPool();
    const executionOrder = [];

    const authService = {
      async verifyAccessToken(token) {
        executionOrder.push('verifyAccessToken');
        if (token === 'token-user-1') {
          return { userId: '11111111-1111-4111-8111-111111111111', email: 'u1@example.com', role: 'authenticated' };
        }
        if (token === 'token-user-2') {
          return { userId: '22222222-2222-4222-8222-222222222222', email: 'u2@example.com', role: 'authenticated' };
        }
        const err = new Error('Unauthorized');
        err.code = 'AUTH_FAILED';
        err.status = 401;
        throw err;
      },
      async upsertUserFromClaims(db, claims) {
        const res = await db.query(
          'INSERT INTO users (id, email, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email RETURNING *',
          [claims.userId, claims.email]
        );
        return res.rows[0];
      },
    };

    const app = createApp({
      config: loadConfig({ ...env, TRUST_PROXY: '1' }),
      pool,
      services: {
        authService,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      },
    });

    const srv = app.listen(0);
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      // With TRUST_PROXY=1, rightmost proxy hop (198.51.100.77) is the trusted req.ip;
      // changing the spoofed leftmost entry cannot evade pre-auth IP rate limiting.
      for (let i = 0; i < 60; i += 1) {
        const res = await fetch(`${baseUrl}/v1/auth/session`, {
          headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': `203.0.113.${i + 1}, 198.51.100.77` },
        });
        assert.strictEqual(res.status, 401);
      }
      const callsBeforeThrottle = executionOrder.length;
      const blockedSameTrustedIp = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.250, 198.51.100.77' },
      });
      assert.strictEqual(blockedSameTrustedIp.status, 429);
      assert.strictEqual(executionOrder.length, callsBeforeThrottle);

      // Different trusted client IP (198.51.100.88) has its own pre-auth IP bucket,
      // and authenticated users 1 and 2 on that IP have independent post-auth user buckets (30/min).
      for (let i = 0; i < 30; i += 1) {
        const res = await fetch(`${baseUrl}/v1/auth/session`, {
          headers: { Authorization: 'Bearer token-user-1', 'X-Forwarded-For': '198.51.100.88' },
        });
        assert.strictEqual(res.status, 200);
      }
      const user1Throttled = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { Authorization: 'Bearer token-user-1', 'X-Forwarded-For': '198.51.100.88' },
      });
      assert.strictEqual(user1Throttled.status, 429);

      const user2Allowed = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { Authorization: 'Bearer token-user-2', 'X-Forwarded-For': '198.51.100.88' },
      });
      assert.strictEqual(user2Allowed.status, 200);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
