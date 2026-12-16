'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestEnvAndKeys, signWebhookPayload } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');

test('Dodo Webhook Raw Signature Verification, Idempotency & Subscription Transitions', async (t) => {
  const { config, webhookSecret } = createTestEnvAndKeys();
  const pool = new InMemoryPgPool();
  const userId = '22222222-3333-4444-8555-666666666666';
  pool.users.set(userId, { id: userId, email: 'sub@example.com', dodo_customer_id: null });

  const stubAuthService = {
    async verifyAccessToken() {
      return { userId, email: 'sub@example.com', role: 'authenticated' };
    },
    async upsertUserFromClaims() {
      return pool.users.get(userId);
    },
  };

  const app = createApp({
    config,
    pool,
    services: {
      authService: stubAuthService,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  function postSignedWebhook({ webhookId, timestampSec, rawBody, signatureOverride }) {
    const sig = signatureOverride || signWebhookPayload({
      webhookId,
      timestampSec,
      rawBody,
      secret: webhookSecret,
    });
    return fetch(`${baseUrl}/v1/webhooks/dodo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestampSec),
        'webhook-signature': sig,
      },
      body: rawBody,
    });
  }

  await t.test('rejects invalid signatures, stale timestamps, and malformed JSON bodies', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: 'subscription.active',
      data: {
        subscription_id: 'sub_test_001',
        customer_id: 'cus_test_001',
        product_id: 'pdt_test_pro_001',
        metadata: { codia_user_id: userId },
      },
    });

    const badSigRes = await postSignedWebhook({
      webhookId: 'msg_bad_sig',
      timestampSec: nowSec,
      rawBody,
      signatureOverride: 'v1,invalidSignatureBase64==',
    });
    assert.strictEqual(badSigRes.status, 401);
    assert.strictEqual(pool.webhookEvents.size, 0);

    const staleTsRes = await postSignedWebhook({
      webhookId: 'msg_stale',
      timestampSec: nowSec - 900,
      rawBody,
    });
    assert.strictEqual(staleTsRes.status, 401);

    const malformedRaw = '{invalid-json';
    const badJsonRes = await postSignedWebhook({
      webhookId: 'msg_bad_json',
      timestampSec: nowSec,
      rawBody: malformedRaw,
    });
    assert.strictEqual(badJsonRes.status, 400);
    assert.strictEqual(pool.webhookEvents.size, 0);
  });

  await t.test('activates subscription transactionally and ignores duplicate webhook-id deliveries', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const nextBilling = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
    // Deliberately use non-compact pretty JSON formatting to prove exact raw bytes are verified before JSON parsing
    const rawBody = JSON.stringify({
      type: 'subscription.active',
      data: {
        subscription_id: 'sub_test_001',
        customer_id: 'cus_test_001',
        product_id: 'pdt_test_pro_001',
        next_billing_date: nextBilling,
        metadata: { codia_user_id: userId },
      },
    }, null, 2);

    const res1 = await postSignedWebhook({
      webhookId: 'msg_active_1',
      timestampSec: nowSec,
      rawBody,
    });
    assert.strictEqual(res1.status, 200);
    const body1 = await res1.json();
    assert.strictEqual(body1.received, true);
    assert.strictEqual(body1.duplicate, false);
    assert.strictEqual(body1.subscriptionStatus, 'active');

    assert.strictEqual(pool.users.get(userId).dodo_customer_id, 'cus_test_001');
    assert.strictEqual(pool.subscriptions.get('sub_test_001').status, 'active');
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'pro');
    assert.strictEqual(pool.entitlements.get(userId).status, 'active');
    assert.deepStrictEqual(pool.entitlements.get(userId).features, {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    });

    // Duplicate delivery with identical webhook-id is idempotent
    const resDup = await postSignedWebhook({
      webhookId: 'msg_active_1',
      timestampSec: nowSec,
      rawBody,
    });
    assert.strictEqual(resDup.status, 200);
    const bodyDup = await resDup.json();
    assert.strictEqual(bodyDup.duplicate, true);
    assert.strictEqual(pool.webhookEvents.size, 1);
  });

  await t.test('handles lifecycle transitions: on_hold -> past_due, renewed -> active, cancelled -> canceled, expired -> expired', async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const paidFeatures = {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    };
    const freeFeatures = {
      byok_chat: true,
      screenshot_ocr: false,
      live_transcription: false,
      meeting_recap: false,
      resume_profile: false,
    };

    const transitions = [
      { id: 'msg_hold', ts: baseSec + 1, type: 'subscription.on_hold', expectedStatus: 'past_due', expectedPlan: 'pro', expectedFeatures: paidFeatures },
      { id: 'msg_renew', ts: baseSec + 2, type: 'subscription.renewed', expectedStatus: 'active', expectedPlan: 'pro', expectedFeatures: paidFeatures },
      { id: 'msg_cancel', ts: baseSec + 3, type: 'subscription.cancelled', expectedStatus: 'canceled', expectedPlan: 'free', expectedFeatures: freeFeatures },
      { id: 'msg_expire', ts: baseSec + 4, type: 'subscription.expired', expectedStatus: 'expired', expectedPlan: 'free', expectedFeatures: freeFeatures },
    ];

    for (const tr of transitions) {
      const rawBody = JSON.stringify({
        type: tr.type,
        data: {
          subscription_id: 'sub_test_001',
          customer_id: 'cus_test_001',
          product_id: 'pdt_test_pro_001',
        },
      });
      const res = await postSignedWebhook({ webhookId: tr.id, timestampSec: tr.ts, rawBody });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(pool.subscriptions.get('sub_test_001').status, tr.expectedStatus);
      assert.strictEqual(pool.entitlements.get(userId).status, tr.expectedStatus);
      assert.strictEqual(pool.entitlements.get(userId).plan_code, tr.expectedPlan);
      assert.deepStrictEqual(pool.entitlements.get(userId).features, tr.expectedFeatures);
    }
  });

  await t.test('processes subscription.plan_changed upgrades and downgrades transactionally and idempotently', async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const paidFeatures = {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    };
    const upgradeBody = JSON.stringify({
      type: 'subscription.plan_changed',
      timestamp: new Date((baseSec + 10) * 1000).toISOString(),
      data: {
        subscription_id: 'sub_test_001',
        customer_id: 'cus_test_001',
        product_id: 'pdt_test_team_001',
        status: 'active',
        next_billing_date: new Date((baseSec + 86400) * 1000).toISOString(),
      },
    });
    const upRes = await postSignedWebhook({ webhookId: 'msg_plan_up', timestampSec: baseSec + 10, rawBody: upgradeBody });
    assert.strictEqual(upRes.status, 200);
    const upJson = await upRes.json();
    assert.strictEqual(upJson.ignored, undefined);
    assert.strictEqual(pool.subscriptions.get('sub_test_001').plan_id, 3);
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'team');
    assert.deepStrictEqual(pool.entitlements.get(userId).features, paidFeatures);
    assert.deepStrictEqual(pool.entitlements.get(userId).quota, {});

    const replayUp = await postSignedWebhook({ webhookId: 'msg_plan_up', timestampSec: baseSec + 10, rawBody: upgradeBody });
    assert.strictEqual(replayUp.status, 200);
    assert.strictEqual((await replayUp.json()).duplicate, true);

    const downgradeBody = JSON.stringify({
      type: 'subscription.plan_changed',
      timestamp: new Date((baseSec + 20) * 1000).toISOString(),
      data: {
        subscription_id: 'sub_test_001',
        customer_id: 'cus_test_001',
        product_id: 'pdt_test_pro_001',
        status: 'active',
      },
    });
    const downRes = await postSignedWebhook({ webhookId: 'msg_plan_down', timestampSec: baseSec + 20, rawBody: downgradeBody });
    assert.strictEqual(downRes.status, 200);
    assert.strictEqual(pool.subscriptions.get('sub_test_001').plan_id, 2);
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'pro');
    assert.deepStrictEqual(pool.entitlements.get(userId).features, paidFeatures);
  });

  await t.test('supports env-only product mapping and rejects unknown product IDs without falling back to free', async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const proPlan = pool.plans.get('pro');
    const savedProdId = proPlan.dodo_product_id;
    proPlan.dodo_product_id = null;

    const envRes = await postSignedWebhook({
      webhookId: 'msg_env_only_prod',
      timestampSec: baseSec + 25,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 25) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_test_001',
          customer_id: 'cus_test_001',
          product_id: 'pdt_test_pro_001',
        },
      }),
    });
    assert.strictEqual(envRes.status, 200);
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'pro');

    const badProdRes = await postSignedWebhook({
      webhookId: 'msg_unknown_prod',
      timestampSec: baseSec + 26,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 26) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_test_001',
          customer_id: 'cus_test_001',
          product_id: 'pdt_unmapped_xyz',
        },
      }),
    });
    assert.strictEqual(badProdRes.status, 422);
    assert.strictEqual(pool.webhookEvents.has('msg_unknown_prod'), false);
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'pro');
    proPlan.dodo_product_id = savedProdId;
  });

  await t.test('enforces event.timestamp ordering against delayed retries and same-second transitions', async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const tNewer = new Date((baseSec + 40) * 1000).toISOString();
    const tOlder = new Date((baseSec + 30) * 1000).toISOString();

    // Newer cancellation applies at t+40
    const cancelRes = await postSignedWebhook({
      webhookId: 'msg_order_cancel',
      timestampSec: baseSec + 40,
      rawBody: JSON.stringify({
        type: 'subscription.cancelled',
        timestamp: tNewer,
        data: { subscription_id: 'sub_test_001', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001' },
      }),
    });
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(pool.subscriptions.get('sub_test_001').status, 'canceled');

    // Delayed retry of older active event carries a NEWER webhook-timestamp header (t+50)
    // but older event.timestamp (t+30); must be marked ignored_stale and NOT overwrite canceled.
    const delayedRetry = await postSignedWebhook({
      webhookId: 'msg_delayed_active',
      timestampSec: baseSec + 50,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: tOlder,
        data: { subscription_id: 'sub_test_001', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001' },
      }),
    });
    assert.strictEqual(delayedRetry.status, 200);
    assert.strictEqual((await delayedRetry.json()).stale, true);
    assert.strictEqual(pool.subscriptions.get('sub_test_001').status, 'canceled');
    assert.strictEqual(pool.webhookEvents.get('msg_delayed_active').processing_status, 'ignored_stale');

    // Same-second deterministic rule: active at t+60 then plan_changed at t+60 applies;
    // active arriving after cancelled at identical t+60 is rejected as stale.
    const sameSecIso = new Date((baseSec + 60) * 1000).toISOString();
    const resSub2 = await postSignedWebhook({
      webhookId: 'msg_same_sec_1',
      timestampSec: baseSec + 60,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: sameSecIso,
        data: { subscription_id: 'sub_same_sec', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001' },
      }),
    });
    assert.strictEqual(resSub2.status, 200);

    const resSameUpgrade = await postSignedWebhook({
      webhookId: 'msg_same_sec_2',
      timestampSec: baseSec + 60,
      rawBody: JSON.stringify({
        type: 'subscription.plan_changed',
        timestamp: sameSecIso,
        data: { subscription_id: 'sub_same_sec', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001', status: 'active' },
      }),
    });
    assert.strictEqual(resSameUpgrade.status, 200);
    assert.strictEqual(pool.subscriptions.get('sub_same_sec').plan_id, 3);

    await postSignedWebhook({
      webhookId: 'msg_same_sec_3',
      timestampSec: baseSec + 60,
      rawBody: JSON.stringify({
        type: 'subscription.cancelled',
        timestamp: sameSecIso,
        data: { subscription_id: 'sub_same_sec', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001' },
      }),
    });
    const outOfOrderSameSec = await postSignedWebhook({
      webhookId: 'msg_same_sec_4',
      timestampSec: baseSec + 60,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: sameSecIso,
        data: { subscription_id: 'sub_same_sec', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001' },
      }),
    });
    assert.strictEqual((await outOfOrderSameSec.json()).stale, true);
    assert.strictEqual(pool.subscriptions.get('sub_same_sec').status, 'canceled');
  });

  await t.test('prevents older subscription termination from overwriting newer active entitlement', async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    await postSignedWebhook({
      webhookId: 'msg_multi_old_act',
      timestampSec: baseSec + 70,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 70) * 1000).toISOString(),
        data: { subscription_id: 'sub_old_1', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001' },
      }),
    });
    await postSignedWebhook({
      webhookId: 'msg_multi_new_act',
      timestampSec: baseSec + 75,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 75) * 1000).toISOString(),
        data: { subscription_id: 'sub_new_2', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001' },
      }),
    });
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'team');

    // Old subscription cancels later at t+80; newer active team subscription remains authoritative
    await postSignedWebhook({
      webhookId: 'msg_multi_old_cancel',
      timestampSec: baseSec + 80,
      rawBody: JSON.stringify({
        type: 'subscription.cancelled',
        timestamp: new Date((baseSec + 80) * 1000).toISOString(),
        data: { subscription_id: 'sub_old_1', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001' },
      }),
    });
    assert.strictEqual(pool.subscriptions.get('sub_old_1').status, 'canceled');
    assert.strictEqual(pool.entitlements.get(userId).status, 'active');
    assert.strictEqual(pool.entitlements.get(userId).plan_code, 'team');
    assert.deepStrictEqual(pool.entitlements.get(userId).features, {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    });
  });

  await t.test('preserves paid features/quota during past_due grace window and revokes after grace expires', async () => {
    const { createEntitlementService } = require('../services/entitlements/entitlement.service');
    const entService = createEntitlementService({ pool, config });
    const baseSec = Math.floor(Date.now() / 1000);
    const holdAtMs = (baseSec + 90) * 1000;
    const paidFeatures = {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    };
    const freeFeatures = {
      byok_chat: true,
      screenshot_ocr: false,
      live_transcription: false,
      meeting_recap: false,
      resume_profile: false,
    };

    // Put active team subscription into past_due via on_hold webhook
    const holdRes = await postSignedWebhook({
      webhookId: 'msg_grace_hold',
      timestampSec: baseSec + 90,
      rawBody: JSON.stringify({
        type: 'subscription.on_hold',
        timestamp: new Date(holdAtMs).toISOString(),
        data: {
          subscription_id: 'sub_new_2',
          customer_id: 'cus_test_001',
          product_id: 'pdt_test_team_001',
        },
      }),
    });
    assert.strictEqual(holdRes.status, 200);
    assert.deepStrictEqual(pool.entitlements.get(userId).features, paidFeatures);
    assert.deepStrictEqual(pool.entitlements.get(userId).quota, {});

    // Inside configured grace window (86400s): status is grace_period and paid features/quota remain intact
    const withinGrace = await entService.issueEntitlementForUser(userId, { nowMs: holdAtMs + 60_000 });
    assert.strictEqual(withinGrace.entitlement.status, 'grace_period');
    assert.strictEqual(withinGrace.entitlement.plan, 'team');
    assert.deepStrictEqual(withinGrace.entitlement.features, paidFeatures);
    assert.deepStrictEqual(withinGrace.entitlement.quota, {});

    // After grace window expires: status becomes expired and features/quota + plan revoke
    const afterGrace = await entService.issueEntitlementForUser(userId, {
      nowMs: holdAtMs + (config.entitlements.graceSeconds + 60) * 1000,
    });
    assert.strictEqual(afterGrace.entitlement.status, 'expired');
    assert.strictEqual(afterGrace.entitlement.plan, 'free');
    assert.deepStrictEqual(afterGrace.entitlement.features, freeFeatures);
    assert.deepStrictEqual(afterGrace.entitlement.quota, {});
  });

  await t.test('marks ignored event types with processing_status ignored and handles conflicts safely at equal timestamps', async () => {
    const baseSec = Math.floor(Date.now() / 1000);

    // Unsupported event recorded as 'ignored', not 'processed', and remains idempotent on duplicate delivery
    const ignRaw = JSON.stringify({
      type: 'payment.succeeded',
      timestamp: new Date((baseSec + 95) * 1000).toISOString(),
      data: { payment_id: 'pay_123', customer_id: 'cus_test_001' },
    });
    const ignRes1 = await postSignedWebhook({ webhookId: 'msg_ignored_pay_1', timestampSec: baseSec + 95, rawBody: ignRaw });
    assert.strictEqual(ignRes1.status, 200);
    const ignJson1 = await ignRes1.json();
    assert.strictEqual(ignJson1.ignored, true);
    assert.strictEqual(pool.webhookEvents.get('msg_ignored_pay_1').processing_status, 'ignored');

    const ignRes2 = await postSignedWebhook({ webhookId: 'msg_ignored_pay_1', timestampSec: baseSec + 95, rawBody: ignRaw });
    assert.strictEqual(ignRes2.status, 200);
    assert.strictEqual((await ignRes2.json()).duplicate, true);
    assert.strictEqual(pool.webhookEvents.get('msg_ignored_pay_1').processing_status, 'ignored');

    // Equal-timestamp conflict order 1: team (lexicographically larger webhookId) arrives BEFORE pro -> fail closed to pro
    const eqIso1 = new Date((baseSec + 100) * 1000).toISOString();
    await postSignedWebhook({
      webhookId: 'msg_zzz_team_first',
      timestampSec: baseSec + 100,
      rawBody: JSON.stringify({
        type: 'subscription.plan_changed',
        timestamp: eqIso1,
        data: { subscription_id: 'sub_eq_1', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001', status: 'active' },
      }),
    });
    const resLower = await postSignedWebhook({
      webhookId: 'msg_aaa_pro_second',
      timestampSec: baseSec + 100,
      rawBody: JSON.stringify({
        type: 'subscription.plan_changed',
        timestamp: eqIso1,
        data: { subscription_id: 'sub_eq_1', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001', status: 'active' },
      }),
    });
    assert.strictEqual((await resLower.json()).stale, undefined);
    assert.strictEqual(pool.subscriptions.get('sub_eq_1').plan_id, 2);

    // Equal-timestamp conflict order 2: pro (smaller webhookId) arrives BEFORE team (larger webhookId) -> still stays pro
    const eqIso2 = new Date((baseSec + 105) * 1000).toISOString();
    await postSignedWebhook({
      webhookId: 'msg_001_pro_first',
      timestampSec: baseSec + 105,
      rawBody: JSON.stringify({
        type: 'subscription.plan_changed',
        timestamp: eqIso2,
        data: { subscription_id: 'sub_eq_2', customer_id: 'cus_test_001', product_id: 'pdt_test_pro_001', status: 'active' },
      }),
    });
    const resHigherConflict = await postSignedWebhook({
      webhookId: 'msg_999_team_second',
      timestampSec: baseSec + 105,
      rawBody: JSON.stringify({
        type: 'subscription.plan_changed',
        timestamp: eqIso2,
        data: { subscription_id: 'sub_eq_2', customer_id: 'cus_test_001', product_id: 'pdt_test_team_001', status: 'active' },
      }),
    });
    assert.strictEqual((await resHigherConflict.json()).stale, true);
    assert.strictEqual(pool.subscriptions.get('sub_eq_2').plan_id, 2);
  });

  await t.test('reconciles unresolved checkout attempts strictly on exact UUID match and discovers migrations 001..011 in order', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const migrations = fs.readdirSync(path.join(__dirname, '../db/migrations')).filter((f) => f.endsWith('.sql')).sort();
    assert.deepStrictEqual(migrations, [
      '001_initial_schema.sql',
      '002_checkout_locks.sql',
      '003_checkout_attempt_outcomes.sql',
      '004_checkout_dispatched_state.sql',
      '005_canonical_plan_features.sql',
      '006_managed_ai_quotas.sql',
      '007_history_storage_and_offers.sql',
      '008_sessions_and_recaps.sql',
      '009_user_ai_context.sql',
      '010_resume_file_name.sql',
      '011_resume_file_binary.sql',
    ]);

    const attemptUser = 'eeeeeeee-1111-4111-8111-111111111111';
    const currentAttemptUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const oldAttemptUuid = 'bbbbbbbb-1111-4111-8111-111111111111';

    pool.users.set(attemptUser, { id: attemptUser, email: 'rec@example.com', dodo_customer_id: 'cus_reconciled_1' });
    pool.checkoutAttempts.set(attemptUser, {
      user_id: attemptUser,
      attempt_token: currentAttemptUuid,
      plan_code: 'pro',
      status: 'reconciliation_required',
      expires_at_ms: Date.now() + 30_000,
    });

    const baseSec = Math.floor(Date.now() / 1000);

    // 1. Unrelated active/renewed webhook (missing codia_attempt_id) MUST NOT clear unresolved lock
    const unrelatedRes = await postSignedWebhook({
      webhookId: 'msg_rec_unrelated_1',
      timestampSec: baseSec + 106,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 106) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_unrelated_existing',
          customer_id: 'cus_reconciled_1',
          product_id: 'pdt_test_pro_001',
        },
      }),
    });
    assert.strictEqual(unrelatedRes.status, 200);
    assert.strictEqual(pool.checkoutAttempts.get(attemptUser)?.attempt_token, currentAttemptUuid);

    // 2. Empty and malformed non-UUID codia_attempt_id MUST NOT crash webhook or clear unresolved lock
    for (const [idx, badAttempt] of ['', 'not-a-uuid', '12345'].entries()) {
      const badMetaRes = await postSignedWebhook({
        webhookId: `msg_rec_bad_meta_${idx}`,
        timestampSec: baseSec + 107 + idx,
        rawBody: JSON.stringify({
          type: 'subscription.renewed',
          timestamp: new Date((baseSec + 107 + idx) * 1000).toISOString(),
          data: {
            subscription_id: 'sub_unrelated_existing',
            customer_id: 'cus_reconciled_1',
            product_id: 'pdt_test_pro_001',
            metadata: { codia_attempt_id: badAttempt },
          },
        }),
      });
      assert.strictEqual(badMetaRes.status, 200);
      assert.strictEqual(pool.checkoutAttempts.get(attemptUser)?.attempt_token, currentAttemptUuid);
    }

    // 3. Old/different attempt UUID MUST NOT clear newer attempt
    const oldMetaRes = await postSignedWebhook({
      webhookId: 'msg_rec_old_uuid',
      timestampSec: baseSec + 111,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 111) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_reconciled_1',
          customer_id: 'cus_reconciled_1',
          product_id: 'pdt_test_pro_001',
          metadata: { codia_attempt_id: oldAttemptUuid },
        },
      }),
    });
    assert.strictEqual(oldMetaRes.status, 200);
    assert.strictEqual(pool.checkoutAttempts.get(attemptUser)?.attempt_token, currentAttemptUuid);

    // 4. Stale webhook carrying exact UUID MUST NOT reconcile either
    const staleExactRes = await postSignedWebhook({
      webhookId: 'msg_rec_stale_exact',
      timestampSec: baseSec + 112,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 100) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_reconciled_1',
          customer_id: 'cus_reconciled_1',
          product_id: 'pdt_test_pro_001',
          metadata: { codia_attempt_id: currentAttemptUuid },
        },
      }),
    });
    assert.strictEqual(staleExactRes.status, 200);
    assert.strictEqual((await staleExactRes.json()).stale, true);
    assert.strictEqual(pool.checkoutAttempts.get(attemptUser)?.attempt_token, currentAttemptUuid);

    // 5. Non-stale verified webhook carrying exact matching UUID reconciles and clears the lock
    const recRes = await postSignedWebhook({
      webhookId: 'msg_reconcile_webhook_1',
      timestampSec: baseSec + 113,
      rawBody: JSON.stringify({
        type: 'subscription.active',
        timestamp: new Date((baseSec + 113) * 1000).toISOString(),
        data: {
          subscription_id: 'sub_reconciled_1',
          customer_id: 'cus_reconciled_1',
          product_id: 'pdt_test_pro_001',
          metadata: {
            codia_user_id: attemptUser,
            codia_attempt_id: currentAttemptUuid,
          },
        },
      }),
    });
    assert.strictEqual(recRes.status, 200);
    assert.strictEqual(pool.checkoutAttempts.has(attemptUser), false);
    assert.strictEqual(pool.entitlements.get(attemptUser).status, 'active');
    assert.strictEqual(pool.entitlements.get(attemptUser).plan_code, 'pro');
  });
});
