'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../../db/pool');
const { resolveWebhookPlan } = require('./plan-mapping.service');
const { isValidUuid, reconcileCheckoutAttempt } = require('./checkout-lock.service');
const {
  createFreeFeatureMap,
  normalizeCanonicalFeatures,
  getDefaultQuotaForPlan,
} = require('../entitlements/feature-catalog');
const { syncCreditBalanceInTx } = require('../ai/quota.service');

class WebhookVerificationError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.name = 'WebhookVerificationError';
    this.code = code;
    this.status = status;
  }
}

const DODO_SUBSCRIPTION_EVENT_STATUS_MAP = Object.freeze({
  'subscription.active': 'active',
  'subscription.renewed': 'active',
  'subscription.on_hold': 'past_due',
  'subscription.paused': 'expired',
  'subscription.cancelled': 'canceled',
  'subscription.expired': 'expired',
  'subscription.failed': 'unlicensed',
});

const DODO_RAW_STATUS_MAP = Object.freeze({
  active: 'active',
  pending: 'trialing',
  on_hold: 'past_due',
  paused: 'expired',
  cancelled: 'canceled',
  canceled: 'canceled',
  expired: 'expired',
  failed: 'unlicensed',
});

const SAME_TIMESTAMP_STATUS_RANK = Object.freeze({
  trialing: 2,
  active: 3,
  past_due: 4,
  canceled: 5,
  expired: 6,
  unlicensed: 6,
});

const SAME_TIMESTAMP_EVENT_SUBRANK = Object.freeze({
  'subscription.active': 1,
  'subscription.renewed': 2,
  'subscription.updated': 2,
  'subscription.plan_changed': 3,
  'subscription.on_hold': 4,
  'subscription.cancelled': 5,
  'subscription.paused': 6,
  'subscription.expired': 6,
  'subscription.failed': 6,
});

const AUTHORITATIVE_SUB_STATUS_RANK = Object.freeze({
  active: 5,
  trialing: 4,
  past_due: 3,
  grace_period: 3,
  canceled: 2,
  expired: 1,
  unlicensed: 1,
});

const PLAN_TIER_RANK = Object.freeze({
  team: 3,
  pro: 2,
  free: 1,
});

function decodeWebhookSecret(secret) {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new WebhookVerificationError('WEBHOOK_CONFIG_ERROR', 'Missing Dodo webhook signing secret.', 500);
  }
  const clean = secret.trim().startsWith('whsec_')
    ? secret.trim().slice('whsec_'.length)
    : secret.trim();
  const keyBytes = Buffer.from(clean, 'base64');
  if (keyBytes.length === 0) {
    throw new WebhookVerificationError('WEBHOOK_CONFIG_ERROR', 'Invalid base64 Dodo webhook secret.', 500);
  }
  return keyBytes;
}

function verifyStandardWebhookSignature({
  rawBody,
  headers,
  secret,
  toleranceSeconds = 300,
  nowMs = Date.now(),
}) {
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    throw new WebhookVerificationError('INVALID_WEBHOOK_BODY', 'Webhook request must provide raw body.', 400);
  }
  const rawString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  if (rawString.length === 0) {
    throw new WebhookVerificationError('INVALID_WEBHOOK_BODY', 'Webhook request body cannot be empty.', 400);
  }

  const webhookId = typeof headers?.['webhook-id'] === 'string' ? headers['webhook-id'].trim() : '';
  const webhookTimestamp = typeof headers?.['webhook-timestamp'] === 'string' ? headers['webhook-timestamp'].trim() : '';
  const webhookSignature = typeof headers?.['webhook-signature'] === 'string' ? headers['webhook-signature'].trim() : '';

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    throw new WebhookVerificationError('INVALID_SIGNATURE', 'Missing required Standard Webhooks headers.', 401);
  }

  if (!/^\d+$/.test(webhookTimestamp)) {
    throw new WebhookVerificationError('INVALID_SIGNATURE', 'Invalid webhook-timestamp header.', 401);
  }
  const tsSeconds = Number.parseInt(webhookTimestamp, 10);
  if (!Number.isSafeInteger(tsSeconds) || tsSeconds <= 0) {
    throw new WebhookVerificationError('INVALID_SIGNATURE', 'Invalid webhook-timestamp header.', 401);
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > toleranceSeconds) {
    throw new WebhookVerificationError('INVALID_SIGNATURE', 'Webhook timestamp outside allowed tolerance window.', 401);
  }

  const keyBytes = decodeWebhookSecret(secret);
  const signedContent = `${webhookId}.${webhookTimestamp}.${rawString}`;
  const expectedSigBase64 = crypto
    .createHmac('sha256', keyBytes)
    .update(signedContent, 'utf8')
    .digest('base64');
  const expectedBuf = Buffer.from(expectedSigBase64, 'utf8');

  const candidateSigs = webhookSignature.split(/\s+/).filter(Boolean);
  let matched = false;
  for (const part of candidateSigs) {
    const pieces = part.split(',');
    if (pieces.length !== 2) continue;
    const [version, sigVal] = pieces;
    if (version !== 'v1' || !sigVal) continue;
    const actualBuf = Buffer.from(sigVal, 'utf8');
    if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new WebhookVerificationError('INVALID_SIGNATURE', 'Webhook signature verification failed.', 401);
  }

  return {
    webhookId,
    timestampDate: new Date(tsSeconds * 1000),
    rawString,
  };
}

