'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { withTransaction } = require('../db/pool');
const { createRateLimiter } = require('../middleware/rate-limit.middleware');
const { validateCheckoutRequest, validatePortalRequest } = require('../middleware/validate.middleware');
const { DodoBillingError } = require('../services/billing/dodo-client.service');
const { resolveCheckoutPlan } = require('../services/billing/plan-mapping.service');
const {
  DEFAULT_CHECKOUT_LOCK_TTL_SECONDS,
  acquireCheckoutLock,
  markCheckoutDispatched,
  releaseCheckoutLock,
  markCheckoutReconciliationRequired,
} = require('../services/billing/checkout-lock.service');

function createBillingRouter({ config, pool, requireAuth, dodoClient, preAuthRateLimit, logger = null }) {
  const router = express.Router();
  const ipRateLimit = preAuthRateLimit || createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: 'billing-ip' });
  const billingRateLimit = createRateLimiter({ windowMs: 60_000, max: 15, keyPrefix: 'billing' });

  router.post(
    '/checkout-session',
    ipRateLimit,
    requireAuth,
    billingRateLimit,
    validateCheckoutRequest(config),
    async (req, res, next) => {
      let acquiredAttemptToken = null;
      try {
        const { plan, returnUrl } = req.validatedBody;
        const candidateAttemptToken = crypto.randomUUID();

        // Short DB transaction: verify eligibility, resolve plan, and acquire fenced lease before calling Dodo
        const prep = await withTransaction(pool, async (client) => {
          const activeSubCheck = await client.query(
            `SELECT s.id, s.dodo_subscription_id, s.status, e.grace_until
             FROM subscriptions s
             LEFT JOIN entitlements e ON e.source_subscription_id = s.id AND e.user_id = s.user_id
             WHERE s.user_id = $1
               AND (
                 s.status IN ('active', 'trialing')
                 OR (s.status = 'past_due' AND e.grace_until IS NOT NULL AND e.grace_until >= NOW())
               )
             LIMIT 1`,
            [req.auth.userId]
          );
          if (activeSubCheck.rowCount > 0) {
            return { blocked: 'active_subscription' };
          }

          const resolvedPlan = await resolveCheckoutPlan({ db: client, config, planCode: plan });
          if (resolvedPlan.status !== 'ok') {
            return { blocked: resolvedPlan.status };
          }

          const lockRes = await acquireCheckoutLock({
            db: client,
            userId: req.auth.userId,
            attemptToken: candidateAttemptToken,
            planCode: resolvedPlan.planRow.code,
            ttlSeconds: DEFAULT_CHECKOUT_LOCK_TTL_SECONDS,
          });
          if (!lockRes.acquired) {
            return {
              blocked: (lockRes.blockingStatus === 'reconciliation_required' || lockRes.blockingStatus === 'dispatched')
                ? 'checkout_reconciliation_required'
                : 'checkout_in_progress',
            };
          }

          return { blocked: null, resolvedPlan, attemptToken: lockRes.attemptToken };
        });

        if (prep.blocked === 'active_subscription') {
          throw new DodoBillingError(
            'SUBSCRIPTION_ALREADY_ACTIVE',
            'An active or pending subscription already exists for this account. Use Customer Portal to manage or change plans.',
            409
          );
        }
        if (prep.blocked === 'checkout_reconciliation_required') {
          throw new DodoBillingError(
            'CHECKOUT_RECONCILIATION_REQUIRED',
            'A previous checkout attempt has an ambiguous outcome and requires reconciliation before starting a new checkout session.',
            409
          );
        }
        if (prep.blocked === 'checkout_in_progress') {
          throw new DodoBillingError(
            'CHECKOUT_IN_PROGRESS',
            'A checkout session request is already in progress for this account. Please wait and retry.',
            409
          );
        }
        if (prep.blocked === 'plan_unavailable') {
          throw new DodoBillingError('CHECKOUT_FAILED', 'Requested plan is unavailable.', 404);
        }
        if (prep.blocked === 'product_mismatch') {
          throw new DodoBillingError(
            'CHECKOUT_FAILED',
            'Configured plan Dodo product ID conflicts with environment configuration.',
            503
          );
        }
        if (prep.blocked) {
          throw new DodoBillingError(
            'CHECKOUT_FAILED',
            'Plan checkout is not configured with a Dodo product ID yet.',
            503
          );
        }

        acquiredAttemptToken = prep.attemptToken;

        // Durable post-dispatch boundary BEFORE external HTTP: if process crashes after this,
        // the attempt stays `'dispatched'` and cannot expire into duplicate checkout sessions.
        let dispatched;
        try {
          dispatched = await markCheckoutDispatched({
            db: pool,
            userId: req.auth.userId,
            attemptToken: acquiredAttemptToken,
          });
        } catch (dispatchDbErr) {
          logger?.warn?.('Failed to mark checkout attempt dispatched before provider call', {
            userId: req.auth.userId,
            attemptToken: acquiredAttemptToken,
            err: dispatchDbErr,
          });
          await releaseCheckoutLock({
            db: pool,
            userId: req.auth.userId,
            attemptToken: acquiredAttemptToken,
          }).catch((relErr) => {
            logger?.warn?.('Failed to release pre-dispatch checkout lock after DB error', {
              userId: req.auth.userId,
              attemptToken: acquiredAttemptToken,
              err: relErr,
            });
          });
          acquiredAttemptToken = null;
          throw dispatchDbErr;
        }

        if (!dispatched) {
          acquiredAttemptToken = null;
          throw new DodoBillingError(
            'CHECKOUT_IN_PROGRESS',
            'Checkout session reservation changed before dispatch. Please retry.',
            409
          );
        }

        let session;
        try {
          session = await dodoClient.createCheckoutSession({
            productId: prep.resolvedPlan.productId,
            userId: req.auth.userId,
            email: req.auth.email,
            dodoCustomerId: req.user?.dodo_customer_id || null,
            returnUrl,
            planCode: prep.resolvedPlan.planRow.code,
            attemptToken: acquiredAttemptToken,
          });
        } catch (providerErr) {
          const isAmbiguous = providerErr?.ambiguousOutcome === true || !(providerErr instanceof DodoBillingError);
          if (isAmbiguous) {
            await markCheckoutReconciliationRequired({
              db: pool,
              userId: req.auth.userId,
              attemptToken: acquiredAttemptToken,
              errorCode: providerErr?.code || 'CHECKOUT_AMBIGUOUS',
              reason: providerErr?.message || 'Checkout session response lost or timed out after dispatch.',
            }).catch((lockErr) => {
              logger?.warn?.('Failed to persist checkout reconciliation_required state; attempt remains blocked in dispatched state', {
                userId: req.auth.userId,
                attemptToken: acquiredAttemptToken,
                err: lockErr,
              });
            });
          } else {
            await releaseCheckoutLock({
              db: pool,
              userId: req.auth.userId,
              attemptToken: acquiredAttemptToken,
            }).catch((relErr) => {
              logger?.warn?.('Failed to release checkout lock after definite provider rejection', {
                userId: req.auth.userId,
                attemptToken: acquiredAttemptToken,
                err: relErr,
              });
            });
          }
          acquiredAttemptToken = null;
          throw providerErr;
        }

        await releaseCheckoutLock({
          db: pool,
          userId: req.auth.userId,
          attemptToken: acquiredAttemptToken,
        }).catch((relErr) => {
          logger?.warn?.('Failed to release checkout lock after successful checkout session creation', {
            userId: req.auth.userId,
            attemptToken: acquiredAttemptToken,
            err: relErr,
          });
        });
        acquiredAttemptToken = null;

        res.status(201).json({
          sessionId: session.sessionId,
          checkoutUrl: session.checkoutUrl,
        });
      } catch (err) {
        next(err);
      } finally {
        if (acquiredAttemptToken) {
          await releaseCheckoutLock({
            db: pool,
            userId: req.auth.userId,
            attemptToken: acquiredAttemptToken,
          }).catch((relErr) => {
            logger?.warn?.('Failed to release pre-dispatch checkout lock in finally handler', {
              userId: req.auth.userId,
              attemptToken: acquiredAttemptToken,
              err: relErr,
            });
          });
        }
      }
    }
  );

  router.post(
    '/portal-session',
    ipRateLimit,
    requireAuth,
    billingRateLimit,
    validatePortalRequest(config),
    async (req, res, next) => {
      try {
        const userResult = await pool.query(
          'SELECT dodo_customer_id FROM users WHERE id = $1 LIMIT 1',
          [req.auth.userId]
        );
        const dodoCustomerId = userResult.rows[0]?.dodo_customer_id || null;
        if (!dodoCustomerId) {
          throw new DodoBillingError('PORTAL_UNAVAILABLE', 'No Dodo billing customer exists for this account.', 404);
        }

        const portal = await dodoClient.createCustomerPortalSession({
          dodoCustomerId,
          returnUrl: req.validatedBody.returnUrl,
        });

        res.json({
          url: portal.url,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = {
  createBillingRouter,
};
