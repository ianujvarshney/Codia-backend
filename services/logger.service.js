'use strict';

function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    // PEM private keys (multi-line or escaped)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    // LLM provider API keys (Anthropic sk-ant-..., Gemini AIza...)
    .replace(/\bsk-ant-[a-zA-Z0-9_\-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bAIza[0-9A-Za-z_\-]{20,}\b/g, '[REDACTED_API_KEY]')
    // Dodo Payments keys
    .replace(/\b(?:dodo|dp)_(?:live|test|secret)_[a-zA-Z0-9_\-]{8,}\b/gi, '[REDACTED_API_KEY]')
    .replace(/\bdodo_[a-zA-Z0-9_\-]{12,}\b/gi, '[REDACTED_API_KEY]')
    // Webhook secrets (whsec_...)
    .replace(/\bwhsec_[a-zA-Z0-9+/=_\-]{8,}(?=\s|$|["',;)\]}])/g, '[REDACTED_WEBHOOK_SECRET]')
    // Webhook signature header fragments (v1,<base64>)
    .replace(/\bv1,[a-zA-Z0-9+/=]{16,}/g, 'v1,[REDACTED_SIGNATURE]')
    // JWTs (3-part base64url starting with eyJ)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Bearer / Basic credentials
    .replace(/\b(Bearer|Basic)\s+[a-zA-Z0-9_\-\.=+/]{12,}(?=\s|$|["',;)\]}])/gi, '$1 [REDACTED_TOKEN]')
    // URL query/fragment credentials & OAuth codes
    .replace(/([?&#](?:key|api_key|token|access_token|refresh_token|id_token|code|auth_code|code_verifier|client_secret|webhook_secret|secret)=)[^&\s#]+/gi, '$1[REDACTED]')
    // Key-value secrets in headers/config/JSON (requires explicit : or =)
    .replace(/(["']?(?:dodo[_-]?(?:api[_-]?key|webhook[_-]?secret)|webhook[_-]?(?:secret|signature)|supabase[_-]?(?:service[_-]?role[_-]?key|jwt[_-]?secret)|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth(?:orization)?[_-]?code|code[_-]?verifier|api[_-]?key|secret|token|password|authorization)["']?\s*[:=]\s*["']?)[a-zA-Z0-9_.+/=\-]{6,}["']?/gi, '$1[REDACTED]');
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  try {
    const seen = new WeakSet();
    const rawJson = JSON.stringify(meta, (key, value) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        if (value instanceof Error) {
          return {
            name: value.name,
            message: sanitizeText(value.message || ''),
            code: value.code,
          };
        }
      }
      if (typeof key === 'string' && /^(?:authorization|dodoApiKey|webhookSecret|privateKeyPem|privateKey|accessToken|refreshToken|geminiApiKey|anthropicApiKey|token|secret|password|signature|webhookSignature)$/i.test(key)) {
        return '[REDACTED]';
      }
      if (typeof value === 'string') {
        return sanitizeText(value);
      }
      return value;
    });
    return JSON.parse(rawJson);
  } catch (_) {
    return { meta: '[Unserializable]' };
  }
}

function createLogger(sink = console) {
  const emit = (level, msg, meta) => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg: sanitizeText(String(msg || '')),
      ...(meta ? sanitizeMeta(meta) : {}),
    };
    const serialized = JSON.stringify(entry);
    if (level === 'error' && typeof sink.error === 'function') {
      sink.error(serialized);
    } else if (level === 'warn' && typeof sink.warn === 'function') {
      sink.warn(serialized);
    } else if (typeof sink.log === 'function') {
      sink.log(serialized);
    }
  };

  return {
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}

module.exports = {
  sanitizeText,
  sanitizeMeta,
  createLogger,
};
