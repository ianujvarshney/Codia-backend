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

    throw new Error(`Unhandled mock SQL query: ${s}`);
  }
}

module.exports = {
  InMemoryPgPool,
};
