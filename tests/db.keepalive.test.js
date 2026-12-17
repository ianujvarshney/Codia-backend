'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { loadConfig } = require('../config/env');
const {
  DEFAULT_KEEPALIVE_INTERVAL_HOURS,
  createDbKeepAliveService,
} = require('../services/db/db-keepalive.service');

function buildBaseEnv(overrides = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/codia_test',
    SUPABASE_URL: 'https://example.supabase.co',
    DODO_ENVIRONMENT: 'test',
    DODO_API_KEY: 'dp_test_key',
    DODO_WEBHOOK_SECRET: 'whsec_test_secret',
    DODO_DEFAULT_RETURN_URL: 'https://app.example.com/return',
    ENTITLEMENT_KEY_ID: 'codia-ent-2026-01',
    ENTITLEMENT_ISSUER: 'https://api.example.com',
    ENTITLEMENT_AUDIENCE: 'codia-desktop',
    ENTITLEMENT_PRIVATE_KEY_PEM: privateKey,
    ENTITLEMENT_PUBLIC_KEY_PEM: publicKey,
    ...overrides,
  };
}

test('loadConfig defaults DB keep-alive to 72 hours (not daily, under 7 days)', () => {
  const cfg = loadConfig(buildBaseEnv());
  assert.strictEqual(cfg.dbKeepAlive.enabled, true);
  assert.strictEqual(cfg.dbKeepAlive.intervalHours, 72);
  assert.strictEqual(DEFAULT_KEEPALIVE_INTERVAL_HOURS, 72);
});

test('loadConfig rejects daily (<= 24h) or >= 7-day (> 144h) keep-alive intervals', () => {
  assert.throws(() => loadConfig(buildBaseEnv({ DB_KEEPALIVE_INTERVAL_HOURS: '24' })));
  assert.throws(() => loadConfig(buildBaseEnv({ DB_KEEPALIVE_INTERVAL_HOURS: '168' })));
  const valid = loadConfig(buildBaseEnv({ DB_KEEPALIVE_INTERVAL_HOURS: '96' }));
  assert.strictEqual(valid.dbKeepAlive.intervalHours, 96);
});

test('dbKeepAlive queries a real table in Postgres and optional PostgREST API without throwing', async () => {
  const pgQueries = [];
  const restCalls = [];
  const service = createDbKeepAliveService({
    pool: {
      query: async (sql) => {
        pgQueries.push(sql);
        return { rows: [{ code: 'free' }] };
      },
    },
    supabaseUrl: 'https://example.supabase.co',
    supabaseApiKey: 'sb_publishable_test',
    fetchImpl: async (url, init) => {
      restCalls.push({ url, headers: init.headers });
      return { ok: true, status: 200 };
    },
    intervalHours: 72,
    intervalMs: 40,
  });

  service.start({ pingOnStart: true });
  await new Promise((r) => setTimeout(r, 110));
  service.stop();

  const status = service.getStatus();
  assert.strictEqual(status.enabled, true);
  assert.strictEqual(status.running, false);
  assert.ok(status.pingCount >= 2, `Expected >= 2 pings, got ${status.pingCount}`);
  assert.strictEqual(pgQueries[0], 'SELECT code FROM plans LIMIT 1');
  assert.ok(restCalls[0].url.endsWith('/rest/v1/plans?select=code&limit=1'));
  assert.strictEqual(restCalls[0].headers.apikey, 'sb_publishable_test');
});

test('dbKeepAlive logs failures cleanly without crashing and skips when disabled', async () => {
  const warnings = [];
  const failing = createDbKeepAliveService({
    pool: {
      query: async () => {
        throw new Error('temporary network blip');
      },
    },
    logger: {
      info: () => {},
      warn: (msg, meta) => warnings.push({ msg, meta }),
    },
  });

  const res = await failing.ping();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(warnings.length, 1);
  assert.strictEqual(failing.getStatus().lastError, 'temporary network blip');

  const disabled = createDbKeepAliveService({
    pool: { query: async () => { throw new Error('should not run'); } },
    enabled: false,
  });
  assert.strictEqual(disabled.start(), false);
  assert.deepStrictEqual(await disabled.ping(), { ok: false, skipped: true });
});
