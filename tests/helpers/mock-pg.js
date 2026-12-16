'use strict';

const {
  createFreeFeatureMap,
  createPaidFeatureMap,
} = require('../../services/entitlements/feature-catalog');

class InMemoryPgPool {
  constructor() {
    this.users = new Map();
    this.plans = new Map([
      ['free', { id: 1, code: 'free', display_name: 'Free', dodo_product_id: null, ai_mode: 'byok', features: createFreeFeatureMap(), quota: {}, is_active: true }],
      ['pro', { id: 2, code: 'pro', display_name: 'Pro', dodo_product_id: 'pdt_test_pro_001', ai_mode: 'byok', features: createPaidFeatureMap(), quota: {}, is_active: true }],
      ['team', { id: 3, code: 'team', display_name: 'Team', dodo_product_id: 'pdt_test_team_001', ai_mode: 'byok', features: createPaidFeatureMap(), quota: {}, is_active: true }],
    ]);
    this.subscriptions = new Map();
    this.nextSubId = 1;
    this.webhookEvents = new Map();
    this.entitlements = new Map();
    this.checkoutAttempts = new Map();
    this.creditBalances = new Map();
    this.usageLedger = new Map();
    this.historyPreferences = new Map();
    this.promotionalOffers = new Map();
    this.userOfferGrants = [];
    this.aiHistoryItems = new Map();
    this.aiSessions = new Map();
    this.userAiContext = new Map();
    this.nextHistoryId = 1;
    this.nextOfferGrantId = 1;
    this.txSnapshot = null;
    this._txLock = Promise.resolve();
  }

  _snapshot() {
    return {
      users: new Map(Array.from(this.users.entries()).map(([k, v]) => [k, { ...v }])),
      subscriptions: new Map(Array.from(this.subscriptions.entries()).map(([k, v]) => [k, { ...v }])),
      nextSubId: this.nextSubId,
      webhookEvents: new Map(Array.from(this.webhookEvents.entries()).map(([k, v]) => [k, { ...v }])),
      entitlements: new Map(Array.from(this.entitlements.entries()).map(([k, v]) => [k, { ...v }])),
      checkoutAttempts: new Map(Array.from(this.checkoutAttempts.entries()).map(([k, v]) => [k, { ...v }])),
      creditBalances: new Map(Array.from(this.creditBalances.entries()).map(([k, v]) => [k, { ...v }])),
      usageLedger: new Map(Array.from(this.usageLedger.entries()).map(([k, v]) => [k, { ...v }])),
      historyPreferences: new Map(Array.from(this.historyPreferences.entries()).map(([k, v]) => [k, { ...v }])),
      promotionalOffers: new Map(Array.from(this.promotionalOffers.entries()).map(([k, v]) => [k, { ...v }])),
      userOfferGrants: this.userOfferGrants.map((g) => ({ ...g })),
      aiHistoryItems: new Map(Array.from(this.aiHistoryItems.entries()).map(([k, v]) => [k, { ...v }])),
      aiSessions: new Map(Array.from(this.aiSessions.entries()).map(([k, v]) => [k, { ...v }])),
      userAiContext: new Map(Array.from(this.userAiContext.entries()).map(([k, v]) => [k, { ...v }])),
      nextHistoryId: this.nextHistoryId,
      nextOfferGrantId: this.nextOfferGrantId,
    };
  }

  _restore(snap) {
    this.users = snap.users;
    this.subscriptions = snap.subscriptions;
    this.nextSubId = snap.nextSubId;
    this.webhookEvents = snap.webhookEvents;
    this.entitlements = snap.entitlements;
    this.checkoutAttempts = snap.checkoutAttempts;
    this.creditBalances = snap.creditBalances;
    this.usageLedger = snap.usageLedger;
    this.historyPreferences = snap.historyPreferences;
    this.promotionalOffers = snap.promotionalOffers;
    this.userOfferGrants = snap.userOfferGrants;
    this.aiHistoryItems = snap.aiHistoryItems;
    this.aiSessions = snap.aiSessions;
    this.userAiContext = snap.userAiContext;
    this.nextHistoryId = snap.nextHistoryId;
    this.nextOfferGrantId = snap.nextOfferGrantId;
  }

