'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../../db/pool');
const { getDefaultQuotaForPlan } = require('../entitlements/feature-catalog');
const { resolveEffectiveEntitlementState } = require('../entitlements/entitlement.service');
const { getActiveOfferBonuses } = require('../entitlements/offer-bonus.service');

const PREMIUM_AI_FEATURES = new Set([
  'screenshot_ocr',
  'live_transcription',
  'meeting_recap',
  'resume_profile',
]);

const ALLOWED_REQUEST_FEATURES = new Set([
  'managed_chat',
  'screenshot_ocr',
  'live_transcription',
  'meeting_recap',
]);

function resolveQuotaSnapshot({ planCode, entitlementRow, balanceRow, bonusQuestions = 0, nowMs, config }) {
  const effective = resolveEffectiveEntitlementState(
    entitlementRow || null,
    nowMs,
    config.entitlements.ttlSeconds,
    config.entitlements.graceSeconds
  );
  const paidEligible =
    (effective.plan === 'pro' || effective.plan === 'team') &&
    (effective.status === 'active' || effective.status === 'trialing' || effective.status === 'grace_period');

  const resolvedPlan = paidEligible ? effective.plan : 'free';
  const defaultQuota = getDefaultQuotaForPlan(resolvedPlan);
  const baseLimit = Number.isFinite(Number(effective.quota?.monthlyQuestions)) && Number(effective.quota.monthlyQuestions) > 0
    ? Math.trunc(Number(effective.quota.monthlyQuestions))
    : defaultQuota.monthlyQuestions;
  const normalizedBonusQuestions = Math.max(0, Math.trunc(Number(bonusQuestions) || 0));
  const limit = baseLimit + normalizedBonusQuestions;

  const used = resolvedPlan === 'free'
    ? Math.max(0, Number(balanceRow?.free_questions_used ?? balanceRow?.questions_used ?? 0))
    : Math.max(0, Number(balanceRow?.questions_used ?? 0));

  const remaining = Math.max(0, limit - used);

  return {
    plan: resolvedPlan,
    status: effective.status,
    aiMode: 'managed',
    paidAccess: paidEligible,
    features: effective.features,
    baseLimit,
    bonusQuestions: normalizedBonusQuestions,
    limit,
    used,
    remaining,
    lifetimeLimit: resolvedPlan === 'free',
    periodEnd: paidEligible && entitlementRow?.effective_until ? entitlementRow.effective_until : null,
  };
}

