'use strict';

class DodoBillingError extends Error {
  constructor(code, message, status = 502, { ambiguousOutcome = false } = {}) {
    super(message);
    this.name = 'DodoBillingError';
    this.code = code;
    this.status = status;
    this.ambiguousOutcome = Boolean(ambiguousOutcome);
  }
}

function readJsonWithAbortSignal(response, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('The operation was aborted due to timeout');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const onAbort = () => {
      const abortErr = new Error('The operation was aborted due to timeout');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => response.json())
      .then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
  });
}

function createDodoClient(config, options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is required for Dodo client');
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 15000;

  if (config.dodo.environment !== 'test' || config.dodo.apiBaseUrl !== 'https://test.dodopayments.com') {
    throw new Error('Dodo client is restricted to Test Mode (https://test.dodopayments.com)');
  }

  async function requestJson(endpointPath, payload) {
    const url = `${config.dodo.apiBaseUrl}${endpointPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers = {
      Authorization: `Bearer ${config.dodo.apiKey}`,
      Accept: 'application/json',
    };
    const fetchInit = {
      method: 'POST',
      headers,
      signal: controller.signal,
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchInit.body = JSON.stringify(payload);
    }

    let response;
    let data = null;
    try {
      response = await fetchImpl(url, fetchInit);
      try {
        data = await readJsonWithAbortSignal(response, controller.signal);
      } catch (parseErr) {
        if (controller.signal.aborted || parseErr?.name === 'AbortError') {
          throw parseErr;
        }
        data = null;
      }
    } catch (_) {
      throw new DodoBillingError(
        'BILLING_UNAVAILABLE',
        'Unable to reach or complete response from Dodo Payments API.',
        502,
        { ambiguousOutcome: true }
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const isServerFailure = response.status >= 500;
      throw new DodoBillingError(
        isServerFailure ? 'BILLING_UNAVAILABLE' : 'CHECKOUT_FAILED',
        `Dodo Payments API rejected request with HTTP ${response.status}.`,
        isServerFailure ? 502 : 400,
        { ambiguousOutcome: isServerFailure }
      );
    }

    return data;
  }

  async function createCheckoutSession({ productId, userId, email, dodoCustomerId, returnUrl, planCode, attemptToken }) {
    if (typeof productId !== 'string' || productId.trim().length === 0) {
      throw new DodoBillingError(
        'CHECKOUT_FAILED',
        'Configured Dodo product ID is missing for requested plan.',
        400,
        { ambiguousOutcome: false }
      );
    }

    const metadata = {
      codia_user_id: userId,
      plan_code: planCode,
    };
    if (typeof attemptToken === 'string' && attemptToken.trim().length > 0) {
      metadata.codia_attempt_id = attemptToken.trim();
    }

    const body = {
      product_cart: [
        {
          product_id: productId.trim(),
          quantity: 1,
        },
      ],
      return_url: returnUrl,
      metadata,
    };

    if (typeof dodoCustomerId === 'string' && dodoCustomerId.trim().length > 0) {
      body.customer = { customer_id: dodoCustomerId.trim() };
    } else if (email) {
      body.customer = { email };
    }

    const data = await requestJson('/checkouts', body);
    const sessionId = typeof data?.session_id === 'string' ? data.session_id.trim() : '';
    const checkoutUrl = typeof data?.checkout_url === 'string' ? data.checkout_url.trim() : '';

    // HTTP 2xx already occurred on Dodo's side; malformed/incomplete response must not be assumed not created
    if (!sessionId || !checkoutUrl) {
      throw new DodoBillingError(
        'CHECKOUT_FAILED',
        'Dodo Checkout Session response omitted session_id or checkout_url.',
        502,
        { ambiguousOutcome: true }
      );
    }

    let parsedCheckoutUrl;
    try {
      parsedCheckoutUrl = new URL(checkoutUrl);
    } catch (_) {
      throw new DodoBillingError(
        'CHECKOUT_FAILED',
        'Dodo Checkout Session returned an invalid checkout_url.',
        502,
        { ambiguousOutcome: true }
      );
    }
    if (parsedCheckoutUrl.protocol !== 'https:') {
      throw new DodoBillingError(
        'CHECKOUT_FAILED',
        'Dodo Checkout Session URL must use HTTPS.',
        502,
        { ambiguousOutcome: true }
      );
    }

    return Object.freeze({
      sessionId,
      checkoutUrl: parsedCheckoutUrl.toString(),
    });
  }

  async function createCustomerPortalSession({ dodoCustomerId, returnUrl }) {
    if (typeof dodoCustomerId !== 'string' || dodoCustomerId.trim().length === 0) {
      throw new DodoBillingError('PORTAL_UNAVAILABLE', 'No billing customer record exists for this account.', 404);
    }

    const query = new URLSearchParams();
    if (returnUrl) {
      query.set('return_url', returnUrl);
    }
    const querySuffix = query.toString() ? `?${query.toString()}` : '';

    const data = await requestJson(
      `/customers/${encodeURIComponent(dodoCustomerId.trim())}/customer-portal/session${querySuffix}`,
      undefined
    );

    const link = typeof data?.link === 'string' ? data.link.trim() : '';
    if (!link) {
      throw new DodoBillingError('PORTAL_UNAVAILABLE', 'Dodo Customer Portal response omitted link.', 502);
    }

    let parsedLink;
    try {
      parsedLink = new URL(link);
    } catch (_) {
      throw new DodoBillingError('PORTAL_UNAVAILABLE', 'Dodo Customer Portal returned an invalid URL.', 502);
    }
    if (parsedLink.protocol !== 'https:') {
      throw new DodoBillingError('PORTAL_UNAVAILABLE', 'Dodo Customer Portal URL must use HTTPS.', 502);
    }

    return Object.freeze({
      url: parsedLink.toString(),
    });
  }

  return {
    createCheckoutSession,
    createCustomerPortalSession,
  };
}

module.exports = {
  DodoBillingError,
  createDodoClient,
};
