'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const {
  FREE_FEATURE_MAP,
  PAID_FEATURE_MAP,
} = require('../services/entitlements/feature-catalog');
const {
  createEntitlementService,
  verifySignedEntitlementToken,
  resolveEffectiveEntitlementState,
} = require('../services/entitlements/entitlement.service');
const { createApp } = require('../app');

test('Entitlement Generation, Ed25519 Signing, and Lifecycle Status Evaluation', async (t) => {
  const { config, publicKeyPem } = createTestEnvAndKeys();
  const pool = new InMemoryPgPool();
  const userId = '33333333-4444-4555-8666-777777777777';

  const stubAuthService = {
    async verifyAccessToken() {
      return { userId, email: 'ent@example.com', role: 'authenticated' };
    },
    async upsertUserFromClaims() {
      return { id: userId, email: 'ent@example.com' };
    },
  };

  const entitlementService = createEntitlementService({ pool, config });
  const app = createApp({
    config,
    pool,
    services: {
      authService: stubAuthService,
      entitlementService,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await t.test('returns signed unlicensed entitlement defaulting aiMode to byok when user has no subscription', async () => {
    const res = await fetch(`${baseUrl}/v1/entitlements/me`, {
      headers: { Authorization: 'Bearer valid' },
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();

    assert.strictEqual(body.entitlement.userId, userId);
    assert.strictEqual(body.entitlement.plan, 'free');
    assert.strictEqual(body.entitlement.status, 'unlicensed');
    assert.strictEqual(body.entitlement.aiMode, 'byok');
    assert.strictEqual(body.entitlement.tokenMetadata.alg, 'Ed25519');
    assert.strictEqual(body.entitlement.tokenMetadata.kid, config.entitlements.keyId);
    assert.strictEqual(body.entitlement.tokenMetadata.aud, config.entitlements.audience);

    const verified = verifySignedEntitlementToken(body.token, {
      publicKeyPem,
      expectedIssuer: config.entitlements.issuer,
      expectedAudience: config.entitlements.audience,
    });
    assert.strictEqual(verified.header.alg, 'Ed25519');
    assert.strictEqual(verified.payload.userId, userId);
    assert.strictEqual(verified.payload.aiMode, 'byok');
    assert.strictEqual(verified.payload.tokenMetadata.aud, config.entitlements.audience);
  });

  await t.test('public-key endpoint exposes public Ed25519 key only (never private key)', async () => {
    const res = await fetch(`${baseUrl}/v1/entitlements/public-key`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.alg, 'Ed25519');
    assert.strictEqual(body.aud, config.entitlements.audience);
    assert.strictEqual(body.publicKeyPem, publicKeyPem);
    assert.strictEqual(JSON.stringify(body).includes('PRIVATE KEY'), false);
  });

  await t.test('rejects tampered tokens, wrong verification keys, missing aud, and mismatched aud/iss', async () => {
    const { token } = await entitlementService.issueEntitlementForUser(userId);
    const [h, p, s] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        userId,
        plan: 'pro',
        status: 'active',
        aiMode: 'byok',
        tokenMetadata: { iss: config.entitlements.issuer, aud: config.entitlements.audience },
      }),
      'utf8'
    ).toString('base64url');
    const tampered = `${h}.${forgedPayload}.${s}`;

    assert.throws(
      () => verifySignedEntitlementToken(tampered, {
        publicKeyPem,
        expectedIssuer: config.entitlements.issuer,
        expectedAudience: config.entitlements.audience,
      }),
      /Invalid Ed25519 entitlement signature/
    );

    const otherKeyPair = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    assert.throws(
      () => verifySignedEntitlementToken(token, {
        publicKeyPem: otherKeyPair.publicKey,
        expectedIssuer: config.entitlements.issuer,
        expectedAudience: config.entitlements.audience,
      }),
      /Invalid Ed25519 entitlement signature/
    );

    // Mismatched or missing expectedAudience fails closed
    assert.throws(
      () => verifySignedEntitlementToken(token, {
        publicKeyPem,
        expectedIssuer: config.entitlements.issuer,
        expectedAudience: 'other-client',
      }),
      /Unexpected entitlement audience/
    );
    assert.throws(
      () => verifySignedEntitlementToken(token, {
        publicKeyPem,
        expectedIssuer: config.entitlements.issuer,
      }),
      /Unexpected entitlement audience/
    );

    // Signed legacy token missing `aud` fails closed even with valid signature
    const legacyNoAudToken = entitlementService.signPayload({
      userId,
      plan: 'pro',
      status: 'active',
      aiMode: 'byok',
      tokenMetadata: {
        alg: 'Ed25519',
        kid: config.entitlements.keyId,
        typ: 'codia-entitlement+jwt',
        iss: config.entitlements.issuer,
      },
    });
    assert.throws(
      () => verifySignedEntitlementToken(legacyNoAudToken, {
        publicKeyPem,
        expectedIssuer: config.entitlements.issuer,
        expectedAudience: config.entitlements.audience,
      }),
      /Unexpected entitlement audience/
    );
  });

  await t.test('evaluates past_due, grace_period, canceled, and expired entitlement transitions deterministically', () => {
    const nowMs = 1_700_000_000_000;
    const PRO_FEATURES = { ...PAID_FEATURE_MAP };
    const TEAM_FEATURES = { ...PAID_FEATURE_MAP };
    const FREE_FEATURES = { ...FREE_FEATURE_MAP };

    // Active within effective_until remains active
    const active = resolveEffectiveEntitlementState(
      {
        plan_code: 'pro',
        status: 'active',
        ai_mode: 'byok',
        features: PRO_FEATURES,
        quota: {},
        effective_until: new Date(nowMs + 10_000).toISOString(),
        grace_until: null,
      },
      nowMs,
      3600,
      86400
    );
    assert.strictEqual(active.status, 'active');
    assert.deepStrictEqual(active.features, PRO_FEATURES);
    assert.deepStrictEqual(active.quota, {});

    // Active past effective_until but within grace_until enters grace_period and preserves paid features/quota
    const grace = resolveEffectiveEntitlementState(
      {
        plan_code: 'pro',
        status: 'active',
        ai_mode: 'byok',
        features: PRO_FEATURES,
        quota: {},
        effective_until: new Date(nowMs - 10_000).toISOString(),
        grace_until: new Date(nowMs + 50_000).toISOString(),
      },
      nowMs,
      3600,
      86400
    );
    assert.strictEqual(grace.status, 'grace_period');
    assert.strictEqual(grace.plan, 'pro');
    assert.deepStrictEqual(grace.features, PRO_FEATURES);
    assert.deepStrictEqual(grace.quota, {});

    // past_due within grace_until enters grace_period and preserves paid features/quota
    const pastDueWithinGrace = resolveEffectiveEntitlementState(
      {
        plan_code: 'team',
        status: 'past_due',
        ai_mode: 'byok',
        features: TEAM_FEATURES,
        quota: {},
        effective_until: new Date(nowMs + 5_000).toISOString(),
        grace_until: new Date(nowMs + 60_000).toISOString(),
      },
      nowMs,
      3600,
      86400
    );
    assert.strictEqual(pastDueWithinGrace.status, 'grace_period');
    assert.strictEqual(pastDueWithinGrace.plan, 'team');
    assert.deepStrictEqual(pastDueWithinGrace.features, TEAM_FEATURES);
    assert.deepStrictEqual(pastDueWithinGrace.quota, {});

    // Past grace_until transitions to expired with free plan and canonical free features / empty quota
    const expired = resolveEffectiveEntitlementState(
      {
        plan_code: 'pro',
        status: 'past_due',
        ai_mode: 'byok',
        features: PRO_FEATURES,
        quota: {},
        effective_until: new Date(nowMs - 20_000).toISOString(),
        grace_until: new Date(nowMs - 5_000).toISOString(),
      },
      nowMs,
      3600,
      86400
    );
    assert.strictEqual(expired.status, 'expired');
    assert.strictEqual(expired.plan, 'free');
    assert.deepStrictEqual(expired.features, FREE_FEATURES);
    assert.deepStrictEqual(expired.quota, {});

    // Canceled strips paid features, enforces free BYOK-only features, empty quota, and free plan
    const canceled = resolveEffectiveEntitlementState(
      {
        plan_code: 'pro',
        status: 'canceled',
        ai_mode: 'byok',
        features: PRO_FEATURES,
        quota: {},
        effective_until: null,
        grace_until: null,
      },
      nowMs,
      3600,
      86400
    );
    assert.strictEqual(canceled.status, 'canceled');
    assert.strictEqual(canceled.plan, 'free');
    assert.deepStrictEqual(canceled.features, FREE_FEATURES);
    assert.deepStrictEqual(canceled.quota, {});

    // Unlicensed fallback has BYOK only and empty quota
    const unlicensed = resolveEffectiveEntitlementState(null, nowMs, 3600, 86400);
    assert.strictEqual(unlicensed.status, 'unlicensed');
    assert.strictEqual(unlicensed.plan, 'free');
    assert.deepStrictEqual(unlicensed.features, FREE_FEATURES);
    assert.deepStrictEqual(unlicensed.quota, {});
  });

  await t.test('signs canonical Free, Pro, and Team entitlements with empty quotas and rejects unknown product IDs', async () => {
    const { config: localConfig, publicKeyPem: localPublicKeyPem } = createTestEnvAndKeys();
    const localPool = new InMemoryPgPool();
    const entService = createEntitlementService({ pool: localPool, config: localConfig });
    const { resolveWebhookPlan } = require('../services/billing/plan-mapping.service');

    const freeUserId = '11111111-1111-4111-8111-111111111111';
    const proUserId = '22222222-2222-4222-8222-222222222222';
    const teamUserId = '33333333-3333-4333-8333-333333333333';

    localPool.entitlements.set(freeUserId, {
      user_id: freeUserId,
      plan_code: 'free',
      status: 'active',
      ai_mode: 'byok',
      features: localPool.plans.get('free').features,
      quota: localPool.plans.get('free').quota,
      effective_until: new Date(Date.now() + 86_400_000),
      grace_until: null,
    });
    localPool.entitlements.set(proUserId, {
      user_id: proUserId,
      plan_code: 'pro',
      status: 'active',
      ai_mode: 'byok',
      features: localPool.plans.get('pro').features,
      quota: localPool.plans.get('pro').quota,
      effective_until: new Date(Date.now() + 86_400_000),
      grace_until: null,
    });
    localPool.entitlements.set(teamUserId, {
      user_id: teamUserId,
      plan_code: 'team',
      status: 'active',
      ai_mode: 'byok',
      features: localPool.plans.get('team').features,
      quota: localPool.plans.get('team').quota,
      effective_until: new Date(Date.now() + 86_400_000),
      grace_until: null,
    });

    const freeIssued = await entService.issueEntitlementForUser(freeUserId);
    const proIssued = await entService.issueEntitlementForUser(proUserId);
    const teamIssued = await entService.issueEntitlementForUser(teamUserId);

    const freeClaims = verifySignedEntitlementToken(freeIssued.token, {
      publicKeyPem: localPublicKeyPem,
      expectedIssuer: localConfig.entitlements.issuer,
      expectedAudience: localConfig.entitlements.audience,
    });
    const proClaims = verifySignedEntitlementToken(proIssued.token, {
      publicKeyPem: localPublicKeyPem,
      expectedIssuer: localConfig.entitlements.issuer,
      expectedAudience: localConfig.entitlements.audience,
    });
    const teamClaims = verifySignedEntitlementToken(teamIssued.token, {
      publicKeyPem: localPublicKeyPem,
      expectedIssuer: localConfig.entitlements.issuer,
      expectedAudience: localConfig.entitlements.audience,
    });

    assert.deepStrictEqual(freeClaims.payload.features, { ...FREE_FEATURE_MAP });
    assert.deepStrictEqual(proClaims.payload.features, { ...PAID_FEATURE_MAP });
    assert.deepStrictEqual(teamClaims.payload.features, { ...PAID_FEATURE_MAP });
    assert.deepStrictEqual(freeClaims.payload.quota, {});
    assert.deepStrictEqual(proClaims.payload.quota, {});
    assert.deepStrictEqual(teamClaims.payload.quota, {});

    // Unknown/unmapped product IDs must fail closed (return null)
    const unknownPlan = await resolveWebhookPlan({
      db: localPool,
      config: localConfig,
      productId: 'pdt_unknown_enterprise_999',
    });
    assert.strictEqual(unknownPlan, null);

    // Non-numeric quota metadata (e.g. lifetimeLimit: false from migration 006) is stripped from signed token quota
    const sanitized = resolveEffectiveEntitlementState(
      {
        plan_code: 'pro',
        status: 'active',
        ai_mode: 'managed',
        features: { ...PAID_FEATURE_MAP },
        quota: { monthlyQuestions: 500, lifetimeLimit: false },
        effective_until: new Date(Date.now() + 86_400_000).toISOString(),
        grace_until: null,
      },
      Date.now(),
      3600,
      86400
    );
    assert.deepStrictEqual(sanitized.quota, { monthlyQuestions: 500 });
  });
});
