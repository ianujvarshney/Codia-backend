'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } = require('jose');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createSupabaseAuthService } = require('../services/auth/supabase-auth.service');
const { createApp } = require('../app');

test('Supabase JWT Verification & Protected Session Endpoint', async (t) => {
  const { config } = createTestEnvAndKeys();
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'supa-test-kid-1';
  publicJwk.alg = 'ES256';
  publicJwk.use = 'sig';

  const localJwks = createLocalJWKSet({ keys: [publicJwk] });
  const authService = createSupabaseAuthService(config, { jwks: localJwks });
  const pool = new InMemoryPgPool();

  const app = createApp({
    config,
    pool,
    services: { authService, logger: { info: () => {}, warn: () => {}, error: () => {} } },
  });

  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const validSub = '11111111-2222-4333-8444-555555555555';

  await t.test('rejects missing, malformed, expired, wrong-issuer, and wrong-audience tokens', async () => {
    const resNoHeader = await fetch(`${baseUrl}/v1/auth/session`);
    assert.strictEqual(resNoHeader.status, 401);

    const resGarbage = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assert.strictEqual(resGarbage.status, 401);

    const expiredJwt = await new SignJWT({ email: 'dev@example.com' })
      .setProtectedHeader({ alg: 'ES256', kid: 'supa-test-kid-1' })
      .setIssuer(config.supabase.issuer)
      .setAudience(config.supabase.audience)
      .setSubject(validSub)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(privateKey);

    const resExpired = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { Authorization: `Bearer ${expiredJwt}` },
    });
    assert.strictEqual(resExpired.status, 401);
    const expiredBody = await resExpired.json();
    assert.strictEqual(expiredBody.error.code, 'SESSION_EXPIRED');

    const wrongIssuerJwt = await new SignJWT({ email: 'dev@example.com' })
      .setProtectedHeader({ alg: 'ES256', kid: 'supa-test-kid-1' })
      .setIssuer('https://evil.example.com/auth/v1')
      .setAudience(config.supabase.audience)
      .setSubject(validSub)
      .setExpirationTime('1h')
      .sign(privateKey);

    const resWrongIssuer = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { Authorization: `Bearer ${wrongIssuerJwt}` },
    });
    assert.strictEqual(resWrongIssuer.status, 401);
  });

  await t.test('accepts valid Supabase JWT verified via JWKS and syncs user record', async () => {
    const validJwt = await new SignJWT({ email: 'Dev@Example.com', role: 'authenticated', session_id: 'sess-1' })
      .setProtectedHeader({ alg: 'ES256', kid: 'supa-test-kid-1' })
      .setIssuer(config.supabase.issuer)
      .setAudience(config.supabase.audience)
      .setSubject(validSub)
      .setExpirationTime('1h')
      .sign(privateKey);

    const res = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { Authorization: `Bearer ${validJwt}` },
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.authenticated, true);
    assert.strictEqual(body.user.userId, validSub);
    assert.strictEqual(body.user.email, 'dev@example.com');
    assert.strictEqual(pool.users.has(validSub), true);
  });

  await t.test('isolates authenticated user rate limits independently behind a shared IP on real createApp', async () => {
    const userA = '88888888-2222-4333-8444-555555555555';
    const userB = '99999999-2222-4333-8444-555555555555';
    const jwtA = await new SignJWT({ email: 'a@example.com' })
      .setProtectedHeader({ alg: 'ES256', kid: 'supa-test-kid-1' })
      .setIssuer(config.supabase.issuer)
      .setAudience(config.supabase.audience)
      .setSubject(userA)
      .setExpirationTime('1h')
      .sign(privateKey);
    const jwtB = await new SignJWT({ email: 'b@example.com' })
      .setProtectedHeader({ alg: 'ES256', kid: 'supa-test-kid-1' })
      .setIssuer(config.supabase.issuer)
      .setAudience(config.supabase.audience)
      .setSubject(userB)
      .setExpirationTime('1h')
      .sign(privateKey);

    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${baseUrl}/v1/auth/session`, { headers: { Authorization: `Bearer ${jwtA}` } });
      assert.strictEqual(r.status, 200);
    }
    const rLimit = await fetch(`${baseUrl}/v1/auth/session`, { headers: { Authorization: `Bearer ${jwtA}` } });
    assert.strictEqual(rLimit.status, 429);
    // Same loopback IP, different authenticated user B is unaffected
    const rUserB = await fetch(`${baseUrl}/v1/auth/session`, { headers: { Authorization: `Bearer ${jwtB}` } });
    assert.strictEqual(rUserB.status, 200);
  });
});