  async connect() {
    const pool = this;
    let releaseTx = null;
    return {
      async query(sql, params = []) {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        if (normalized === 'BEGIN') {
          let nextUnlock;
          const prev = pool._txLock;
          pool._txLock = new Promise((resolve) => {
            nextUnlock = resolve;
          });
          await prev;
          releaseTx = nextUnlock;
          pool.txSnapshot = pool._snapshot();
          return { rowCount: 0, rows: [] };
        }
        if (normalized === 'COMMIT') {
          pool.txSnapshot = null;
          if (releaseTx) {
            const done = releaseTx;
            releaseTx = null;
            done();
          }
          return { rowCount: 0, rows: [] };
        }
        if (normalized === 'ROLLBACK') {
          if (pool.txSnapshot) {
            pool._restore(pool.txSnapshot);
            pool.txSnapshot = null;
          }
          if (releaseTx) {
            const done = releaseTx;
            releaseTx = null;
            done();
          }
          return { rowCount: 0, rows: [] };
        }
        return pool.query(sql, params);
      },
      release() {
        if (releaseTx) {
          const done = releaseTx;
          releaseTx = null;
          done();
        }
      },
    };
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (/\bLEFT\s+JOIN\b/i.test(s) && /\bFOR\s+UPDATE\b(?!\s+OF\b)/i.test(s)) {
      const err = new Error('FOR UPDATE cannot be applied to the nullable side of an outer join');
      err.code = '0A000';
      throw err;
    }

    if (s.startsWith('INSERT INTO users (id, email, updated_at)')) {
      const [id, email] = params;
      const existing = this.users.get(id);
      const row = existing
        ? { ...existing, email: email || existing.email, updated_at: new Date().toISOString() }
        : { id, email, dodo_customer_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      this.users.set(id, row);
      return { rowCount: 1, rows: [row] };
    }

    if (s.startsWith('SELECT dodo_customer_id FROM users WHERE id = $1')) {
      const user = this.users.get(params[0]);
      return user ? { rowCount: 1, rows: [{ dodo_customer_id: user.dodo_customer_id }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id FROM users WHERE dodo_customer_id = $1')) {
      for (const u of this.users.values()) {
        if (u.dodo_customer_id === params[0]) return { rowCount: 1, rows: [{ id: u.id }] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id FROM users WHERE id = $1')) {
      const u = this.users.get(params[0]);
      return u ? { rowCount: 1, rows: [{ id: u.id }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('UPDATE users SET dodo_customer_id = COALESCE(dodo_customer_id, $2)')) {
      const [id, custId] = params;
      const u = this.users.get(id);
      if (u) {
        u.dodo_customer_id = u.dodo_customer_id || custId;
        u.updated_at = new Date().toISOString();
      }
      return { rowCount: u ? 1 : 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE code = $1 AND is_active = TRUE')) {
      const p = this.plans.get(params[0]);
      return p && p.is_active ? { rowCount: 1, rows: [p] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE code = $1 LIMIT 1')) {
      const p = this.plans.get(params[0]);
      return p ? { rowCount: 1, rows: [p] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE dodo_product_id = $1')) {
      for (const p of this.plans.values()) {
        if (p.dodo_product_id === params[0]) return { rowCount: 1, rows: [p] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE id = $1')) {
      for (const p of this.plans.values()) {
        if (p.id === params[0]) return { rowCount: 1, rows: [p] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, dodo_product_id, is_active FROM plans WHERE code = $1')) {
      const p = this.plans.get(params[0]);
      return p && p.is_active ? { rowCount: 1, rows: [p] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, ai_mode, features, quota FROM plans WHERE dodo_product_id = $1')) {
      for (const p of this.plans.values()) {
        if (p.dodo_product_id === params[0]) return { rowCount: 1, rows: [p] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, code, ai_mode, features, quota FROM plans WHERE id = $1')) {
      for (const p of this.plans.values()) {
        if (p.id === params[0]) return { rowCount: 1, rows: [p] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith("SELECT id, code, ai_mode, features, quota FROM plans WHERE code = 'free'")) {
      const p = this.plans.get('free');
      return p ? { rowCount: 1, rows: [p] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO payment_webhook_events')) {
      const [webhookId, eventType, custId, subId, eventTs, payloadHash] = params;
      if (this.webhookEvents.has(webhookId)) {
        return { rowCount: 0, rows: [] };
      }
      const id = this.webhookEvents.size + 1;
      this.webhookEvents.set(webhookId, {
        id,
        webhook_id: webhookId,
        event_type: eventType,
        dodo_customer_id: custId,
        dodo_subscription_id: subId,
        event_timestamp: eventTs,
        payload_sha256: payloadHash,
        processing_status: 'processed',
      });
      return { rowCount: 1, rows: [{ id }] };
    }

    if (s.startsWith("UPDATE payment_webhook_events SET processing_status = 'ignored_stale' WHERE id = $1")) {
      for (const ev of this.webhookEvents.values()) {
        if (ev.id === params[0]) {
          ev.processing_status = 'ignored_stale';
          return { rowCount: 1, rows: [] };
        }
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith("UPDATE payment_webhook_events SET processing_status = 'ignored' WHERE id = $1")) {
      for (const ev of this.webhookEvents.values()) {
        if (ev.id === params[0]) {
          ev.processing_status = 'ignored';
          return { rowCount: 1, rows: [] };
        }
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT event_type FROM payment_webhook_events WHERE webhook_id = $1')) {
      const ev = this.webhookEvents.get(params[0]);
      return ev ? { rowCount: 1, rows: [{ event_type: ev.event_type }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT s.id, s.dodo_subscription_id, s.status, e.grace_until FROM subscriptions s')) {
      const nowMs = Date.now();
      const rows = [];
      for (const sub of this.subscriptions.values()) {
        if (sub.user_id !== params[0]) continue;
        const ent = this.entitlements.get(sub.user_id);
        const matchingEnt = ent && ent.source_subscription_id === sub.id ? ent : null;
        const graceUntilMs = matchingEnt?.grace_until ? Date.parse(matchingEnt.grace_until) : null;
        const activeGrace = sub.status === 'past_due' && Number.isFinite(graceUntilMs) && graceUntilMs >= nowMs;
        if (sub.status === 'active' || sub.status === 'trialing' || activeGrace) {
          rows.push({
            id: sub.id,
            dodo_subscription_id: sub.dodo_subscription_id,
            status: sub.status,
            grace_until: matchingEnt?.grace_until || null,
          });
          break;
        }
      }
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('INSERT INTO checkout_attempts')) {
      const [userId, attemptToken, planCode, ttlSeconds] = params;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(attemptToken || ''))) {
        const pgErr = new Error('invalid input syntax for type uuid');
        pgErr.code = '22P02';
        throw pgErr;
      }
      const nowMs = Date.now();
      const existing = this.checkoutAttempts.get(userId);
      if (existing && (existing.status !== 'in_progress' || existing.expires_at_ms > nowMs)) {
        return { rowCount: 0, rows: [] };
      }
      this.checkoutAttempts.set(userId, {
        user_id: userId,
        attempt_token: attemptToken,
        plan_code: planCode,
        status: 'in_progress',
        expires_at_ms: nowMs + ttlSeconds * 1000,
        last_error_code: null,
        unresolved_reason: null,
      });
      return { rowCount: 1, rows: [{ attempt_token: attemptToken }] };
    }

    if (s.startsWith('SELECT status, attempt_token, (expires_at <= NOW()) AS is_expired FROM checkout_attempts WHERE user_id = $1')) {
      const existing = this.checkoutAttempts.get(params[0]);
      return existing
        ? {
            rowCount: 1,
            rows: [{
              status: existing.status,
              attempt_token: existing.attempt_token,
              is_expired: existing.expires_at_ms <= Date.now(),
            }],
          }
        : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT status, attempt_token FROM checkout_attempts WHERE user_id = $1')) {
      const existing = this.checkoutAttempts.get(params[0]);
      return existing ? { rowCount: 1, rows: [{ status: existing.status, attempt_token: existing.attempt_token }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith("UPDATE checkout_attempts SET status = 'dispatched'")) {
      const [userId, attemptToken] = params;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(attemptToken || ''))) {
        const pgErr = new Error('invalid input syntax for type uuid');
        pgErr.code = '22P02';
        throw pgErr;
      }
      const existing = this.checkoutAttempts.get(userId);
      if (existing && existing.attempt_token === attemptToken && existing.status === 'in_progress') {
        existing.status = 'dispatched';
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith("UPDATE checkout_attempts SET status = 'reconciliation_required'")) {
      const [userId, attemptToken, errorCode, reason] = params;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(attemptToken || ''))) {
        const pgErr = new Error('invalid input syntax for type uuid');
        pgErr.code = '22P02';
        throw pgErr;
      }
      const existing = this.checkoutAttempts.get(userId);
      if (existing && existing.attempt_token === attemptToken) {
        existing.status = 'reconciliation_required';
        existing.last_error_code = errorCode;
        existing.unresolved_reason = reason;
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('DELETE FROM checkout_attempts WHERE user_id = $1 AND attempt_token = $2')) {
      const [userId, attemptToken] = params;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(attemptToken || ''))) {
        const pgErr = new Error('invalid input syntax for type uuid');
        pgErr.code = '22P02';
        throw pgErr;
      }
      const existing = this.checkoutAttempts.get(userId);
      if (existing && existing.attempt_token === attemptToken) {
        this.checkoutAttempts.delete(userId);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, dodo_subscription_id, status FROM subscriptions WHERE user_id = $1')) {
      const activeSet = new Set(['active', 'trialing', 'past_due']);
      const rows = [];
      for (const sub of this.subscriptions.values()) {
        if (sub.user_id === params[0] && activeSet.has(sub.status)) {
          rows.push({ id: sub.id, dodo_subscription_id: sub.dodo_subscription_id, status: sub.status });
          break;
        }
      }
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT s.id, s.user_id, s.plan_id, s.status, s.last_event_id, s.last_event_at, p.code AS plan_code FROM subscriptions s')) {
      const sub = this.subscriptions.get(params[0]);
      if (!sub) return { rowCount: 0, rows: [] };
      let plan = null;
      for (const p of this.plans.values()) {
        if (p.id === sub.plan_id) {
          plan = p;
          break;
        }
      }
      return { rowCount: 1, rows: [{ ...sub, plan_code: plan?.code || 'free' }] };
    }

    if (s.startsWith('SELECT id, user_id, plan_id, status, last_event_id, last_event_at FROM subscriptions WHERE dodo_subscription_id = $1')) {
      const sub = this.subscriptions.get(params[0]);
      return sub ? { rowCount: 1, rows: [sub] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id, user_id, plan_id, last_event_at FROM subscriptions WHERE dodo_subscription_id = $1')) {
      const sub = this.subscriptions.get(params[0]);
      return sub ? { rowCount: 1, rows: [sub] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT s.id, s.user_id, s.plan_id, s.status, s.current_period_end, s.last_event_at, s.updated_at')) {
      const rows = [];
      for (const sub of this.subscriptions.values()) {
        if (sub.user_id !== params[0]) continue;
        let plan = null;
        for (const p of this.plans.values()) {
          if (p.id === sub.plan_id) {
            plan = p;
            break;
          }
        }
        rows.push({
          ...sub,
          plan_code: plan?.code || 'free',
          ai_mode: plan?.ai_mode || 'byok',
          features: plan?.features || {},
          quota: plan?.quota || {},
        });
      }
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT source_subscription_id, status, grace_until FROM entitlements WHERE user_id = $1')) {
      const ent = this.entitlements.get(params[0]);
      return ent
        ? { rowCount: 1, rows: [{ source_subscription_id: ent.source_subscription_id, status: ent.status, grace_until: ent.grace_until }] }
        : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO subscriptions')) {
      const [userId, planId, dodoSubId, dodoCustId, dodoProductId, status, periodEnd, cancelAtNext, lastEventId, lastEventAt] = params;
      const existing = this.subscriptions.get(dodoSubId);
      const id = existing ? existing.id : this.nextSubId++;
      const row = {
        id,
        user_id: userId,
        plan_id: planId || existing?.plan_id || null,
        dodo_subscription_id: dodoSubId,
        dodo_customer_id: dodoCustId,
        dodo_product_id: dodoProductId || existing?.dodo_product_id || null,
        status,
        current_period_end: periodEnd || existing?.current_period_end || null,
        cancel_at_next_billing_date: cancelAtNext,
        last_event_id: lastEventId,
        last_event_at: lastEventAt,
      };
      this.subscriptions.set(dodoSubId, row);
      return { rowCount: 1, rows: [{ id }] };
    }

    if (s.startsWith('INSERT INTO entitlements')) {
      const [userId, planCode, status, aiMode, featuresJson, quotaJson, subId, effectiveUntil, graceUntil] = params;
      this.entitlements.set(userId, {
        user_id: userId,
        plan_code: planCode,
        status,
        ai_mode: aiMode,
        features: JSON.parse(featuresJson),
        quota: JSON.parse(quotaJson),
        source_subscription_id: subId,
        effective_until: effectiveUntil ? new Date(effectiveUntil).toISOString() : null,
        grace_until: graceUntil ? new Date(graceUntil).toISOString() : null,
      });
      return { rowCount: 1, rows: [] };
    }

    if (s.startsWith('SELECT user_id, plan_code, status, ai_mode, features, quota, effective_until, grace_until FROM entitlements WHERE user_id = $1')) {
      const ent = this.entitlements.get(params[0]);
      return ent ? { rowCount: 1, rows: [ent] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO credit_balances')) {
      const userId = params[0];
      if (!this.creditBalances.has(userId)) {
        this.creditBalances.set(userId, {
          user_id: userId,
          plan_code: 'free',
          questions_limit: 5,
          questions_used: 0,
          free_questions_used: 0,
          period_start: new Date().toISOString(),
          period_end: null,
        });
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT user_id, plan_code, questions_limit, questions_used, free_questions_used, period_end FROM credit_balances WHERE user_id = $1') ||
        s.startsWith('SELECT user_id, plan_code, questions_limit, questions_used, free_questions_used, period_start, period_end FROM credit_balances WHERE user_id = $1')) {
      const row = this.creditBalances.get(params[0]);
      return row ? { rowCount: 1, rows: [{ ...row }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('UPDATE credit_balances SET plan_code = $2, questions_limit = $3, questions_used = $4, period_start =')) {
      const [userId, planCode, limit, used, resetStart, periodEnd] = params;
      const row = this.creditBalances.get(userId);
      if (row) {
        row.plan_code = planCode;
        row.questions_limit = limit;
        row.questions_used = used;
        if (resetStart) row.period_start = new Date().toISOString();
        row.period_end = periodEnd ? new Date(periodEnd).toISOString() : null;
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('UPDATE credit_balances SET plan_code = $2, questions_limit = $3, questions_used = $4, free_questions_used = $5')) {
      const [userId, planCode, limit, used, freeUsed] = params;
      const row = this.creditBalances.get(userId);
      if (row) {
        row.plan_code = planCode;
        row.questions_limit = limit;
        row.questions_used = used;
        row.free_questions_used = freeUsed;
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith("UPDATE credit_balances SET plan_code = 'free', questions_limit = 5, questions_used = $2")) {
      const [userId, used] = params;
      const row = this.creditBalances.get(userId);
      if (row) {
        row.plan_code = 'free';
        row.questions_limit = 5;
        row.questions_used = used;
        row.period_end = null;
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('UPDATE credit_balances SET questions_used = GREATEST(0, questions_used - $2)')) {
      const [userId, charge, planCode] = params;
      const row = this.creditBalances.get(userId);
      if (row) {
        row.questions_used = Math.max(0, row.questions_used - charge);
        if (planCode === 'free') {
          row.free_questions_used = Math.max(0, row.free_questions_used - charge);
        }
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO usage_ledger')) {
      const [requestId, userId, planCode, featureKey, provider, model] = params;
      const entry = {
        id: this.usageLedger.size + 1,
        request_id: requestId,
        user_id: userId,
        plan_code: planCode,
        feature_key: featureKey,
        provider,
        model,
        status: 'reserved',
        credits_charged: 1,
        input_tokens: 0,
        output_tokens: 0,
        error_code: null,
      };
      this.usageLedger.set(requestId, entry);
      return { rowCount: 1, rows: [{ id: entry.id }] };
    }

    if (s.startsWith("UPDATE usage_ledger SET status = 'completed'")) {
      const [requestId, inputTokens, outputTokens] = params;
      const row = this.usageLedger.get(requestId);
      if (row && row.status === 'reserved') {
        row.status = 'completed';
        row.input_tokens = inputTokens;
        row.output_tokens = outputTokens;
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith("UPDATE usage_ledger SET status = 'released'")) {
      const [requestId, errorCode, userId] = params;
      const row = this.usageLedger.get(requestId);
      if (row && row.user_id === userId && row.status === 'reserved') {
        row.status = 'released';
        row.error_code = errorCode;
        return { rowCount: 1, rows: [{ plan_code: row.plan_code, credits_charged: row.credits_charged }] };
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO user_history_preferences')) {
      const [userId] = params;
      if (!this.historyPreferences.has(userId)) {
        this.historyPreferences.set(userId, {
          user_id: userId,
          save_history_content: true,
          storage_used_bytes: 0,
          updated_at: new Date().toISOString(),
        });
      }
      return { rowCount: 1, rows: [] };
    }

    if (s.startsWith('SELECT user_id, save_history_content, storage_used_bytes, updated_at FROM user_history_preferences WHERE user_id = $1') ||
        s.startsWith('SELECT user_id, save_history_content, storage_used_bytes FROM user_history_preferences WHERE user_id = $1')) {
      const row = this.historyPreferences.get(params[0]);
      return row ? { rowCount: 1, rows: [{ ...row }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('UPDATE user_history_preferences SET save_history_content = $2')) {
      const [userId, saveHistoryContent] = params;
      const row = this.historyPreferences.get(userId);
      if (row) {
        row.save_history_content = Boolean(saveHistoryContent);
        row.updated_at = new Date().toISOString();
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('UPDATE user_history_preferences SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2)')) {
      const [userId, reclaimedBytes] = params;
      const row = this.historyPreferences.get(userId);
      if (row) {
        row.storage_used_bytes = Math.max(0, Number(row.storage_used_bytes || 0) - Number(reclaimedBytes || 0));
        row.updated_at = new Date().toISOString();
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('UPDATE user_history_preferences SET storage_used_bytes = $2')) {
      const [userId, nextBytes] = params;
      const row = this.historyPreferences.get(userId);
      if (row) {
        row.storage_used_bytes = Math.max(0, Number(nextBytes || 0));
        row.updated_at = new Date().toISOString();
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('UPDATE user_history_preferences SET storage_used_bytes = 0')) {
      const [userId] = params;
      const row = this.historyPreferences.get(userId);
      if (row) {
        row.storage_used_bytes = 0;
        row.updated_at = new Date().toISOString();
      }
      return { rowCount: row ? 1 : 0, rows: [] };
    }

    if (s.startsWith('SELECT id, offer_code, label, bonus_storage_bytes, bonus_questions, granted_at, expires_at FROM user_offer_grants WHERE user_id = $1')) {
      const [userId, nowIso] = params;
      const nowMs = Date.parse(nowIso);
      const rows = this.userOfferGrants
        .filter((g) => g.user_id === userId && (!g.expires_at || Date.parse(g.expires_at) > nowMs))
        .sort((a, b) => Date.parse(b.granted_at) - Date.parse(a.granted_at))
        .map((g) => ({ ...g }));
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT code, title, description, offer_type, bonus_storage_bytes, bonus_questions, starts_at, expires_at, max_redemptions, is_active FROM promotional_offers WHERE code = $1')) {
      const offer = this.promotionalOffers.get(params[0]);
      return offer ? { rowCount: 1, rows: [{ ...offer }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT id FROM user_offer_grants WHERE user_id = $1 AND offer_code = $2')) {
      const [userId, offerCode] = params;
      const found = this.userOfferGrants.find((g) => g.user_id === userId && g.offer_code === offerCode);
      return found ? { rowCount: 1, rows: [{ id: found.id }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total_count FROM user_offer_grants WHERE offer_code = $1')) {
      const [offerCode] = params;
      const total = this.userOfferGrants.filter((g) => g.offer_code === offerCode).length;
      return { rowCount: 1, rows: [{ total_count: total }] };
    }

    if (s.startsWith('INSERT INTO user_offer_grants')) {
      const [userId, offerCode, label, bonusStorageBytes, bonusQuestions, grantedAt, expiresAt] = params;
      const row = {
        id: this.nextOfferGrantId++,
        user_id: userId,
        offer_code: offerCode,
        label,
        bonus_storage_bytes: bonusStorageBytes,
        bonus_questions: bonusQuestions,
        granted_at: grantedAt,
        expires_at: expiresAt,
      };
      this.userOfferGrants.push(row);
      return { rowCount: 1, rows: [{ ...row }] };
    }

    if (s.startsWith('INSERT INTO ai_sessions')) {
      const [sessionId, userId, title, skill] = params;
      const nowIso = new Date().toISOString();
      const existing = this.aiSessions.get(sessionId);
      if (!existing) {
        this.aiSessions.set(sessionId, {
          id: sessionId,
          user_id: userId,
          title,
          skill,
          question_count: 1,
          summary_markdown: null,
          follow_up_email: null,
          share_token: null,
          is_shared: false,
          started_at: nowIso,
          last_activity_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        });
      } else if (existing.user_id === userId) {
        existing.question_count += 1;
        if (!existing.skill && skill) existing.skill = skill;
        existing.last_activity_at = nowIso;
        existing.updated_at = nowIso;
      }
      return { rowCount: 1, rows: [] };
    }

    if (s.startsWith('INSERT INTO ai_history_items')) {
      const [
        requestId, userId, sessionId, planCode, featureKey, mode, skill, provider, model,
        questionText, answerText, contentBytes, inputTokens, outputTokens, latencyMs,
      ] = params;
      if (this.aiHistoryItems.has(requestId)) {
        return { rowCount: 0, rows: [] };
      }
      const nowIso = new Date().toISOString();
      const row = {
        id: this.nextHistoryId++,
        request_id: requestId,
        user_id: userId,
        session_id: sessionId || null,
        plan_code: planCode,
        feature_key: featureKey,
        mode,
        skill,
        provider,
        model,
        question_text: questionText,
        answer_text: answerText,
        content_bytes: contentBytes,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        latency_ms: latencyMs,
        is_starred: false,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.aiHistoryItems.set(requestId, row);
      return { rowCount: 1, rows: [{ id: row.id, request_id: row.request_id, session_id: row.session_id, content_bytes: row.content_bytes, created_at: row.created_at }] };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total_saved, COUNT(*) FILTER (WHERE is_starred = TRUE)::int AS starred_count')) {
      const userId = params[0];
      const items = Array.from(this.aiHistoryItems.values()).filter((it) => it.user_id === userId);
      const starredCount = items.filter((it) => it.is_starred).length;
      const lastActivityAt = items.length > 0
        ? items.map((it) => it.created_at).sort().at(-1)
        : null;
      return {
        rowCount: 1,
        rows: [{ total_saved: items.length, starred_count: starredCount, last_activity_at: lastActivityAt }],
      };
    }

    if (s.startsWith('SELECT feature_key, COUNT(*)::int AS item_count FROM ai_history_items WHERE user_id = $1 GROUP BY feature_key')) {
      const userId = params[0];
      const counts = new Map();
      for (const it of this.aiHistoryItems.values()) {
        if (it.user_id === userId) {
          counts.set(it.feature_key, (counts.get(it.feature_key) || 0) + 1);
        }
      }
      const rows = Array.from(counts.entries()).map(([feature_key, item_count]) => ({ feature_key, item_count }));
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model, question_text, answer_text, content_bytes, input_tokens, output_tokens, latency_ms, is_starred, created_at, updated_at FROM ai_history_items WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5')) {
      const userId = params[0];
      const rows = Array.from(this.aiHistoryItems.values())
        .filter((it) => it.user_id === userId)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
        .slice(0, 5)
        .map((it) => ({ ...it }));
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model, question_text, answer_text, content_bytes, input_tokens, output_tokens, latency_ms, is_starred, created_at, updated_at FROM ai_history_items WHERE user_id = $1 AND request_id = $2')) {
      const [userId, requestId] = params;
      const item = this.aiHistoryItems.get(requestId);
      if (!item || item.user_id !== userId) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...item }] };
    }

    if (s.startsWith('SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model, question_text, answer_text, content_bytes, input_tokens, output_tokens, latency_ms, is_starred, created_at, updated_at FROM ai_history_items WHERE user_id = $1 AND session_id = $2 ORDER BY created_at ASC')) {
      const [userId, sessionId] = params;
      const rows = Array.from(this.aiHistoryItems.values())
        .filter((it) => it.user_id === userId && it.session_id === sessionId)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
        .map((it) => ({ ...it }));
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total_count FROM ai_history_items WHERE ') ||
        s.startsWith('SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model, question_text, answer_text, content_bytes, input_tokens, output_tokens, latency_ms, is_starred, created_at, updated_at FROM ai_history_items WHERE ')) {
      const isCount = s.startsWith('SELECT COUNT(*)::int AS total_count');
      const filtered = this._filterHistoryItems(s, params, isCount);
      if (isCount) {
        return { rowCount: 1, rows: [{ total_count: filtered.length }] };
      }
      const sortMatch = s.match(/ORDER BY (\w+) (ASC|DESC), id (ASC|DESC) LIMIT \$\d+ OFFSET \$\d+$/i);
      const sortCol = sortMatch ? sortMatch[1] : 'created_at';
      const dir = sortMatch && sortMatch[2].toUpperCase() === 'ASC' ? 1 : -1;
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);

      const sorted = filtered.sort((a, b) => {
        let cmp = 0;
        if (sortCol === 'created_at') {
          cmp = Date.parse(a.created_at) - Date.parse(b.created_at);
        } else if (sortCol === 'content_bytes' || sortCol === 'latency_ms') {
          cmp = Number(a[sortCol] || 0) - Number(b[sortCol] || 0);
        } else if (sortCol === 'is_starred') {
          cmp = Number(Boolean(a.is_starred)) - Number(Boolean(b.is_starred));
        } else {
          cmp = String(a[sortCol] || '').localeCompare(String(b[sortCol] || ''));
        }
        if (cmp !== 0) return cmp * dir;
        return (a.id - b.id) * dir;
      });
      const paged = sorted.slice(offset, offset + limit).map((it) => ({ ...it }));
      return { rowCount: paged.length, rows: paged };
    }

    if (s.startsWith('UPDATE ai_history_items SET is_starred = $3')) {
      const [userId, requestId, isStarred] = params;
      const item = this.aiHistoryItems.get(requestId);
      if (!item || item.user_id !== userId) return { rowCount: 0, rows: [] };
      item.is_starred = Boolean(isStarred);
      item.updated_at = new Date().toISOString();
      return { rowCount: 1, rows: [{ ...item }] };
    }

    if (s.startsWith('DELETE FROM ai_history_items WHERE user_id = $1 AND request_id = $2 RETURNING request_id, session_id, content_bytes')) {
      const [userId, requestId] = params;
      const item = this.aiHistoryItems.get(requestId);
      if (!item || item.user_id !== userId) return { rowCount: 0, rows: [] };
      this.aiHistoryItems.delete(requestId);
      return { rowCount: 1, rows: [{ request_id: requestId, session_id: item.session_id || null, content_bytes: item.content_bytes }] };
    }

    if (s.startsWith('UPDATE ai_sessions SET question_count = GREATEST(0, question_count - 1)')) {
      const [userId, sessionId] = params;
      const sess = this.aiSessions.get(sessionId);
      if (sess && sess.user_id === userId) {
        sess.question_count = Math.max(0, Number(sess.question_count || 0) - 1);
      }
      return { rowCount: sess ? 1 : 0, rows: [] };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total_count FROM ai_sessions WHERE ')) {
      const userId = params[0];
      let list = Array.from(this.aiSessions.values()).filter((sess) => sess.user_id === userId);
      if (params.length > 1) {
        const needle = String(params[1] || '').slice(1, -1).toLowerCase();
        list = list.filter((sess) =>
          sess.title.toLowerCase().includes(needle) || String(sess.skill || '').toLowerCase().includes(needle)
        );
      }
      return { rowCount: 1, rows: [{ total_count: list.length }] };
    }

    if (s.startsWith('SELECT id, user_id, title, skill, question_count, summary_markdown, follow_up_email, share_token, is_shared, started_at, last_activity_at, created_at, updated_at FROM ai_sessions WHERE user_id = $1 AND id = $2')) {
      const [userId, sessionId] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...sess }] };
    }

    if (s.startsWith('SELECT id, user_id, title, share_token, is_shared FROM ai_sessions WHERE user_id = $1 AND id = $2')) {
      const [userId, sessionId] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ id: sess.id, user_id: sess.user_id, title: sess.title, share_token: sess.share_token, is_shared: sess.is_shared }] };
    }

    if (s.startsWith('SELECT id, user_id, title, skill, question_count, summary_markdown, follow_up_email, share_token, is_shared, started_at, last_activity_at, created_at, updated_at FROM ai_sessions WHERE ')) {
      const userId = params[0];
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      let list = Array.from(this.aiSessions.values()).filter((sess) => sess.user_id === userId);
      if (params.length > 3) {
        const needle = String(params[1] || '').slice(1, -1).toLowerCase();
        list = list.filter((sess) =>
          sess.title.toLowerCase().includes(needle) || String(sess.skill || '').toLowerCase().includes(needle)
        );
      }
      list.sort((a, b) => Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at));
      const paged = list.slice(offset, offset + limit).map((sess) => ({ ...sess }));
      return { rowCount: paged.length, rows: paged };
    }

    if (s.startsWith('UPDATE ai_sessions SET title = $3, is_shared = $4, share_token = $5')) {
      const [userId, sessionId, title, isShared, shareToken] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      sess.title = title;
      sess.is_shared = Boolean(isShared);
      sess.share_token = shareToken || null;
      sess.updated_at = new Date().toISOString();
      return { rowCount: 1, rows: [{ ...sess }] };
    }

    if (s.startsWith('UPDATE ai_sessions SET summary_markdown = $3, follow_up_email = $4')) {
      const [userId, sessionId, summaryMarkdown, followUpEmail] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      sess.summary_markdown = summaryMarkdown;
      sess.follow_up_email = followUpEmail;
      sess.updated_at = new Date().toISOString();
      return { rowCount: 1, rows: [{ ...sess }] };
    }

    if (s.startsWith('SELECT id FROM ai_sessions WHERE user_id = $1 AND id = $2')) {
      const [userId, sessionId] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ id: sess.id }] };
    }

    if (s.startsWith('DELETE FROM ai_history_items WHERE user_id = $1 AND session_id = $2 RETURNING content_bytes')) {
      const [userId, sessionId] = params;
      const deletedRows = [];
      for (const [reqId, item] of this.aiHistoryItems.entries()) {
        if (item.user_id === userId && item.session_id === sessionId) {
          this.aiHistoryItems.delete(reqId);
          deletedRows.push({ content_bytes: item.content_bytes });
        }
      }
      return { rowCount: deletedRows.length, rows: deletedRows };
    }

    if (s.startsWith('UPDATE ai_history_items SET session_id = NULL')) {
      const [userId, sessionId] = params;
      for (const item of this.aiHistoryItems.values()) {
        if (item.user_id === userId && item.session_id === sessionId) {
          item.session_id = null;
        }
      }
      return { rowCount: 1, rows: [] };
    }

    if (s.startsWith('DELETE FROM ai_sessions WHERE user_id = $1 AND id = $2')) {
      const [userId, sessionId] = params;
      const sess = this.aiSessions.get(sessionId);
      if (!sess || sess.user_id !== userId) return { rowCount: 0, rows: [] };
      this.aiSessions.delete(sessionId);
      return { rowCount: 1, rows: [] };
    }

    if (s.startsWith('SELECT id, title, skill, question_count, summary_markdown, follow_up_email, started_at, last_activity_at FROM ai_sessions WHERE share_token = $1 AND is_shared = TRUE')) {
      const token = params[0];
      for (const sess of this.aiSessions.values()) {
        if (sess.is_shared && sess.share_token === token) {
          return { rowCount: 1, rows: [{ ...sess }] };
        }
      }
      return { rowCount: 0, rows: [] };
    }

    if (s.startsWith('DELETE FROM ai_history_items WHERE user_id = $1 RETURNING content_bytes')) {
      const userId = params[0];
      const deletedRows = [];
      for (const [reqId, item] of this.aiHistoryItems.entries()) {
        if (item.user_id === userId) {
          this.aiHistoryItems.delete(reqId);
          deletedRows.push({ content_bytes: item.content_bytes });
        }
      }
      return { rowCount: deletedRows.length, rows: deletedRows };
    }

    if (s.startsWith('SELECT feature_key, skill, provider, content_bytes, latency_ms, is_starred, created_at FROM ai_history_items WHERE user_id = $1 AND created_at >= $2 ORDER BY created_at ASC')) {
      const [userId, sinceIso] = params;
      const sinceMs = Date.parse(sinceIso);
      const rows = Array.from(this.aiHistoryItems.values())
        .filter((it) => it.user_id === userId && Date.parse(it.created_at) >= sinceMs)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .map((it) => ({ ...it }));
      return { rowCount: rows.length, rows };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total_sessions FROM ai_sessions WHERE user_id = $1 AND last_activity_at >= $2')) {
      const [userId, sinceIso] = params;
      const sinceMs = Date.parse(sinceIso);
      const total = Array.from(this.aiSessions.values())
        .filter((sess) => sess.user_id === userId && Date.parse(sess.last_activity_at) >= sinceMs)
        .length;
      return { rowCount: 1, rows: [{ total_sessions: total }] };
    }

    if (s.startsWith('SELECT user_id, resume_text, resume_file_name, resume_mime_type, resume_file_base64, job_description, target_role, company_name, persona_style, custom_instructions, is_enabled, updated_at FROM user_ai_context WHERE user_id = $1')) {
      const row = this.userAiContext.get(params[0]);
      return row ? { rowCount: 1, rows: [{ ...row }] } : { rowCount: 0, rows: [] };
    }

    if (s.startsWith('INSERT INTO user_ai_context')) {
      const [userId, resumeText, resumeFileName, resumeMimeType, resumeFileBase64, jobDescription, targetRole, companyName, personaStyle, customInstructions, isEnabled] = params;
      const row = {
        user_id: userId,
        resume_text: resumeText,
        resume_file_name: resumeFileName || null,
        resume_mime_type: resumeMimeType || null,
        resume_file_base64: resumeFileBase64 || null,
        job_description: jobDescription,
        target_role: targetRole,
        company_name: companyName,
        persona_style: personaStyle,
        custom_instructions: customInstructions,
        is_enabled: Boolean(isEnabled),
        updated_at: new Date().toISOString(),
      };
      this.userAiContext.set(userId, row);
      return { rowCount: 1, rows: [{ ...row }] };
    }

    if (s.startsWith('DELETE FROM user_ai_context WHERE user_id = $1')) {
      this.userAiContext.delete(params[0]);
      return { rowCount: 1, rows: [] };
    }

    throw new Error(`Unhandled mock SQL query: ${s}`);
  }

  _filterHistoryItems(normalizedSql, params, isCount) {
    const userId = params[0];
    let items = Array.from(this.aiHistoryItems.values()).filter((it) => it.user_id === userId);
    const searchMatch = normalizedSql.match(/\(question_text ILIKE \$(\d+)/);
    if (searchMatch) {
      const rawLike = String(params[Number(searchMatch[1]) - 1] || '');
      const needle = rawLike.slice(1, -1).toLowerCase();
      items = items.filter((it) =>
        it.question_text.toLowerCase().includes(needle) ||
        it.answer_text.toLowerCase().includes(needle) ||
        String(it.skill || '').toLowerCase().includes(needle)
      );
    }
    const featureMatch = normalizedSql.match(/feature_key = ANY\(\$(\d+)\)/);
    if (featureMatch) {
      const list = new Set(params[Number(featureMatch[1]) - 1]);
      items = items.filter((it) => list.has(it.feature_key));
    }
    const modeMatch = normalizedSql.match(/mode = ANY\(\$(\d+)\)/);
    if (modeMatch) {
      const list = new Set(params[Number(modeMatch[1]) - 1]);
      items = items.filter((it) => list.has(it.mode));
    }
    const providerMatch = normalizedSql.match(/provider = \$(\d+)/);
    if (providerMatch) {
      const val = params[Number(providerMatch[1]) - 1];
      items = items.filter((it) => it.provider === val);
    }
    const skillMatch = normalizedSql.match(/skill = \$(\d+)/);
    if (skillMatch) {
      const val = params[Number(skillMatch[1]) - 1];
      items = items.filter((it) => it.skill === val);
    }
    const starredMatch = normalizedSql.match(/is_starred = \$(\d+)/);
    if (starredMatch) {
      const val = Boolean(params[Number(starredMatch[1]) - 1]);
      items = items.filter((it) => Boolean(it.is_starred) === val);
    }
    const sessionMatch = normalizedSql.match(/session_id = \$(\d+)/);
    if (sessionMatch) {
      const val = params[Number(sessionMatch[1]) - 1];
      items = items.filter((it) => it.session_id === val);
    }
    const fromMatch = normalizedSql.match(/created_at >= \$(\d+)/);
    if (fromMatch) {
      const fromMs = Date.parse(params[Number(fromMatch[1]) - 1]);
      items = items.filter((it) => Date.parse(it.created_at) >= fromMs);
    }
    const toMatch = normalizedSql.match(/created_at <= \$(\d+)/);
    if (toMatch) {
      const toMs = Date.parse(params[Number(toMatch[1]) - 1]);
      items = items.filter((it) => Date.parse(it.created_at) <= toMs);
    }
    return items;
  }
}

module.exports = {
  InMemoryPgPool,
};
