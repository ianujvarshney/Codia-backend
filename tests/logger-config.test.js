'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { loadConfig } = require('../config/env');
const { sanitizeText, createLogger } = require('../services/logger.service');

test('Config Validation & Logger Secret Redaction', async (t) => {
  const { env, privateKeyPem, publicKeyPem } = createTestEnvAndKeys();

  await t.test('rejects live Dodo mode, live Dodo keys, and mismatched Ed25519 keys', () => {
    assert.throws(
      () => loadConfig({ ...env, DODO_ENVIRONMENT: 'live' }),
      /DODO_ENVIRONMENT must be "test"/
    );
    assert.throws(
      () => loadConfig({ ...env, DODO_API_KEY: 'dp_live_should_not_pass' }),
      /Live Dodo API keys are prohibited/
    );
    assert.throws(
      () => loadConfig({ ...env, DODO_API_BASE_URL: 'https://live.dodopayments.com' }),
      /must target https:\/\/test\.dodopayments\.com/
    );

    const other = require('node:crypto').generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    assert.throws(
      () => loadConfig({ ...env, ENTITLEMENT_PUBLIC_KEY_PEM: other.publicKey, ENTITLEMENT_PRIVATE_KEY_PEM: privateKeyPem }),
      /do not match/
    );

    assert.throws(
      () => loadConfig({ ...env, ENTITLEMENT_AUDIENCE: '' }),
      /Missing required environment variable: ENTITLEMENT_AUDIENCE/
    );

    const valid = loadConfig(env);
    assert.strictEqual(valid.entitlements.publicKeyPem, publicKeyPem);
    assert.strictEqual(valid.trustProxy, false);

    assert.throws(
      () => loadConfig({ ...env, TRUST_PROXY: 'true' }),
      /TRUST_PROXY cannot be "true"/
    );
    assert.throws(
      () => loadConfig({ ...env, TRUST_PROXY: 'invalid-host' }),
      /Invalid TRUST_PROXY entry/
    );
    assert.strictEqual(loadConfig({ ...env, TRUST_PROXY: '1' }).trustProxy, 1);
    assert.strictEqual(loadConfig({ ...env, TRUST_PROXY: 'loopback' }).trustProxy, 'loopback');
    assert.deepStrictEqual(
      loadConfig({ ...env, TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).trustProxy,
      ['10.0.0.0/8', '127.0.0.1']
    );
  });

  await t.test('redacts Dodo keys, webhook secrets, signatures, JWTs, OAuth codes, and PEM private keys from logs', () => {
    const captured = [];
    const logger = createLogger({
      log: (s) => captured.push(s),
      warn: (s) => captured.push(s),
      error: (s) => captured.push(s),
    });

    const jwt = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sigPart1234567890';
    logger.error('Auth/billing fault', {
      authorization: `Bearer ${jwt}`,
      webhookSignature: 'v1,abcdefghijklmnopqrstuvwxyz123456',
      dodoApiKey: 'dp_test_secretvalue123456',
      detail: `Failed with ${privateKeyPem} and whsec_secret1234567890 and ?code=oauth_code_123456`,
    });

    const line = captured[0];
    assert.strictEqual(line.includes('dp_test_secretvalue123456'), false);
    assert.strictEqual(line.includes('whsec_secret1234567890'), false);
    assert.strictEqual(line.includes('abcdefghijklmnopqrstuvwxyz123456'), false);
    assert.strictEqual(line.includes('BEGIN PRIVATE KEY'), false);
    assert.strictEqual(line.includes('oauth_code_123456'), false);
    assert.strictEqual(line.includes('eyJhbGciOiJFUzI1NiJ9'), false);
    assert.strictEqual(sanitizeText('Healthy checkout session created'), 'Healthy checkout session created');
  });
});
