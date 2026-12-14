'use strict';

const { createRemoteJWKSet, jwtVerify } = require('jose');

class SupabaseAuthError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.name = 'SupabaseAuthError';
    this.code = code;
    this.status = status;
  }
}

function createSupabaseAuthService(config, options = {}) {
  const jwks = options.jwks || createRemoteJWKSet(new URL(config.supabase.jwksUri));
  const verifyFn = options.verifyJwt || (async (token) => {
    const { payload, protectedHeader } = await jwtVerify(token, jwks, {
      issuer: config.supabase.issuer,
      audience: config.supabase.audience,
      algorithms: ['RS256', 'ES256'],
    });
    return { payload, protectedHeader };
  });

  async function verifyAccessToken(rawToken) {
    if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      throw new SupabaseAuthError('AUTH_REQUIRED', 'Missing authentication bearer token.', 401);
    }

    const token = rawToken.trim();
    let result;
    try {
      result = await verifyFn(token);
    } catch (err) {
      const msg = err && err.code === 'ERR_JWT_EXPIRED'
        ? 'Supabase access token has expired.'
        : 'Invalid or unverifiable Supabase access token.';
      throw new SupabaseAuthError(
        err && err.code === 'ERR_JWT_EXPIRED' ? 'SESSION_EXPIRED' : 'AUTH_FAILED',
        msg,
        401
      );
    }

    const payload = result && result.payload;
    if (!payload || typeof payload.sub !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.sub.trim())) {
      throw new SupabaseAuthError('AUTH_FAILED', 'Token claims missing valid user identifier.', 401);
    }

    const email = typeof payload.email === 'string' && payload.email.trim().length > 0
      ? payload.email.trim().toLowerCase()
      : null;

    return Object.freeze({
      userId: payload.sub.trim(),
      email,
      role: typeof payload.role === 'string' ? payload.role : 'authenticated',
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : null,
      exp: typeof payload.exp === 'number' ? payload.exp : null,
    });
  }

  async function upsertUserFromClaims(db, claims) {
    const res = await db.query(
      `INSERT INTO users (id, email, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (id) DO UPDATE
         SET email = COALESCE(EXCLUDED.email, users.email),
             updated_at = NOW()
       RETURNING id, email, dodo_customer_id, created_at, updated_at`,
      [claims.userId, claims.email]
    );
    return res.rows[0];
  }

  return {
    verifyAccessToken,
    upsertUserFromClaims,
  };
}

module.exports = {
  SupabaseAuthError,
  createSupabaseAuthService,
};
