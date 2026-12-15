'use strict';

const crypto = require('node:crypto');
const {
  createFreeFeatureMap,
  normalizeCanonicalFeatures,
} = require('./feature-catalog');

const ENTITLEMENT_TOKEN_ALGORITHM = 'Ed25519';
const ENTITLEMENT_TOKEN_TYP = 'codia-entitlement+jwt';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
}

function base64UrlDecode(segment) {
  return Buffer.from(segment, 'base64url');
}

function sanitizeTokenQuota(rawQuota) {
  if (!rawQuota || typeof rawQuota !== 'object' || Array.isArray(rawQuota)) {
    return {};
  }
  const clean = {};
  for (const [k, v] of Object.entries(rawQuota)) {
    if (v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      clean[k] = v;
    }
  }
  return clean;
}

function resolveEffectiveEntitlementState(row, nowMs, ttlSeconds, graceSeconds) {
  const issuedAt = nowMs;
  const defaultExpiresAt = issuedAt + ttlSeconds * 1000;

  if (!row) {
    return {
      plan: 'free',
      status: 'unlicensed',
      aiMode: 'byok',
      features: createFreeFeatureMap(),
      quota: {},
      issuedAt,
      expiresAt: defaultExpiresAt,
      graceUntil: null,
    };
  }

  let status = row.status || 'unlicensed';
  let plan = row.plan_code || 'free';
  let features = normalizeCanonicalFeatures(row.features);
  let quota = sanitizeTokenQuota(row.quota);

  const effectiveUntilMs = row.effective_until ? Date.parse(row.effective_until) : null;
  let graceUntilMs = row.grace_until ? Date.parse(row.grace_until) : null;

  if ((status === 'active' || status === 'trialing') && Number.isFinite(effectiveUntilMs) && effectiveUntilMs < nowMs) {
    if (!Number.isFinite(graceUntilMs) && graceSeconds > 0) {
      graceUntilMs = effectiveUntilMs + graceSeconds * 1000;
    }
    if (Number.isFinite(graceUntilMs) && graceUntilMs >= nowMs) {
      status = 'grace_period';
    } else {
      status = 'expired';
      plan = 'free';
      features = createFreeFeatureMap();
      quota = {};
    }
  } else if (status === 'past_due') {
    if (Number.isFinite(graceUntilMs)) {
      if (graceUntilMs >= nowMs) {
        status = 'grace_period';
      } else {
        status = 'expired';
        plan = 'free';
        features = createFreeFeatureMap();
        quota = {};
      }
    } else {
      plan = 'free';
      features = createFreeFeatureMap();
      quota = {};
    }
  } else if (status === 'canceled' || status === 'expired' || status === 'unlicensed') {
    plan = 'free';
    features = createFreeFeatureMap();
    quota = {};
  } else if (plan === 'free') {
    features = createFreeFeatureMap();
    quota = {};
  }

  const expiresAt = Number.isFinite(effectiveUntilMs)
    ? Math.max(issuedAt, Math.min(defaultExpiresAt, effectiveUntilMs))
    : defaultExpiresAt;

  const normalizedGraceUntil = Number.isFinite(graceUntilMs)
    ? Math.max(expiresAt, graceUntilMs)
    : (graceSeconds > 0 && (status === 'active' || status === 'trialing')
      ? expiresAt + graceSeconds * 1000
      : null);

  return {
    plan,
    status,
    aiMode: row.ai_mode === 'managed' ? 'managed' : 'byok',
    features,
    quota,
    issuedAt,
    expiresAt,
    graceUntil: normalizedGraceUntil,
  };
}

function createEntitlementService({ pool, config }) {
  const privateKey = crypto.createPrivateKey(config.entitlements.privateKeyPem);

  function signPayload(payload) {
    const header = {
      alg: ENTITLEMENT_TOKEN_ALGORITHM,
      kid: config.entitlements.keyId,
      typ: ENTITLEMENT_TOKEN_TYP,
    };
    const encodedHeader = base64UrlEncode(JSON.stringify(header));
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  async function issueEntitlementForUser(userId, { nowMs = Date.now() } = {}) {
    const res = await pool.query(
      `SELECT user_id, plan_code, status, ai_mode, features, quota, effective_until, grace_until
       FROM entitlements
       WHERE user_id = $1`,
      [userId]
    );

    const resolved = resolveEffectiveEntitlementState(
      res.rows[0] || null,
      nowMs,
      config.entitlements.ttlSeconds,
      config.entitlements.graceSeconds
    );

    const tokenMetadata = {
      alg: ENTITLEMENT_TOKEN_ALGORITHM,
      kid: config.entitlements.keyId,
      typ: ENTITLEMENT_TOKEN_TYP,
      iss: config.entitlements.issuer,
      aud: config.entitlements.audience,
    };

    const entitlement = {
      userId,
      ...resolved,
      tokenMetadata,
    };

    const token = signPayload(entitlement);

    return {
      entitlement,
      token,
    };
  }

  function getPublicKeyMetadata() {
    return Object.freeze({
      alg: ENTITLEMENT_TOKEN_ALGORITHM,
      kid: config.entitlements.keyId,
      typ: ENTITLEMENT_TOKEN_TYP,
      iss: config.entitlements.issuer,
      aud: config.entitlements.audience,
      publicKeyPem: config.entitlements.publicKeyPem,
    });
  }

  return {
    issueEntitlementForUser,
    signPayload,
    getPublicKeyMetadata,
  };
}

function verifySignedEntitlementToken(token, { publicKeyPem, expectedIssuer, expectedAudience }) {
  if (typeof token !== 'string' || !token) {
    throw new Error('Missing entitlement token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed entitlement token structure');
  }
  const [encodedHeader, encodedPayload, encodedSig] = parts;
  const header = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8'));
  if (!header || header.alg !== ENTITLEMENT_TOKEN_ALGORITHM) {
    throw new Error('Unsupported entitlement signing algorithm');
  }
  if (header.typ !== ENTITLEMENT_TOKEN_TYP) {
    throw new Error('Unsupported entitlement token type');
  }
  const publicKey = crypto.createPublicKey(publicKeyPem);
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8');
  const sigBuf = base64UrlDecode(encodedSig);

  if (!crypto.verify(null, signingInput, publicKey, sigBuf)) {
    throw new Error('Invalid Ed25519 entitlement signature');
  }

  const payload = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8'));
  if (typeof expectedIssuer !== 'string' || !expectedIssuer.trim() || payload?.tokenMetadata?.iss !== expectedIssuer.trim()) {
    throw new Error('Unexpected entitlement issuer');
  }
  const expectedAud = typeof expectedAudience === 'string' ? expectedAudience.trim() : '';
  const tokenAud = payload?.tokenMetadata?.aud || payload?.aud;
  if (!expectedAud || typeof tokenAud !== 'string' || tokenAud.trim() !== expectedAud) {
    throw new Error('Unexpected entitlement audience');
  }
  return { header, payload };
}

module.exports = {
  ENTITLEMENT_TOKEN_ALGORITHM,
  ENTITLEMENT_TOKEN_TYP,
  resolveEffectiveEntitlementState,
  createEntitlementService,
  verifySignedEntitlementToken,
};
