'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

function isValidCidrOrIp(entry) {
  const slashIdx = entry.indexOf('/');
  if (slashIdx === -1) {
    return net.isIP(entry) !== 0;
  }
  const ip = entry.slice(0, slashIdx);
  const prefixRaw = entry.slice(slashIdx + 1);
  if (!/^\d{1,3}$/.test(prefixRaw)) return false;
  const prefix = Number.parseInt(prefixRaw, 10);
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) return prefix >= 0 && prefix <= 32;
  if (ipVersion === 6) return prefix >= 0 && prefix <= 128;
  return false;
}

/**
 * Safely parse Express `trust proxy` configuration.
 * Rejects `true` (which trusts arbitrary `X-Forwarded-For` headers from untrusted peers).
 * Accepts `false`/`0` (disabled), integer hop counts `1..10`, safe Express presets
 * (`loopback`, `linklocal`, `uniquelocal`), or a comma-separated IP/CIDR allowlist.
 */
function parseTrustProxy(raw) {
  if (raw === undefined || raw === null) return false;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.toLowerCase() === 'false' || trimmed === '0') {
    return false;
  }
  if (trimmed.toLowerCase() === 'true') {
    throw new Error('TRUST_PROXY cannot be "true" (arbitrary forwarded IPs are unsafe); set an explicit hop count, preset, or IP/CIDR allowlist');
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number.parseInt(trimmed, 10);
    if (hops < 1 || hops > 10) {
      throw new Error('TRUST_PROXY hop count must be between 1 and 10');
    }
    return hops;
  }

  const SAFE_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
  const entries = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) return false;

  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!SAFE_PRESETS.has(lower) && !isValidCidrOrIp(entry)) {
      throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
    }
  }
  return entries.length === 1 ? entries[0] : entries;
}

function parsePositiveInt(raw, name, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required integer environment variable: ${name}`);
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, name, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required integer environment variable: ${name}`);
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer`);
  }
  return parsed;
}

function requireNonEmptyString(raw, name) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return raw.trim();
}

function normalizeHttpsUrl(raw, name, { allowHttpLocalhost = false } = {}) {
  const val = requireNonEmptyString(raw, name);
  let parsed;
  try {
    parsed = new URL(val);
  } catch (_) {
    throw new Error(`Invalid URL in environment variable ${name}`);
  }
  const isLocalHttp = allowHttpLocalhost && parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`Environment variable ${name} must use https://`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function parseOriginList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const origins = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Invalid origin protocol in allowlist: ${parsed.protocol}`);
    }
    origins.push(parsed.origin);
  }
  return Array.from(new Set(origins));
}

function normalizePem(raw, name) {
  const value = requireNonEmptyString(raw, name).replace(/\\n/g, '\n');
  return value;
}

function validateEd25519KeyPair(privateKeyPem, publicKeyPem) {
  let privateKey;
  let publicKey;
  try {
    privateKey = crypto.createPrivateKey(privateKeyPem);
  } catch (_) {
    throw new Error('Invalid ENTITLEMENT_PRIVATE_KEY_PEM: unable to parse PEM private key');
  }
  try {
    publicKey = crypto.createPublicKey(publicKeyPem);
  } catch (_) {
    throw new Error('Invalid ENTITLEMENT_PUBLIC_KEY_PEM: unable to parse PEM public key');
  }

  if (privateKey.asymmetricKeyType !== 'ed25519' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Entitlement signing keys must use Ed25519');
  }

  const probe = Buffer.from('codia-keypair-probe');
  const sig = crypto.sign(null, probe, privateKey);
  if (!crypto.verify(null, probe, publicKey, sig)) {
    throw new Error('ENTITLEMENT_PRIVATE_KEY_PEM and ENTITLEMENT_PUBLIC_KEY_PEM do not match');
  }
}