async function ensureCreditBalanceRow(db, userId) {
  await db.query(
    `INSERT INTO credit_balances (
       user_id, plan_code, questions_limit, questions_used, free_questions_used, period_start, period_end, updated_at
     )
     VALUES ($1, 'free', 5, 0, 0, NOW(), NULL, NOW())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

/**
 * Keeps `credit_balances` synchronized inside subscription webhook transactions without resetting
 * existing monthly usage on unrelated metadata updates or re-granting free trial credits on cancel.
 */
async function syncCreditBalanceInTx({
  db,
  userId,
  planCode,
  isEntitledWithPlan,
  monthlyLimit,
  periodEnd = null,
  resetPaidUsage = false,
}) {
  await ensureCreditBalanceRow(db, userId);

  const existingRes = await db.query(
    `SELECT user_id, plan_code, questions_limit, questions_used, free_questions_used, period_end
     FROM credit_balances
     WHERE user_id = $1
     FOR UPDATE`,
    [userId]
  );
  const existing = existingRes.rows[0] || {
    plan_code: 'free',
    questions_limit: 5,
    questions_used: 0,
    free_questions_used: 0,
    period_end: null,
  };

  if (isEntitledWithPlan && (planCode === 'pro' || planCode === 'team')) {
    const nextLimit = Number.isFinite(Number(monthlyLimit)) && Number(monthlyLimit) > 0
      ? Math.trunc(Number(monthlyLimit))
      : getDefaultQuotaForPlan(planCode).monthlyQuestions;
    const prevEndMs = existing.period_end ? new Date(existing.period_end).getTime() : 0;
    const nextEndMs = periodEnd ? new Date(periodEnd).getTime() : 0;
    const periodAdvanced = Boolean(nextEndMs && prevEndMs && nextEndMs > prevEndMs);
    const upgradedOrSwitched = existing.plan_code !== planCode;
    const nextUsed = (resetPaidUsage || upgradedOrSwitched || periodAdvanced)
      ? 0
      : Math.max(0, Number(existing.questions_used || 0));

    await db.query(
      `UPDATE credit_balances
       SET plan_code = $2,
           questions_limit = $3,
           questions_used = $4,
           period_start = CASE WHEN $5::boolean THEN NOW() ELSE period_start END,
           period_end = $6,
           updated_at = NOW()
       WHERE user_id = $1`,
      [
        userId,
        planCode,
        nextLimit,
        nextUsed,
        Boolean(resetPaidUsage || upgradedOrSwitched || periodAdvanced),
        periodEnd ? new Date(periodEnd) : null,
      ]
    );
    return;
  }

  const freeUsed = Math.max(0, Number(existing.free_questions_used || 0));
  await db.query(
    `UPDATE credit_balances
     SET plan_code = 'free',
         questions_limit = 5,
         questions_used = $2,
         period_end = NULL,
         updated_at = NOW()
     WHERE user_id = $1`,
    [userId, freeUsed]
  );
}

function createQuotaService({ pool, config }) {
  async function getQuotaSummary(userId, { nowMs = Date.now() } = {}) {
    await ensureCreditBalanceRow(pool, userId);

    const entRes = await pool.query(
      `SELECT user_id, plan_code, status, ai_mode, features, quota, effective_until, grace_until
       FROM entitlements
       WHERE user_id = $1`,
      [userId]
    );
    const balRes = await pool.query(
      `SELECT user_id, plan_code, questions_limit, questions_used, free_questions_used, period_start, period_end
       FROM credit_balances
       WHERE user_id = $1`,
      [userId]
    );
    const offerBonuses = await getActiveOfferBonuses(pool, userId, nowMs);

    const snapshot = resolveQuotaSnapshot({
      entitlementRow: entRes.rows[0] || null,
      balanceRow: balRes.rows[0] || null,
      bonusQuestions: offerBonuses.bonusQuestions,
      nowMs,
      config,
    });

    return Object.freeze({
      plan: snapshot.plan,
      status: snapshot.status,
      aiMode: snapshot.aiMode,
      paidAccess: snapshot.paidAccess,
      baseLimit: snapshot.baseLimit,
      bonusQuestions: snapshot.bonusQuestions,
      limit: snapshot.limit,
      used: snapshot.used,
      remaining: snapshot.remaining,
      lifetimeLimit: snapshot.lifetimeLimit,
      periodEnd: snapshot.periodEnd,
      features: snapshot.features,
      providers: Object.freeze({
        gemini: Boolean(config.ai?.geminiApiKey),
        claude: Boolean(config.ai?.anthropicApiKey),
      }),
    });
  }

  async function reserveQuestionCredit({
    userId,
    requestId = crypto.randomUUID(),
    featureKey = 'managed_chat',
    includeResumeContext = false,
    provider = 'gemini',
    model = 'gemini-2.5-flash',
    nowMs = Date.now(),
  }) {
    if (!ALLOWED_REQUEST_FEATURES.has(featureKey)) {
      return {
        allowed: false,
        status: 400,
        code: 'INVALID_AI_FEATURE',
        message: 'Unsupported AI feature requested.',
      };
    }

    return withTransaction(pool, async (client) => {
      await ensureCreditBalanceRow(client, userId);

      const entRes = await client.query(
        `SELECT user_id, plan_code, status, ai_mode, features, quota, effective_until, grace_until
         FROM entitlements
         WHERE user_id = $1`,
        [userId]
      );
      const balRes = await client.query(
        `SELECT user_id, plan_code, questions_limit, questions_used, free_questions_used, period_start, period_end
         FROM credit_balances
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );
      const offerBonuses = await getActiveOfferBonuses(client, userId, nowMs);

      const snapshot = resolveQuotaSnapshot({
        entitlementRow: entRes.rows[0] || null,
        balanceRow: balRes.rows[0] || null,
        bonusQuestions: offerBonuses.bonusQuestions,
        nowMs,
        config,
      });

      const requiresPaidFeature =
        (PREMIUM_AI_FEATURES.has(featureKey) && !snapshot.features?.[featureKey]) ||
        (includeResumeContext === true && !snapshot.features?.resume_profile);

      if (requiresPaidFeature || (PREMIUM_AI_FEATURES.has(featureKey) && !snapshot.paidAccess)) {
        return {
          allowed: false,
          status: 403,
          code: 'ENTITLEMENT_REQUIRED',
          message: 'Upgrade to Codia Pro or Team to use this feature.',
          quota: {
            plan: snapshot.plan,
            limit: snapshot.limit,
            used: snapshot.used,
            remaining: snapshot.remaining,
            lifetimeLimit: snapshot.lifetimeLimit,
            periodEnd: snapshot.periodEnd,
          },
        };
      }

      if (snapshot.remaining <= 0) {
        return {
          allowed: false,
          status: 402,
          code: 'QUOTA_EXCEEDED',
          message: snapshot.plan === 'free'
            ? 'You have used all 5 free questions. Upgrade to Codia Pro to continue.'
            : 'Monthly question quota reached for your current plan.',
          quota: {
            plan: snapshot.plan,
            limit: snapshot.limit,
            used: snapshot.used,
            remaining: 0,
            lifetimeLimit: snapshot.lifetimeLimit,
            periodEnd: snapshot.periodEnd,
          },
        };
      }

      const nextUsed = snapshot.used + 1;
      const existingFreeUsed = Math.max(0, Number(balRes.rows[0]?.free_questions_used || 0));
      const nextFreeUsed = snapshot.plan === 'free' ? existingFreeUsed + 1 : existingFreeUsed;

      await client.query(
        `UPDATE credit_balances
         SET plan_code = $2,
             questions_limit = $3,
             questions_used = $4,
             free_questions_used = $5,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, snapshot.plan, snapshot.limit, nextUsed, nextFreeUsed]
      );

      await client.query(
        `INSERT INTO usage_ledger (
           request_id, user_id, plan_code, feature_key, provider, model, status, credits_charged, input_tokens, output_tokens
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'reserved', 1, 0, 0)`,
        [requestId, userId, snapshot.plan, featureKey, provider, model]
      );

      return {
        allowed: true,
        requestId,
        features: snapshot.features,
        quota: {
          plan: snapshot.plan,
          limit: snapshot.limit,
          used: nextUsed,
          remaining: Math.max(0, snapshot.limit - nextUsed),
          lifetimeLimit: snapshot.lifetimeLimit,
          periodEnd: snapshot.periodEnd,
        },
      };
    });
  }

  async function commitQuestionUsage({ requestId, inputTokens = 0, outputTokens = 0 }) {
    await pool.query(
      `UPDATE usage_ledger
       SET status = 'completed',
           input_tokens = $2,
           output_tokens = $3,
           updated_at = NOW()
       WHERE request_id = $1 AND status = 'reserved'`,
      [requestId, Math.max(0, Math.trunc(Number(inputTokens) || 0)), Math.max(0, Math.trunc(Number(outputTokens) || 0))]
    );
  }

  async function releaseQuestionCredit({ requestId, userId, errorCode = 'AI_PROVIDER_ERROR' }) {
    return withTransaction(pool, async (client) => {
      const releaseRes = await client.query(
        `UPDATE usage_ledger
         SET status = 'released',
             error_code = $2,
             updated_at = NOW()
         WHERE request_id = $1 AND user_id = $3 AND status = 'reserved'
         RETURNING plan_code, credits_charged`,
        [requestId, String(errorCode || 'AI_PROVIDER_ERROR').slice(0, 64), userId]
      );
      if (releaseRes.rowCount === 0) {
        return { released: false };
      }

      const row = releaseRes.rows[0];
      const charge = Math.max(1, Number(row.credits_charged || 1));
      await client.query(
        `UPDATE credit_balances
         SET questions_used = GREATEST(0, questions_used - $2),
             free_questions_used = CASE
               WHEN $3 = 'free' THEN GREATEST(0, free_questions_used - $2)
               ELSE free_questions_used
             END,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, charge, row.plan_code]
      );
      return { released: true };
    });
  }

  return {
    getQuotaSummary,
    reserveQuestionCredit,
    commitQuestionUsage,
    releaseQuestionCredit,
  };
}

module.exports = {
  PREMIUM_AI_FEATURES,
  ALLOWED_REQUEST_FEATURES,
  resolveQuotaSnapshot,
  ensureCreditBalanceRow,
  syncCreditBalanceInTx,
  createQuotaService,
};