function mapEventToSubscriptionStatus(eventType, data) {
  if (eventType in DODO_SUBSCRIPTION_EVENT_STATUS_MAP) {
    return DODO_SUBSCRIPTION_EVENT_STATUS_MAP[eventType];
  }
  if (eventType === 'subscription.updated' || eventType === 'subscription.plan_changed') {
    if (typeof data?.status === 'string' && data.status.trim().length > 0) {
      const mapped = DODO_RAW_STATUS_MAP[data.status.trim().toLowerCase()];
      if (mapped) return mapped;
      return null;
    }
    if (eventType === 'subscription.plan_changed') {
      return 'active';
    }
  }
  return null;
}

function resolveAuthoritativeEventDate(event, headerTimestampDate) {
  if (event.timestamp === undefined || event.timestamp === null || String(event.timestamp).trim() === '') {
    return headerTimestampDate;
  }
  if (typeof event.timestamp !== 'string') {
    throw new WebhookVerificationError('INVALID_WEBHOOK_PAYLOAD', 'Webhook event.timestamp must be an ISO timestamp string.', 400);
  }
  const parsedMs = Date.parse(event.timestamp.trim());
  if (!Number.isFinite(parsedMs)) {
    throw new WebhookVerificationError('INVALID_WEBHOOK_PAYLOAD', 'Webhook event.timestamp is not a valid ISO timestamp.', 400);
  }
  return new Date(parsedMs);
}

/**
 * Deterministic stale-event policy without relying on random `webhook-id` ordering:
 * 1. Strictly older timestamps are stale (`lastMs > incomingMs`).
 * 2. On equal timestamps (`lastMs === incomingMs`):
 *    - Higher lifecycle safety/restriction rank (`expired/unlicensed > canceled > past_due > active > trialing`) wins.
 *    - At equal status rank, higher event specificity (`plan_changed > renewed/updated > active`) wins.
 *    - At equal status and event specificity (conflicting same-timestamp updates), fail closed to the
 *      strictly lower privilege plan tier (`free < pro < team`) and reject same/higher-tier conflicts as stale.
 */
function isStaleSubscriptionEvent({
  existingSub,
  incomingEventAt,
  nextStatus,
  eventType,
  incomingPlanCode = null,
}) {
  if (!existingSub?.last_event_at) return false;
  const lastMs = new Date(existingSub.last_event_at).getTime();
  const incomingMs = incomingEventAt.getTime();
  if (!Number.isFinite(lastMs)) return false;

  if (lastMs > incomingMs) return true;
  if (lastMs < incomingMs) return false;

  const existingSubRank = SAME_TIMESTAMP_STATUS_RANK[existingSub.status] || 0;
  const incomingStatusRank = SAME_TIMESTAMP_STATUS_RANK[nextStatus] || 0;
  if (incomingStatusRank < existingSubRank) return true;
  if (incomingStatusRank > existingSubRank) return false;

  const lastSubrank = SAME_TIMESTAMP_EVENT_SUBRANK[existingSub.last_event_type] || 0;
  const incomingSubrank = SAME_TIMESTAMP_EVENT_SUBRANK[eventType] || 0;
  if (incomingSubrank < lastSubrank) return true;
  if (incomingSubrank > lastSubrank) return false;

  const existingPlanRank = PLAN_TIER_RANK[existingSub.plan_code] || 0;
  const incomingPlanRank = PLAN_TIER_RANK[incomingPlanCode] || 0;
  if (existingPlanRank > 0 && incomingPlanRank > 0 && incomingPlanRank < existingPlanRank) {
    return false;
  }

  return true;
}

/**
 * Authoritative multi-subscription selector:
 * Picks the winning subscription across a user's subscriptions by:
 * 1. Status priority (active > trialing > past_due/grace > canceled > expired/unlicensed)
 * 2. Higher plan tier (team > pro > free)
 * 3. Later current_period_end, then later last_event_at/updated_at, then higher numeric id.
 */
