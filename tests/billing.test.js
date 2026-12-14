'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createDodoClient } = require('../services/billing/dodo-client.service');
const { createApp } = require('../app');

test('Billing Checkout & Customer Portal Authorization and Contract Validation', async (t) => {
  const { config } = createTestEnvAndKeys();
  const pool = new InMemoryPgPool();
  const userId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  const stubAuthService = {
    async verifyAccessToken(token) {
      if (token === 'valid-user-token') {
        return { userId, email: 'buyer@example.com', role: 'authenticated', sessionId: 's-1' };
      }
      if (token.startsWith('valid-user:')) {
        const customId = token.slice('valid-user:'.length);
        return { userId: customId, email: `${customId}@example.com`, role: 'authenticated', sessionId: `s-${customId}` };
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

  const dodoRequests = [];
  const mockFetch = async (url, init) => {
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    dodoRequests.push({ url, headers: init.headers, body: parsedBody });
    if (url.endsWith('/checkouts')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { session_id: 'cks_test_123', checkout_url: 'https://test.checkout.dodopayments.com/session/cks_test_123' };
        },
      };
    }
    if (url.includes('/customer-portal/session')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { link: 'https://test.dodopayments.com/portal/sess_portal_1' };
        },
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const dodoClient = createDodoClient(config, { fetch: mockFetch });
  const app = createApp({
    config,
    pool,
    services: {
      authService: stubAuthService,
      dodoClient,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await t.test('rejects unauthorized checkout and portal requests', async () => {
    const checkoutUnauth = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(checkoutUnauth.status, 401);

    const portalUnauth = await fetch(`${baseUrl}/v1/billing/portal-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(portalUnauth.status, 401);
  });

  await t.test('rejects client-supplied userId, price, productId, status, or untrusted returnUrl', async () => {
    for (const badBody of [
      { plan: 'pro', userId: 'attacker-id' },
      { plan: 'pro', price: 0 },
      { plan: 'pro', productId: 'pdt_attacker' },
      { plan: 'pro', status: 'active' },
      { plan: 'enterprise' },
      { plan: 'pro', returnUrl: 'https://evil.example/steal' },
    ]) {
      const res = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(badBody),
      });
      assert.strictEqual(res.status, 400);
    }
    assert.strictEqual(dodoRequests.length, 0);
  });

  await t.test('creates Dodo Test Mode checkout session without granting entitlement early', async () => {
    const res = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ plan: 'pro', returnUrl: 'https://codia.example.com/billing/return' }),
    });
    assert.strictEqual(res.status, 201);
    const json = await res.json();
    assert.strictEqual(json.sessionId, 'cks_test_123');
    assert.strictEqual(json.checkoutUrl, 'https://test.checkout.dodopayments.com/session/cks_test_123');

    assert.strictEqual(dodoRequests.length, 1);
    assert.strictEqual(dodoRequests[0].url, 'https://test.dodopayments.com/checkouts');
    assert.strictEqual(dodoRequests[0].body.product_cart[0].product_id, 'pdt_test_pro_001');
    assert.strictEqual(dodoRequests[0].body.metadata.codia_user_id, userId);

    // Crucial invariant: checkout creation alone NEVER creates an active entitlement
    assert.strictEqual(pool.entitlements.has(userId), false);
  });

  await t.test('portal session requires linked dodo_customer_id and calls Dodo Customer Portal API', async () => {
    const resBeforeLink = await fetch(`${baseUrl}/v1/billing/portal-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.strictEqual(resBeforeLink.status, 404);

    // Simulate customer linked via prior verified webhook
    pool.users.get(userId).dodo_customer_id = 'cus_test_789';

    const resAfterLink = await fetch(`${baseUrl}/v1/billing/portal-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ returnUrl: 'https://codia.example.com/billing/return' }),
    });
    assert.strictEqual(resAfterLink.status, 200);
    const body = await resAfterLink.json();
    assert.strictEqual(body.url, 'https://test.dodopayments.com/portal/sess_portal_1');
    assert.strictEqual(
      dodoRequests[1].url,
      'https://test.dodopayments.com/customers/cus_test_789/customer-portal/session?return_url=https%3A%2F%2Fcodia.example.com%2Fbilling%2Freturn'
    );
    assert.strictEqual(dodoRequests[1].body, undefined);
    assert.strictEqual(dodoRequests[1].headers['Content-Type'], undefined);
  });

  await t.test('blocks duplicate checkout when active subscription exists and attaches existing customer_id after cancel', async () => {
    pool.subscriptions.set('sub_existing_active', {
      id: 99,
      user_id: userId,
      plan_id: 2,
      dodo_subscription_id: 'sub_existing_active',
      dodo_customer_id: 'cus_test_789',
      dodo_product_id: 'pdt_test_pro_001',
      status: 'active',
    });

    const dupRes = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ plan: 'team' }),
    });
    assert.strictEqual(dupRes.status, 409);
    const dupBody = await dupRes.json();
    assert.strictEqual(dupBody.error.code, 'SUBSCRIPTION_ALREADY_ACTIVE');

    // After cancellation, user can check out again and existing dodo_customer_id is attached
    pool.subscriptions.get('sub_existing_active').status = 'canceled';
    const proPlan = pool.plans.get('pro');
    const savedProdId = proPlan.dodo_product_id;
    proPlan.dodo_product_id = null; // Also verify env-only product ID works cleanly

    const reRes = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(reRes.status, 201);
    const lastReq = dodoRequests[dodoRequests.length - 1];
    assert.strictEqual(lastReq.body.product_cart[0].product_id, 'pdt_test_pro_001');
    assert.strictEqual(lastReq.body.customer.customer_id, 'cus_test_789');

    // Mismatch between DB product_id and env product_id fails closed
    proPlan.dodo_product_id = 'pdt_different_from_env';
    const mismatchRes = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(mismatchRes.status, 503);
    proPlan.dodo_product_id = savedProdId;
  });

  await t.test('evaluates past_due checkout eligibility across active, expired, and missing grace windows', async () => {
    const uActiveGrace = 'bbbbbbbb-1111-4111-8111-111111111111';
    const uExpiredGrace = 'bbbbbbbb-2222-4222-8222-222222222222';
    const uMissingGrace = 'bbbbbbbb-3333-4333-8333-333333333333';
    const uTrialing = 'bbbbbbbb-4444-4444-8444-444444444444';

    // Active grace past_due -> blocked (409)
    pool.subscriptions.set('sub_grace_active', {
      id: 201,
      user_id: uActiveGrace,
      plan_id: 2,
      dodo_subscription_id: 'sub_grace_active',
      status: 'past_due',
    });
    pool.entitlements.set(uActiveGrace, {
      user_id: uActiveGrace,
      source_subscription_id: 201,
      status: 'past_due',
      grace_until: new Date(Date.now() + 60_000).toISOString(),
    });
    const resActiveGrace = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer valid-user:${uActiveGrace}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(resActiveGrace.status, 409);
    assert.strictEqual((await resActiveGrace.json()).error.code, 'SUBSCRIPTION_ALREADY_ACTIVE');

    // Expired grace past_due -> allowed (201)
    pool.subscriptions.set('sub_grace_expired', {
      id: 202,
      user_id: uExpiredGrace,
      plan_id: 2,
      dodo_subscription_id: 'sub_grace_expired',
      status: 'past_due',
    });
    pool.entitlements.set(uExpiredGrace, {
      user_id: uExpiredGrace,
      source_subscription_id: 202,
      status: 'past_due',
      grace_until: new Date(Date.now() - 60_000).toISOString(),
    });
    const resExpiredGrace = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer valid-user:${uExpiredGrace}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(resExpiredGrace.status, 201);

    // Missing grace_until past_due -> allowed (201)
    pool.subscriptions.set('sub_grace_missing', {
      id: 203,
      user_id: uMissingGrace,
      plan_id: 2,
      dodo_subscription_id: 'sub_grace_missing',
      status: 'past_due',
    });
    pool.entitlements.set(uMissingGrace, {
      user_id: uMissingGrace,
      source_subscription_id: 203,
      status: 'past_due',
      grace_until: null,
    });
    const resMissingGrace = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer valid-user:${uMissingGrace}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(resMissingGrace.status, 201);

    // Trialing -> blocked (409)
    pool.subscriptions.set('sub_trialing_1', {
      id: 204,
      user_id: uTrialing,
      plan_id: 2,
      dodo_subscription_id: 'sub_trialing_1',
      status: 'trialing',
    });
    const resTrialing = await fetch(`${baseUrl}/v1/billing/checkout-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer valid-user:${uTrialing}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.strictEqual(resTrialing.status, 409);
  });

  await t.test('prevents concurrent duplicate checkout sessions via DB lease and releases lock on failure', async () => {
    const raceUser = 'cccccccc-1111-4111-8111-111111111111';
    const racePool = new InMemoryPgPool();
    let releaseFirstFetch;
    let firstFetchEntered;
    const enteredPromise = new Promise((resolve) => { firstFetchEntered = resolve; });
    const gatePromise = new Promise((resolve) => { releaseFirstFetch = resolve; });

    let callCount = 0;
    let openTxDuringHttp = false;
    let failNextCall = false;
    const capturedAttempts = [];

    const concurrentFetch = async (url, init) => {
      callCount += 1;
      const body = init.body ? JSON.parse(init.body) : undefined;
      capturedAttempts.push(body?.metadata?.codia_attempt_id || null);
      if (racePool.txSnapshot !== null) {
        openTxDuringHttp = true;
      }
      if (callCount === 1) {
        firstFetchEntered();
        await gatePromise;
      }
      if (failNextCall) {
        return { ok: false, status: 400, async json() { return { error: 'definite validation error' }; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            session_id: `cks_race_${callCount}`,
            checkout_url: `https://test.checkout.dodopayments.com/session/cks_race_${callCount}`,
          };
        },
      };
    };

    const raceApp = createApp({
      config,
      pool: racePool,
      services: {
        authService: stubAuthService,
        dodoClient: createDodoClient(config, { fetch: concurrentFetch }),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      },
    });
    const raceSrv = raceApp.listen(0);
    const raceUrl = `http://127.0.0.1:${raceSrv.address().port}`;
    try {
      const req1Promise = fetch(`${raceUrl}/v1/billing/checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer valid-user:${raceUser}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pro' }),
      });

      await enteredPromise;
      assert.strictEqual(racePool.checkoutAttempts.has(raceUser), true);
      assert.strictEqual(racePool.checkoutAttempts.get(raceUser).status, 'dispatched');
      assert.strictEqual(openTxDuringHttp, false);

      // Second concurrent request arrives while first HTTP call is still in flight
      const res2 = await fetch(`${raceUrl}/v1/billing/checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer valid-user:${raceUser}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pro' }),
      });
      assert.strictEqual(res2.status, 409);
      assert.strictEqual((await res2.json()).error.code, 'CHECKOUT_IN_PROGRESS');
      assert.strictEqual(callCount, 1);

      releaseFirstFetch();
      const res1 = await req1Promise;
      assert.strictEqual(res1.status, 201);
      assert.strictEqual(Boolean(capturedAttempts[0]), true);
      assert.strictEqual(racePool.checkoutAttempts.has(raceUser), false);

      // Verify definite 4xx provider rejection releases DB lock so user can retry immediately
      failNextCall = true;
      const failRes = await fetch(`${raceUrl}/v1/billing/checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer valid-user:${raceUser}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pro' }),
      });
      assert.strictEqual(failRes.status, 400);
      assert.strictEqual(racePool.checkoutAttempts.has(raceUser), false);

      failNextCall = false;
      const retryRes = await fetch(`${raceUrl}/v1/billing/checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer valid-user:${raceUser}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pro' }),
      });
      assert.strictEqual(retryRes.status, 201);
    } finally {
      releaseFirstFetch?.();
      await new Promise((resolve) => raceSrv.close(resolve));
    }
  });

  await t.test('covers complete 15s HTTP timeout across slow headers, slow body, aborts, malformed JSON, network failures, stale fencing, and reconciliation', async (st) => {
    const {
      acquireCheckoutLock,
      releaseCheckoutLock,
      markCheckoutReconciliationRequired,
      reconcileCheckoutAttempt,
    } = require('../services/billing/checkout-lock.service');

    // 1. Default 15s timeout aborts slow response body (not just headers) using mock timers
    await st.test('aborts slow response body exceeding default 15s timeout as ambiguous outcome', async (mt) => {
      mt.mock.timers.enable({ apis: ['setTimeout'] });
      const bodyHungClient = createDodoClient(config, {
        fetch: async (_url, init) => ({
          ok: true,
          status: 200,
          // Headers resolve immediately, body parsing never resolves unless aborted
          json: () => new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            }, { once: true });
          }),
        }),
      });

      const pending = bodyHungClient.createCheckoutSession({
        productId: 'pdt_test_pro_001',
        userId: 'u-timeout-15s',
        email: 'u@example.com',
        returnUrl: 'https://codia.example.com/billing/return',
        planCode: 'pro',
        attemptToken: 'att-15s',
      });

      // Wait a microtask so fetch resolves headers and readJsonWithAbortSignal starts
      await Promise.resolve();
      mt.mock.timers.tick(15000);

      await assert.rejects(pending, (err) => {
        assert.strictEqual(err.code, 'BILLING_UNAVAILABLE');
        assert.strictEqual(err.status, 502);
        assert.strictEqual(err.ambiguousOutcome, true);
        return true;
      });
      mt.mock.timers.reset();
    });

    // 2. Abort during body parsing when stream ignores signal directly (readJsonWithAbortSignal listener)
    await st.test('aborts stalled body json() even if underlying response.json() ignores signal', async () => {
      const stalledJsonClient = createDodoClient(config, {
        timeoutMs: 25,
        fetch: async () => ({
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
        }),
      });
      await assert.rejects(
        stalledJsonClient.createCheckoutSession({
          productId: 'pdt_test_pro_001',
          userId: 'u-stalled-json',
          email: 'u@example.com',
          returnUrl: 'https://codia.example.com/billing/return',
          planCode: 'pro',
          attemptToken: 'att-stalled',
        }),
        (err) => err.code === 'BILLING_UNAVAILABLE' && err.ambiguousOutcome === true
      );
    });

    // 3. Slow response headers exceeding timeout vs within timeout
    await st.test('aborts slow response headers and succeeds within timeout', async () => {
      const slowHeadersFail = createDodoClient(config, {
        timeoutMs: 20,
        fetch: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        }),
      });
      await assert.rejects(
        slowHeadersFail.createCheckoutSession({
          productId: 'pdt_test_pro_001',
          userId: 'u-slow-hdr',
          email: 'u@example.com',
          returnUrl: 'https://codia.example.com/billing/return',
          planCode: 'pro',
        }),
        (err) => err.code === 'BILLING_UNAVAILABLE' && err.ambiguousOutcome === true
      );

      const fastEnoughClient = createDodoClient(config, {
        timeoutMs: 200,
        fetch: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return {
            ok: true,
            status: 200,
            async json() {
              await new Promise((r) => setTimeout(r, 15));
              return {
                session_id: 'cks_slow_ok',
                checkout_url: 'https://test.checkout.dodopayments.com/session/cks_slow_ok',
              };
            },
          };
        },
      });
      const ok = await fastEnoughClient.createCheckoutSession({
        productId: 'pdt_test_pro_001',
        userId: 'u-slow-ok',
        email: 'u@example.com',
        returnUrl: 'https://codia.example.com/billing/return',
        planCode: 'pro',
      });
      assert.strictEqual(ok.sessionId, 'cks_slow_ok');
    });

    // 4. Malformed 200 JSON -> ambiguous; malformed 400 JSON -> definite; network error -> ambiguous
    await st.test('classifies malformed 200 JSON and network errors as ambiguous vs 4xx rejections as definite', async () => {
      const bad200Client = createDodoClient(config, {
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError('Unexpected token'); },
        }),
      });
      await assert.rejects(
        bad200Client.createCheckoutSession({
          productId: 'pdt_test_pro_001',
          userId: 'u-bad200',
          email: 'u@example.com',
          returnUrl: 'https://codia.example.com/billing/return',
          planCode: 'pro',
        }),
        (err) => err.code === 'CHECKOUT_FAILED' && err.status === 502 && err.ambiguousOutcome === true
      );

      const bad400Client = createDodoClient(config, {
        fetch: async () => ({
          ok: false,
          status: 422,
          json: async () => { throw new SyntaxError('invalid json'); },
        }),
      });
      await assert.rejects(
        bad400Client.createCheckoutSession({
          productId: 'pdt_test_pro_001',
          userId: 'u-bad422',
          email: 'u@example.com',
          returnUrl: 'https://codia.example.com/billing/return',
          planCode: 'pro',
        }),
        (err) => err.code === 'CHECKOUT_FAILED' && err.status === 400 && err.ambiguousOutcome === false
      );

      const netFailClient = createDodoClient(config, {
        fetch: async () => { throw new Error('ECONNRESET after write'); },
      });
      await assert.rejects(
        netFailClient.createCheckoutSession({
          productId: 'pdt_test_pro_001',
          userId: 'u-neterr',
          email: 'u@example.com',
          returnUrl: 'https://codia.example.com/billing/return',
          planCode: 'pro',
        }),
        (err) => err.code === 'BILLING_UNAVAILABLE' && err.ambiguousOutcome === true
      );
    });

    // 5. Ambiguous outcome persists reconciliation_required, blocks retries, prevents stale fencing corruption, and reconciles cleanly
    await st.test('persists reconciliation_required on ambiguous timeout, blocks retries, prevents stale deletion/overwrite, and reconciles', async () => {
      const ambPool = new InMemoryPgPool();
      const ambUser = 'dddddddd-1111-4111-8111-111111111111';
      let providerMode = 'timeout';
      let providerCalls = 0;

      const ambApp = createApp({
        config,
        pool: ambPool,
        services: {
          authService: stubAuthService,
          dodoClient: createDodoClient(config, {
            timeoutMs: 25,
            fetch: async () => {
              providerCalls += 1;
              if (providerMode === 'timeout') {
                return { ok: true, status: 200, json: () => new Promise(() => {}) };
              }
              if (providerMode === 'network_error') {
                throw new Error('socket hang up');
              }
              return {
                ok: true,
                status: 200,
                async json() {
                  return {
                    session_id: 'cks_after_reconcile',
                    checkout_url: 'https://test.checkout.dodopayments.com/session/cks_after_reconcile',
                  };
                },
              };
            },
          }),
          logger: { info: () => {}, warn: () => {}, error: () => {} },
        },
      });
      const ambSrv = ambApp.listen(0);
      const ambUrl = `http://127.0.0.1:${ambSrv.address().port}`;
      try {
        // First request times out on response body -> ambiguous -> reconciliation_required
        const resTimeout = await fetch(`${ambUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${ambUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(resTimeout.status, 502);
        assert.strictEqual(providerCalls, 1);

        const attemptRow = ambPool.checkoutAttempts.get(ambUser);
        assert.strictEqual(attemptRow.status, 'reconciliation_required');
        const originalToken = attemptRow.attempt_token;
        assert.strictEqual(ambPool.entitlements.has(ambUser), false);

        // Retry is blocked without hitting Dodo again
        providerMode = 'ok';
        const resBlocked = await fetch(`${ambUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${ambUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(resBlocked.status, 409);
        assert.strictEqual((await resBlocked.json()).error.code, 'CHECKOUT_RECONCILIATION_REQUIRED');
        assert.strictEqual(providerCalls, 1);

        // Stale token cannot delete or overwrite an active/current attempt
        const staleTokenUuid = '99999999-9999-4999-8999-999999999999';
        const staleRelease = await releaseCheckoutLock({ db: ambPool, userId: ambUser, attemptToken: staleTokenUuid });
        assert.strictEqual(staleRelease, false);
        const staleMark = await markCheckoutReconciliationRequired({
          db: ambPool,
          userId: ambUser,
          attemptToken: staleTokenUuid,
          errorCode: 'STALE',
          reason: 'should not overwrite',
        });
        assert.strictEqual(staleMark, false);
        assert.strictEqual(ambPool.checkoutAttempts.get(ambUser).attempt_token, originalToken);

        // After manual/operator reconciliation clears the scoped attemptToken, network error also quarantines, and reconciliation restores checkout
        const reconciled = await reconcileCheckoutAttempt({ db: ambPool, userId: ambUser, attemptToken: originalToken });
        assert.strictEqual(reconciled, true);
        assert.strictEqual(ambPool.checkoutAttempts.has(ambUser), false);

        // Verify network failure after dispatch also sets reconciliation_required
        providerMode = 'network_error';
        const resNetErr = await fetch(`${ambUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${ambUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(resNetErr.status, 502);
        const netErrRow = ambPool.checkoutAttempts.get(ambUser);
        assert.strictEqual(netErrRow.status, 'reconciliation_required');

        // Missing or non-UUID attemptToken cannot clear reconciliation_required; exact UUID reconciles it
        assert.strictEqual(await reconcileCheckoutAttempt({ db: ambPool, userId: ambUser }), false);
        assert.strictEqual(await reconcileCheckoutAttempt({ db: ambPool, userId: ambUser, attemptToken: 'bad-uuid' }), false);
        assert.strictEqual(ambPool.checkoutAttempts.has(ambUser), true);
        assert.strictEqual(await reconcileCheckoutAttempt({ db: ambPool, userId: ambUser, attemptToken: netErrRow.attempt_token }), true);

        providerMode = 'ok';
        const resRecovered = await fetch(`${ambUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${ambUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(resRecovered.status, 201);

        // Expired pre-dispatch lease (in_progress, expires_at < NOW) recovers safely on new attempt
        const oldExpiredUuid = '12121212-1212-4121-8121-121212121212';
        const freshUuid = '34343434-3434-4343-8343-343434343434';
        ambPool.checkoutAttempts.set(ambUser, {
          user_id: ambUser,
          attempt_token: oldExpiredUuid,
          plan_code: 'pro',
          status: 'in_progress',
          expires_at_ms: Date.now() - 1000,
        });
        const newAcquire = await acquireCheckoutLock({
          db: ambPool,
          userId: ambUser,
          attemptToken: freshUuid,
          planCode: 'team',
          ttlSeconds: 30,
        });
        assert.strictEqual(newAcquire.acquired, true);
        assert.strictEqual(newAcquire.attemptToken, freshUuid);
        assert.strictEqual(await releaseCheckoutLock({ db: ambPool, userId: ambUser, attemptToken: oldExpiredUuid }), false);
        assert.strictEqual(ambPool.checkoutAttempts.get(ambUser).attempt_token, freshUuid);
        assert.strictEqual(await releaseCheckoutLock({ db: ambPool, userId: ambUser, attemptToken: freshUuid }), true);

        // Crash after dispatch (dispatched + expired TTL) remains durably blocked and CANNOT be overwritten
        const crashedDispatchedUuid = '56565656-5656-4565-8565-565656565656';
        ambPool.checkoutAttempts.set(ambUser, {
          user_id: ambUser,
          attempt_token: crashedDispatchedUuid,
          plan_code: 'pro',
          status: 'dispatched',
          expires_at_ms: Date.now() - 120_000,
        });
        const blockedAfterCrash = await acquireCheckoutLock({
          db: ambPool,
          userId: ambUser,
          attemptToken: '78787878-7878-4787-8787-787878787878',
          planCode: 'pro',
          ttlSeconds: 30,
        });
        assert.strictEqual(blockedAfterCrash.acquired, false);
        assert.strictEqual(blockedAfterCrash.blockingStatus, 'dispatched');
        assert.strictEqual(ambPool.checkoutAttempts.get(ambUser).attempt_token, crashedDispatchedUuid);

        const resBlockedAfterCrash = await fetch(`${ambUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${ambUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(resBlockedAfterCrash.status, 409);
        assert.strictEqual((await resBlockedAfterCrash.json()).error.code, 'CHECKOUT_RECONCILIATION_REQUIRED');
        assert.strictEqual(ambPool.checkoutAttempts.get(ambUser).attempt_token, crashedDispatchedUuid);
      } finally {
        await new Promise((resolve) => ambSrv.close(resolve));
      }
    });

    await st.test('sanitizes unresolved_reason before DB persistence and logs sanitized warning when marking reconciliation fails', async () => {
      const sanPool = new InMemoryPgPool();
      const sanUser = 'eeeeeeee-2222-4222-8222-222222222222';
      const tok = 'abababab-1111-4111-8111-111111111111';
      await acquireCheckoutLock({ db: sanPool, userId: sanUser, attemptToken: tok, planCode: 'pro', ttlSeconds: 30 });
      await markCheckoutReconciliationRequired({
        db: sanPool,
        userId: sanUser,
        attemptToken: tok,
        errorCode: 'BILLING_UNAVAILABLE',
        reason: 'Failed calling https://test.checkout.dodopayments.com/session/secret_url with dp_test_secretvalue123456 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sigPart1234567890',
      });
      const storedReason = sanPool.checkoutAttempts.get(sanUser).unresolved_reason;
      assert.strictEqual(storedReason.includes('https://'), false);
      assert.strictEqual(storedReason.includes('dp_test_secretvalue123456'), false);
      assert.strictEqual(storedReason.includes('eyJhbGciOiJIUzI1NiJ9'), false);

      // Simulate DB update failure during markCheckoutReconciliationRequired and verify sanitized warning log
      const { createLogger } = require('../services/logger.service');
      const warnLines = [];
      const testLogger = createLogger({ log: () => {}, warn: (s) => warnLines.push(s), error: () => {} });
      const failMarkPool = new InMemoryPgPool();
      const origQuery = failMarkPool.query.bind(failMarkPool);
      failMarkPool.query = async (sql, params) => {
        if (String(sql).includes("SET status = 'reconciliation_required'")) {
          throw new Error('pg write failed with dp_test_leakshouldredact1234 and https://secret.example/x');
        }
        return origQuery(sql, params);
      };

      const logApp = createApp({
        config,
        pool: failMarkPool,
        services: {
          authService: stubAuthService,
          dodoClient: createDodoClient(config, {
            timeoutMs: 25,
            fetch: async () => { throw new Error('network drop'); },
          }),
          logger: testLogger,
        },
      });
      const logSrv = logApp.listen(0);
      const logUrl = `http://127.0.0.1:${logSrv.address().port}`;
      try {
        const res = await fetch(`${logUrl}/v1/billing/checkout-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer valid-user:${sanUser}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'pro' }),
        });
        assert.strictEqual(res.status, 502);
        // Attempt remains durably blocked in 'dispatched' even if updating to reconciliation_required failed
        assert.strictEqual(failMarkPool.checkoutAttempts.get(sanUser).status, 'dispatched');
        assert.strictEqual(warnLines.length >= 1, true);
        assert.strictEqual(warnLines.some((l) => l.includes('Failed to persist checkout reconciliation_required state')), true);
        assert.strictEqual(warnLines.some((l) => l.includes('dp_test_leakshouldredact1234')), false);
      } finally {
        await new Promise((resolve) => logSrv.close(resolve));
      }
    });
  });
});
