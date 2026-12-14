'use strict';

const crypto = require('node:crypto');
const { loadConfig } = require('../../config/env');

function createTestEnvAndKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const webhookSecretBytes = crypto.randomBytes(32);
  const webhookSecret = `whsec_${webhookSecretBytes.toString('base64')}`;

  const env = {
    NODE_ENV: 'test',
    PORT: '4001',
    ALLOWED_ORIGINS: 'https://codia.example.com',
    DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/codia_test',
    SUPABASE_URL: 'https://unit-test.supabase.co',
    SUPABASE_JWT_AUDIENCE: 'authenticated',
    DODO_ENVIRONMENT: 'test',
    DODO_API_BASE_URL: 'https://test.dodopayments.com',
    DODO_API_KEY: 'dp_test_mock_api_key_1234567890',
    DODO_WEBHOOK_SECRET: webhookSecret,
    DODO_DEFAULT_RETURN_URL: 'https://codia.example.com/billing/return',
    DODO_ALLOWED_RETURN_ORIGINS: 'https://codia.example.com',
    DODO_PRO_PRODUCT_ID: 'pdt_test_pro_001',
    DODO_TEAM_PRODUCT_ID: 'pdt_test_team_001',
    ENTITLEMENT_KEY_ID: 'codia-test-key-1',
    ENTITLEMENT_ISSUER: 'https://api.codia.example.com',
    ENTITLEMENT_AUDIENCE: 'codia-desktop',
    ENTITLEMENT_TTL_SECONDS: '3600',
    ENTITLEMENT_GRACE_SECONDS: '86400',
    ENTITLEMENT_PRIVATE_KEY_PEM: privateKey,
    ENTITLEMENT_PUBLIC_KEY_PEM: publicKey,
    DODO_WEBHOOK_TOLERANCE_SECONDS: '300',
  };

  return {
    env,
    config: loadConfig(env),
    privateKeyPem: privateKey.trim(),
    publicKeyPem: publicKey.trim(),
    webhookSecret,
  };
}

function signWebhookPayload({ webhookId, timestampSec, rawBody, secret }) {
  const clean = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const keyBytes = Buffer.from(clean, 'base64');
  const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const sig = crypto
    .createHmac('sha256', keyBytes)
    .update(`${webhookId}.${timestampSec}.${rawStr}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

module.exports = {
  createTestEnvAndKeys,
  signWebhookPayload,
};