function selectAuthoritativeSubscription(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows.slice().sort((a, b) => {
    const statusDiff = (AUTHORITATIVE_SUB_STATUS_RANK[b.status] || 0) - (AUTHORITATIVE_SUB_STATUS_RANK[a.status] || 0);
    if (statusDiff !== 0) return statusDiff;

    const planDiff = (PLAN_TIER_RANK[b.plan_code] || 0) - (PLAN_TIER_RANK[a.plan_code] || 0);
    if (planDiff !== 0) return planDiff;

    const periodEndA = a.current_period_end ? new Date(a.current_period_end).getTime() : 0;
    const periodEndB = b.current_period_end ? new Date(b.current_period_end).getTime() : 0;
    if (periodEndB !== periodEndA) return periodEndB - periodEndA;

    const eventAtA = a.last_event_at ? new Date(a.last_event_at).getTime() : 0;
    const eventAtB = b.last_event_at ? new Date(b.last_event_at).getTime() : 0;
    if (eventAtB !== eventAtA) return eventAtB - eventAtA;

    return Number(b.id || 0) - Number(a.id || 0);
  })[0];
}

function extractCustomerId(data) {
  if (typeof data?.customer_id === 'string' && data.customer_id.trim()) {
    return data.customer_id.trim();
  }
  if (typeof data?.customer?.customer_id === 'string' && data.customer.customer_id.trim()) {
    return data.customer.customer_id.trim();
  }
  return null;
}

