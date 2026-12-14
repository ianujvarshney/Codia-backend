'use strict';

const { sanitizeText } = require('../logger.service');

const DEFAULT_CHECKOUT_LOCK_TTL_SECONDS = 30;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

function sanitizePersistenceReason(reason) {
  const sanitized = sanitizeText(String(reason || 'Checkout session response outcome could not be verified.'))
    .replace(/https?:\/\/\S+/gi, '[REDACTED_URL]')
    .trim();
  return (sanitized || 'Checkout session response outcome could not be verified.').slice(0, 500);
}

/**
 * Acquire a short-lived pre-dispatch PostgreSQL lease in `checkout_attempts`.
 * Only expired pre-dispatch `'in_progress'` leases may be atomically replaced.
 * Active `'in_progress'`, post-dispatch `'dispatched'` (even if past TTL after crash),
 * and `'reconciliation_required'` attempts block duplicate session creation.
 */
async function acquireCheckoutLock({
  db,
  userId,
  attemptToken,
  planCode,
  ttlSeconds = DEFAULT_CHECKOUT_LOCK_TTL_SECONDS,
}) {
  const lockRes = await db.query(
    `INSERT INTO checkout_attempts (
       user_id, attempt_token, plan_code, status, expires_at, last_error_code, unresolved_reason, updated_at
     )
     VALUES ($1, $2, $3, 'in_progress', NOW() + ($4 * INTERVAL '1 second'), NULL, NULL, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET attempt_token = EXCLUDED.attempt_token,
           plan_code = EXCLUDED.plan_code,
           status = 'in_progress',
           expires_at = EXCLUDED.expires_at,
           last_error_code = NULL,
           unresolved_reason = NULL,
           updated_at = NOW()
       WHERE checkout_attempts.status = 'in_progress'
         AND checkout_attempts.expires_at <= NOW()
     RETURNING attempt_token`,
    [userId, attemptToken, planCode, ttlSeconds]
  );

  if (lockRes.rowCount > 0) {
    return {
      acquired: true,
      attemptToken: lockRes.rows[0].attempt_token,
      blockingStatus: null,
    };
  }

  const existingRes = await db.query(
    `SELECT status, attempt_token, (expires_at <= NOW()) AS is_expired
     FROM checkout_attempts
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  );
  const existingRow = existingRes.rows[0];
  const existingStatus = existingRow?.status || 'in_progress';
  // While a live dispatched call is still within its 30s lease window, report in-flight concurrency;
  // once expired without resolution, surface it as needing reconciliation (never auto-overwriting).
  const blockingStatus = existingStatus === 'dispatched' && !existingRow?.is_expired
    ? 'in_progress'
    : existingStatus;

  return {
    acquired: false,
    attemptToken: null,
    blockingStatus,
  };
}

/**
 * Durably mark a pre-dispatch lease as `'dispatched'` immediately before invoking
 * Dodo `POST /checkouts`. Once `'dispatched'`, the lock will never auto-expire
 * across worker crashes/restarts and requires explicit reconciliation or recovery.
 */
async function markCheckoutDispatched({ db, userId, attemptToken }) {
  const res = await db.query(
    `UPDATE checkout_attempts
     SET status = 'dispatched',
         updated_at = NOW()
     WHERE user_id = $1 AND attempt_token = $2 AND status = 'in_progress'`,
    [userId, attemptToken]
  );
  return res.rowCount > 0;
}

/**
 * Release a checkout lock strictly fenced by `attemptToken`.
 * Will never delete a newer attempt or a mismatched attempt token.
 */
async function releaseCheckoutLock({ db, userId, attemptToken }) {
  if (!isValidUuid(attemptToken)) {
    return false;
  }
  const res = await db.query(
    'DELETE FROM checkout_attempts WHERE user_id = $1 AND attempt_token = $2',
    [userId, attemptToken.trim()]
  );
  return res.rowCount > 0;
}

/**
 * Transition a dispatched checkout attempt to `'reconciliation_required'` after an
 * ambiguous provider outcome, sanitizing `reason` before database persistence.
 * Strictly fenced by `attempt_token` so stale workers cannot overwrite newer attempts.
 */
async function markCheckoutReconciliationRequired({ db, userId, attemptToken, errorCode, reason }) {
  if (!isValidUuid(attemptToken)) {
    return false;
  }
  const safeReason = sanitizePersistenceReason(reason);
  const safeCode = sanitizeText(String(errorCode || 'AMBIGUOUS_OUTCOME')).slice(0, 64) || 'AMBIGUOUS_OUTCOME';
  const res = await db.query(
    `UPDATE checkout_attempts
     SET status = 'reconciliation_required',
         last_error_code = $3,
         unresolved_reason = $4,
         updated_at = NOW()
     WHERE user_id = $1 AND attempt_token = $2`,
    [userId, attemptToken.trim(), safeCode, safeReason]
  );
  return res.rowCount > 0;
}

/**
 * Reconcile an unresolved checkout attempt once confirmed via exact `attemptToken`
 * correlation (from verified webhook `metadata.codia_attempt_id` or operator recovery).
 * Rejects missing or non-UUID tokens so unrelated events cannot clear pending locks.
 */
async function reconcileCheckoutAttempt({ db, userId, attemptToken }) {
  if (!isValidUuid(attemptToken)) {
    return false;
  }
  const res = await db.query(
    'DELETE FROM checkout_attempts WHERE user_id = $1 AND attempt_token = $2',
    [userId, attemptToken.trim()]
  );
  return res.rowCount > 0;
}

module.exports = {
  DEFAULT_CHECKOUT_LOCK_TTL_SECONDS,
  isValidUuid,
  sanitizePersistenceReason,
  acquireCheckoutLock,
  markCheckoutDispatched,
  releaseCheckoutLock,
  markCheckoutReconciliationRequired,
  reconcileCheckoutAttempt,
};
