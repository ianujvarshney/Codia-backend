'use strict';

const { withTransaction } = require('../../db/pool');

class OfferError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'OfferError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Fetches active, unexpired promotional storage and question grants for a user.
 */
async function getActiveOfferBonuses(db, userId, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const res = await db.query(
    `SELECT id, offer_code, label, bonus_storage_bytes, bonus_questions, granted_at, expires_at
     FROM user_offer_grants
     WHERE user_id = $1
       AND (expires_at IS NULL OR expires_at > $2)
     ORDER BY granted_at DESC`,
    [userId, nowIso]
  );

  let bonusStorageBytes = 0;
  let bonusQuestions = 0;
  const activeOffers = [];

  for (const row of res.rows || []) {
    const storageBytes = Math.max(0, Math.trunc(Number(row.bonus_storage_bytes) || 0));
    const questions = Math.max(0, Math.trunc(Number(row.bonus_questions) || 0));
    bonusStorageBytes += storageBytes;
    bonusQuestions += questions;
    activeOffers.push({
      code: row.offer_code,
      label: row.label,
      bonusStorageBytes: storageBytes,
      bonusQuestions: questions,
      grantedAt: row.granted_at,
      expiresAt: row.expires_at || null,
    });
  }

  return {
    bonusStorageBytes,
    bonusQuestions,
    activeOffers,
  };
}

/**
 * Atomically redeems an active festival/promotional offer code for a user.
 */
async function redeemOfferForUser(pool, { userId, code, nowMs = Date.now() }) {
  const normalizedCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!normalizedCode || !/^[A-Z0-9_-]{3,48}$/.test(normalizedCode)) {
    throw new OfferError('INVALID_OFFER_CODE', 'Offer code format is invalid.', 400);
  }

  const nowDate = new Date(nowMs);
  return withTransaction(pool, async (client) => {
    const offerRes = await client.query(
      `SELECT code, title, description, offer_type, bonus_storage_bytes, bonus_questions, starts_at, expires_at, max_redemptions, is_active
       FROM promotional_offers
       WHERE code = $1`,
      [normalizedCode]
    );
    if (offerRes.rowCount === 0) {
      throw new OfferError('OFFER_NOT_FOUND', 'Offer code was not found.', 404);
    }

    const offer = offerRes.rows[0];
    if (!offer.is_active) {
      throw new OfferError('OFFER_INACTIVE', 'This promotional offer is no longer active.', 410);
    }

    const startsAtMs = offer.starts_at ? Date.parse(offer.starts_at) : null;
    if (Number.isFinite(startsAtMs) && startsAtMs > nowMs) {
      throw new OfferError('OFFER_NOT_STARTED', 'This promotional offer has not started yet.', 400);
    }

    const expiresAtMs = offer.expires_at ? Date.parse(offer.expires_at) : null;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
      throw new OfferError('OFFER_EXPIRED', 'This promotional offer has expired.', 410);
    }

    const existingGrantRes = await client.query(
      `SELECT id
       FROM user_offer_grants
       WHERE user_id = $1 AND offer_code = $2`,
      [userId, normalizedCode]
    );
    if (existingGrantRes.rowCount > 0) {
      throw new OfferError('OFFER_ALREADY_REDEEMED', 'You have already redeemed this offer.', 409);
    }

    if (Number.isFinite(Number(offer.max_redemptions)) && Number(offer.max_redemptions) > 0) {
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS total_count
         FROM user_offer_grants
         WHERE offer_code = $1`,
        [normalizedCode]
      );
      const totalCount = Number(countRes.rows[0]?.total_count || 0);
      if (totalCount >= Number(offer.max_redemptions)) {
        throw new OfferError('OFFER_REDEMPTION_LIMIT_REACHED', 'This offer has reached its maximum redemptions.', 410);
      }
    }

    const bonusStorageBytes = Math.max(0, Math.trunc(Number(offer.bonus_storage_bytes) || 0));
    const bonusQuestions = Math.max(0, Math.trunc(Number(offer.bonus_questions) || 0));
    const insertRes = await client.query(
      `INSERT INTO user_offer_grants (
         user_id, offer_code, label, bonus_storage_bytes, bonus_questions, granted_at, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, offer_code, label, bonus_storage_bytes, bonus_questions, granted_at, expires_at`,
      [
        userId,
        normalizedCode,
        offer.title,
        bonusStorageBytes,
        bonusQuestions,
        nowDate.toISOString(),
        offer.expires_at || null,
      ]
    );

    const granted = insertRes.rows[0];
    return {
      code: granted.offer_code,
      label: granted.label,
      offerType: offer.offer_type,
      bonusStorageBytes: Number(granted.bonus_storage_bytes || 0),
      bonusQuestions: Number(granted.bonus_questions || 0),
      grantedAt: granted.granted_at,
      expiresAt: granted.expires_at || null,
    };
  });
}

module.exports = {
  OfferError,
  getActiveOfferBonuses,
  redeemOfferForUser,
};
