'use strict';

const { sanitizeText } = require('../services/logger.service');

function createErrorMiddleware(logger) {
  return function errorMiddleware(err, req, res, _next) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
      ? err.status
      : (err?.type === 'entity.parse.failed' ? 400 : 500);

    const code = err?.type === 'entity.parse.failed'
      ? 'INVALID_JSON'
      : (typeof err?.code === 'string' && err.code ? err.code : (status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'));

    const rawMsg = status >= 500
      ? 'An internal server error occurred.'
      : (typeof err?.message === 'string' && err.message.trim() ? err.message : 'Request failed.');

    const safeMessage = sanitizeText(rawMsg);

    if (logger && typeof logger.error === 'function') {
      logger.error('Request error handled', {
        method: req.method,
        path: req.path,
        status,
        code,
        err,
      });
    }

    return res.status(status).json({
      error: {
        code,
        message: safeMessage,
      },
    });
  };
}

module.exports = {
  createErrorMiddleware,
};
