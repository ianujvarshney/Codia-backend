'use strict';

const { SupabaseAuthError } = require('../services/auth/supabase-auth.service');

function createAuthMiddleware({ authService, pool }) {
  return async function requireAuth(req, _res, next) {
    try {
      const header = req.headers?.authorization;
      if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
        throw new SupabaseAuthError('AUTH_REQUIRED', 'Authorization Bearer token is required.', 401);
      }
      const token = header.slice('Bearer '.length).trim();
      const claims = await authService.verifyAccessToken(token);
      req.auth = claims;
      if (pool && typeof authService.upsertUserFromClaims === 'function') {
        req.user = await authService.upsertUserFromClaims(pool, claims);
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  createAuthMiddleware,
};