function loadConfig(env = process.env) {
  const nodeEnv = (env.NODE_ENV || 'development').trim();
  const port = parsePositiveInt(env.PORT, 'PORT', 4000);
  const databaseUrl = requireNonEmptyString(env.DATABASE_URL, 'DATABASE_URL');
  const supabaseUrl = normalizeHttpsUrl(env.SUPABASE_URL, 'SUPABASE_URL', { allowHttpLocalhost: nodeEnv !== 'production' });
  const supabaseJwtAudience = requireNonEmptyString(env.SUPABASE_JWT_AUDIENCE || 'authenticated', 'SUPABASE_JWT_AUDIENCE');

  const dodoEnv = (env.DODO_ENVIRONMENT || 'test').trim().toLowerCase();
  if (dodoEnv !== 'test') {
    throw new Error('DODO_ENVIRONMENT must be "test" for Task 5.2 (live payments are disabled)');
  }

  const dodoApiBaseUrl = normalizeHttpsUrl(
    env.DODO_API_BASE_URL || 'https://test.dodopayments.com',
    'DODO_API_BASE_URL'
  );
  if (dodoApiBaseUrl !== 'https://test.dodopayments.com') {
    throw new Error('DODO_API_BASE_URL must target https://test.dodopayments.com in Test Mode');
  }

  const dodoApiKey = requireNonEmptyString(env.DODO_API_KEY, 'DODO_API_KEY');
  if (dodoApiKey.startsWith('dp_live_') || dodoApiKey.startsWith('dodo_live_')) {
    throw new Error('Live Dodo API keys are prohibited in Dodo Test Mode');
  }

  const dodoWebhookSecret = requireNonEmptyString(env.DODO_WEBHOOK_SECRET, 'DODO_WEBHOOK_SECRET');
  const dodoDefaultReturnUrl = normalizeHttpsUrl(env.DODO_DEFAULT_RETURN_URL, 'DODO_DEFAULT_RETURN_URL', { allowHttpLocalhost: nodeEnv !== 'production' });
  const dodoAllowedReturnOrigins = parseOriginList(env.DODO_ALLOWED_RETURN_ORIGINS || new URL(dodoDefaultReturnUrl).origin);

  const entitlementKeyId = requireNonEmptyString(env.ENTITLEMENT_KEY_ID, 'ENTITLEMENT_KEY_ID');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(entitlementKeyId)) {
    throw new Error('ENTITLEMENT_KEY_ID must match ^[a-zA-Z0-9_-]{1,64}$');
  }

  const entitlementIssuer = normalizeHttpsUrl(env.ENTITLEMENT_ISSUER, 'ENTITLEMENT_ISSUER', { allowHttpLocalhost: nodeEnv !== 'production' });
  const entitlementAudience = requireNonEmptyString(env.ENTITLEMENT_AUDIENCE, 'ENTITLEMENT_AUDIENCE');
  const entitlementTtlSeconds = parsePositiveInt(env.ENTITLEMENT_TTL_SECONDS, 'ENTITLEMENT_TTL_SECONDS', 3600);
  const entitlementGraceSeconds = parseNonNegativeInt(env.ENTITLEMENT_GRACE_SECONDS, 'ENTITLEMENT_GRACE_SECONDS', 0);
  const entitlementPrivateKeyPem = normalizePem(env.ENTITLEMENT_PRIVATE_KEY_PEM, 'ENTITLEMENT_PRIVATE_KEY_PEM');
  const entitlementPublicKeyPem = normalizePem(env.ENTITLEMENT_PUBLIC_KEY_PEM, 'ENTITLEMENT_PUBLIC_KEY_PEM');

  validateEd25519KeyPair(entitlementPrivateKeyPem, entitlementPublicKeyPem);

  const webhookToleranceSeconds = parsePositiveInt(env.DODO_WEBHOOK_TOLERANCE_SECONDS, 'DODO_WEBHOOK_TOLERANCE_SECONDS', 300);
  const allowedOrigins = parseOriginList(env.ALLOWED_ORIGINS || '');
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  const geminiApiKey = typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()
    ? env.GEMINI_API_KEY.trim()
    : null;
  const anthropicApiKey = typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim()
    ? env.ANTHROPIC_API_KEY.trim()
    : null;
  const geminiModel = (typeof env.GEMINI_MODEL === 'string' && env.GEMINI_MODEL.trim())
    ? env.GEMINI_MODEL.trim()
    : 'gemini-2.5-flash';
  const claudeModel = (typeof env.CLAUDE_MODEL === 'string' && env.CLAUDE_MODEL.trim())
    ? env.CLAUDE_MODEL.trim()
    : 'claude-haiku-5-5';
  const aiRequestTimeoutMs = parsePositiveInt(env.AI_REQUEST_TIMEOUT_MS, 'AI_REQUEST_TIMEOUT_MS', 45000);

  const dbKeepAliveEnabled = String(env.DB_KEEPALIVE_ENABLED ?? 'true').trim().toLowerCase() !== 'false' &&
    String(env.DB_KEEPALIVE_ENABLED ?? 'true').trim() !== '0';
  const dbKeepAliveIntervalHours = parsePositiveInt(
    env.DB_KEEPALIVE_INTERVAL_HOURS,
    'DB_KEEPALIVE_INTERVAL_HOURS',
    72
  );
  if (dbKeepAliveIntervalHours <= 24 || dbKeepAliveIntervalHours > 144) {
    throw new Error('DB_KEEPALIVE_INTERVAL_HOURS must be between 25 and 144 hours (not daily, strictly under 7 days)');
  }
  const supabaseRestKey = (
    (typeof env.SUPABASE_SERVICE_ROLE_KEY === 'string' && env.SUPABASE_SERVICE_ROLE_KEY.trim()) ||
    (typeof env.SUPABASE_ANON_KEY === 'string' && env.SUPABASE_ANON_KEY.trim()) ||
    ''
  ) || null;

  return Object.freeze({
    nodeEnv,
    port,
    trustProxy,
    allowedOrigins,
    databaseUrl,
    dbKeepAlive: Object.freeze({
      enabled: dbKeepAliveEnabled,
      intervalHours: dbKeepAliveIntervalHours,
    }),
    ai: Object.freeze({
      geminiApiKey,
      anthropicApiKey,
      geminiModel,
      claudeModel,
      requestTimeoutMs: aiRequestTimeoutMs,
    }),
    supabase: Object.freeze({
      url: supabaseUrl,
      issuer: `${supabaseUrl}/auth/v1`,
      jwksUri: `${supabaseUrl}/auth/v1/.well-known/jwks.json`,
      audience: supabaseJwtAudience,
      restKey: supabaseRestKey,
    }),
    dodo: Object.freeze({
      environment: dodoEnv,
      apiBaseUrl: dodoApiBaseUrl,
      apiKey: dodoApiKey,
      webhookSecret: dodoWebhookSecret,
      webhookToleranceSeconds,
      defaultReturnUrl: dodoDefaultReturnUrl,
      allowedReturnOrigins: dodoAllowedReturnOrigins,
      proProductId: env.DODO_PRO_PRODUCT_ID ? env.DODO_PRO_PRODUCT_ID.trim() : null,
      teamProductId: env.DODO_TEAM_PRODUCT_ID ? env.DODO_TEAM_PRODUCT_ID.trim() : null,
    }),
    entitlements: Object.freeze({
      keyId: entitlementKeyId,
      issuer: entitlementIssuer,
      audience: entitlementAudience,
      ttlSeconds: entitlementTtlSeconds,
      graceSeconds: entitlementGraceSeconds,
      privateKeyPem: entitlementPrivateKeyPem,
      publicKeyPem: entitlementPublicKeyPem,
    }),
  });
}

module.exports = {
  loadConfig,
  validateEd25519KeyPair,
};