function parseOptionalTimestamp(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function createWebhookService({ pool, config, logger = null }) {
  async function processRawWebhook({ rawBody, headers, nowMs = Date.now() }) {
    const verified = verifyStandardWebhookSignature({
      rawBody,
      headers,
      secret: config.dodo.webhookSecret,
      toleranceSeconds: config.dodo.webhookToleranceSeconds,
      nowMs,
    });

    let event;
    try {
      event = JSON.parse(verified.rawString);
    } catch (_) {
      throw new WebhookVerificationError('INVALID_WEBHOOK_PAYLOAD', 'Webhook body is not valid JSON.', 400);
    }

    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || !event.data || typeof event.data !== 'object') {
      throw new WebhookVerificationError('INVALID_WEBHOOK_PAYLOAD', 'Webhook payload missing required type or data object.', 400);
    }

    const eventType = event.type.trim();
    const data = event.data;
    const customerId = extractCustomerId(data);
    const subscriptionId = typeof data.subscription_id === 'string' && data.subscription_id.trim()
      ? data.subscription_id.trim()
      : null;
    const productId = typeof data.product_id === 'string' && data.product_id.trim()
      ? data.product_id.trim()
      : null;
    const effectiveEventAt = resolveAuthoritativeEventDate(event, verified.timestampDate);
    const payloadHash = crypto.createHash('sha256').update(verified.rawString, 'utf8').digest('hex');

    return withTransaction(pool, async (client) => {
      const insertEvent = await client.query(
        `INSERT INTO payment_webhook_events (
           webhook_id, event_type, dodo_customer_id, dodo_subscription_id, event_timestamp, payload_sha256, processing_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'processed')
         ON CONFLICT (webhook_id) DO NOTHING
         RETURNING id`,
        [verified.webhookId, eventType, customerId, subscriptionId, effectiveEventAt, payloadHash]
      );

      if (insertEvent.rowCount === 0) {
        return {
          received: true,
          duplicate: true,
          webhookId: verified.webhookId,
          eventType,
        };
      }

      const nextStatus = mapEventToSubscriptionStatus(eventType, data);
      if (!nextStatus) {
        await client.query(
          `UPDATE payment_webhook_events SET processing_status = 'ignored' WHERE id = $1`,
          [insertEvent.rows[0].id]
        );
        return {
          received: true,
          duplicate: false,
          ignored: true,
          webhookId: verified.webhookId,
          eventType,
        };
      }

      if (!subscriptionId || !customerId) {
        throw new WebhookVerificationError(
          'INVALID_WEBHOOK_PAYLOAD',
          'Subscription webhook event missing required subscription_id or customer_id.',
          400
        );
      }

      // Resolve authoritative internal user strictly from DB records or verified checkout metadata
      let userId = null;
      const subLookup = await client.query(
        `SELECT s.id, s.user_id, s.plan_id, s.status, s.last_event_id, s.last_event_at, p.code AS plan_code
         FROM subscriptions s
         LEFT JOIN plans p ON p.id = s.plan_id
         WHERE s.dodo_subscription_id = $1
         FOR UPDATE OF s`,
        [subscriptionId]
      );

      const existingSub = subLookup.rowCount > 0 ? subLookup.rows[0] : null;
      if (existingSub) {
        userId = existingSub.user_id;
      }

      if (!userId) {
        const custLookup = await client.query('SELECT id FROM users WHERE dodo_customer_id = $1', [customerId]);
        if (custLookup.rowCount > 0) {
          userId = custLookup.rows[0].id;
        }
      }

      if (!userId && typeof data.metadata?.codia_user_id === 'string' && data.metadata.codia_user_id.trim()) {
        const candidateUserId = data.metadata.codia_user_id.trim();
        const userCheck = await client.query('SELECT id FROM users WHERE id = $1', [candidateUserId]);
        if (userCheck.rowCount > 0) {
          userId = userCheck.rows[0].id;
        }
      }

      if (!userId) {
        throw new WebhookVerificationError(
          'UNMAPPED_WEBHOOK_USER',
          'Unable to associate subscription webhook with an existing Codia user.',
          422
        );
      }

      // Resolve authoritative plan consistently across DB & env product mapping (never silently fall back to 'free')
      const planRow = await resolveWebhookPlan({
        db: client,
        config,
        productId,
        existingPlanId: eventType === 'subscription.plan_changed' ? null : (existingSub?.plan_id || null),
      });
      if (!planRow) {
        throw new WebhookVerificationError(
          'UNMAPPED_WEBHOOK_PRODUCT',
          'Subscription webhook product_id does not map to any configured Codia plan.',
          422
        );
      }

      if (existingSub) {
        let lastEventType = null;
        const lastMs = existingSub.last_event_at ? new Date(existingSub.last_event_at).getTime() : null;
        if (lastMs === effectiveEventAt.getTime() && existingSub.last_event_id) {
          const prevEvRes = await client.query(
            'SELECT event_type FROM payment_webhook_events WHERE webhook_id = $1 LIMIT 1',
            [existingSub.last_event_id]
          );
          lastEventType = prevEvRes.rows[0]?.event_type || null;
        }
        if (isStaleSubscriptionEvent({
          existingSub: { ...existingSub, last_event_type: lastEventType },
          incomingEventAt: effectiveEventAt,
          nextStatus,
          eventType,
          incomingPlanCode: planRow.code,
        })) {
          await client.query(
            `UPDATE payment_webhook_events SET processing_status = 'ignored_stale' WHERE id = $1`,
            [insertEvent.rows[0].id]
          );
          return {
            received: true,
            duplicate: false,
            stale: true,
            webhookId: verified.webhookId,
            eventType,
          };
        }
      }

      await client.query(
        `UPDATE users
         SET dodo_customer_id = COALESCE(dodo_customer_id, $2), updated_at = NOW()
         WHERE id = $1`,
        [userId, customerId]
      );

      const periodEnd = parseOptionalTimestamp(data.next_billing_date || data.expires_at);
      const cancelAtNextBilling = Boolean(data.cancel_at_next_billing_date);

      await client.query(
        `INSERT INTO subscriptions (
           user_id, plan_id, dodo_subscription_id, dodo_customer_id, dodo_product_id,
           status, current_period_end, cancel_at_next_billing_date, last_event_id, last_event_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (dodo_subscription_id) DO UPDATE
           SET plan_id = COALESCE(EXCLUDED.plan_id, subscriptions.plan_id),
               dodo_customer_id = EXCLUDED.dodo_customer_id,
               dodo_product_id = COALESCE(EXCLUDED.dodo_product_id, subscriptions.dodo_product_id),
               status = EXCLUDED.status,
               current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end),
               cancel_at_next_billing_date = EXCLUDED.cancel_at_next_billing_date,
               last_event_id = EXCLUDED.last_event_id,
               last_event_at = EXCLUDED.last_event_at,
               updated_at = NOW()
         RETURNING id`,
        [
          userId,
          planRow.id,
          subscriptionId,
          customerId,
          productId,
          nextStatus,
          periodEnd,
          cancelAtNextBilling,
          verified.webhookId,
          effectiveEventAt,
        ]
      );

      const userSubsRes = await client.query(
        `SELECT s.id, s.user_id, s.plan_id, s.status, s.current_period_end, s.last_event_at, s.updated_at,
                p.code AS plan_code, p.ai_mode, p.features, p.quota
         FROM subscriptions s
         LEFT JOIN plans p ON p.id = s.plan_id
         WHERE s.user_id = $1`,
        [userId]
      );
      const winningSub = selectAuthoritativeSubscription(userSubsRes.rows);
      const winningStatus = winningSub.status;
      const existingEntRes = await client.query(
        'SELECT source_subscription_id, status, grace_until FROM entitlements WHERE user_id = $1',
        [userId]
      );
      const existingEnt = existingEntRes.rows[0] || null;

      const isActiveOrTrialing = winningStatus === 'active' || winningStatus === 'trialing';
      const hasConfiguredGrace = winningStatus === 'past_due' && config.entitlements.graceSeconds > 0;
      const isEntitledWithPlan = isActiveOrTrialing || hasConfiguredGrace;

      const entitlementPlanCode = isEntitledWithPlan ? (winningSub.plan_code || 'free') : 'free';
      const entitlementFeatures = isEntitledWithPlan && entitlementPlanCode !== 'free'
        ? normalizeCanonicalFeatures(winningSub.features)
        : createFreeFeatureMap();
      const entitlementQuota = isEntitledWithPlan && entitlementPlanCode !== 'free'
        ? (winningSub.quota || {})
        : {};

      let graceUntil = null;
      if (hasConfiguredGrace) {
        const keepExistingGrace = existingEnt &&
          existingEnt.source_subscription_id === winningSub.id &&
          (existingEnt.status === 'past_due' || existingEnt.status === 'grace_period') &&
          existingEnt.grace_until;
        if (keepExistingGrace) {
          graceUntil = new Date(existingEnt.grace_until);
        } else {
          const anchorMs = winningSub.last_event_at
            ? new Date(winningSub.last_event_at).getTime()
            : effectiveEventAt.getTime();
          graceUntil = new Date(anchorMs + config.entitlements.graceSeconds * 1000);
        }
      }

      await client.query(
        `INSERT INTO entitlements (
           user_id, plan_code, status, ai_mode, features, quota, source_subscription_id, effective_until, grace_until, updated_at
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, NOW())
         ON CONFLICT (user_id) DO UPDATE
           SET plan_code = EXCLUDED.plan_code,
               status = EXCLUDED.status,
               ai_mode = EXCLUDED.ai_mode,
               features = EXCLUDED.features,
               quota = EXCLUDED.quota,
               source_subscription_id = EXCLUDED.source_subscription_id,
               effective_until = EXCLUDED.effective_until,
               grace_until = EXCLUDED.grace_until,
               updated_at = NOW()`,
        [
          userId,
          entitlementPlanCode,
          winningStatus,
          winningSub.ai_mode || 'byok',
          JSON.stringify(entitlementFeatures),
          JSON.stringify(entitlementQuota),
          winningSub.id,
          winningSub.current_period_end ? new Date(winningSub.current_period_end) : null,
          graceUntil,
        ]
      );

      await syncCreditBalanceInTx({
        db: client,
        userId,
        planCode: entitlementPlanCode,
        isEntitledWithPlan,
        monthlyLimit: entitlementQuota?.monthlyQuestions,
        periodEnd: winningSub.current_period_end ? new Date(winningSub.current_period_end) : null,
        resetPaidUsage: eventType === 'subscription.renewed' || eventType === 'subscription.plan_changed',
      });

      // Reconcile pending checkout lock ONLY on verified exact UUID match to `metadata.codia_attempt_id`.
      // Missing, malformed, or unrelated subscription events must never clear an unresolved lock.
      const rawAttemptId = data.metadata?.codia_attempt_id;
      if (typeof rawAttemptId === 'string' && rawAttemptId.trim().length > 0) {
        const trimmedAttemptId = rawAttemptId.trim();
        if (isValidUuid(trimmedAttemptId)) {
          await reconcileCheckoutAttempt({ db: client, userId, attemptToken: trimmedAttemptId });
        } else {
          logger?.warn?.('Ignoring malformed non-UUID codia_attempt_id in webhook metadata', {
            webhookId: verified.webhookId,
            userId,
          });
        }
      }

      return {
        received: true,
        duplicate: false,
        webhookId: verified.webhookId,
        eventType,
        userId,
        subscriptionStatus: nextStatus,
        entitlementStatus: winningStatus,
        entitlementPlan: entitlementPlanCode,
      };
    });
  }

  return {
    processRawWebhook,
    verifyStandardWebhookSignature,
    mapEventToSubscriptionStatus,
    resolveAuthoritativeEventDate,
    isStaleSubscriptionEvent,
    selectAuthoritativeSubscription,
  };
}

module.exports = {
  WebhookVerificationError,
  DODO_SUBSCRIPTION_EVENT_STATUS_MAP,
  verifyStandardWebhookSignature,
  mapEventToSubscriptionStatus,
  createWebhookService,
};
