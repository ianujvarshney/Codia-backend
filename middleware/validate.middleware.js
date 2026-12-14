'use strict';

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'INVALID_PAYLOAD';
    this.status = 400;
  }
}

const CHECKOUT_PLANS = new Set(['pro', 'team']);
const FORBIDDEN_CLIENT_FIELDS = ['userId', 'user_id', 'price', 'amount', 'status', 'entitlement', 'productId', 'product_id', 'dodoCustomerId', 'dodo_customer_id'];

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateReturnUrl(rawUrl, config) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') {
    return config.dodo.defaultReturnUrl;
  }
  if (typeof rawUrl !== 'string') {
    throw new ValidationError('returnUrl must be a string.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    throw new ValidationError('returnUrl must be a valid URL.');
  }
  const allowed = config.dodo.allowedReturnOrigins || [];
  if (!allowed.includes(parsed.origin)) {
    throw new ValidationError('returnUrl origin is not allowed.');
  }
  return parsed.toString();
}

function validateCheckoutRequest(config) {
  return function validateCheckout(req, _res, next) {
    try {
      if (!isPlainObject(req.body)) {
        throw new ValidationError('Request body must be a JSON object.');
      }
      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        if (forbidden in req.body) {
          throw new ValidationError(`Client-supplied field "${forbidden}" is not permitted.`);
        }
      }
      const plan = typeof req.body.plan === 'string' ? req.body.plan.trim() : '';
      if (!CHECKOUT_PLANS.has(plan)) {
        throw new ValidationError('plan must be one of: pro, team.');
      }
      const returnUrl = validateReturnUrl(req.body.returnUrl, config);
      req.validatedBody = { plan, returnUrl };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

function validatePortalRequest(config) {
  return function validatePortal(req, _res, next) {
    try {
      const body = req.body === undefined ? {} : req.body;
      if (!isPlainObject(body)) {
        throw new ValidationError('Request body must be a JSON object.');
      }
      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        if (forbidden in body) {
          throw new ValidationError(`Client-supplied field "${forbidden}" is not permitted.`);
        }
      }
      const returnUrl = validateReturnUrl(body.returnUrl, config);
      req.validatedBody = { returnUrl };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  ValidationError,
  validateReturnUrl,
  validateCheckoutRequest,
  validatePortalRequest,
};
