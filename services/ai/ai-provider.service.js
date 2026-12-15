'use strict';

const { sanitizeText } = require('../logger.service');

class AiProviderError extends Error {
  constructor(code, message, status = 502) {
    super(sanitizeText(message || 'AI service error.'));
    this.name = 'AiProviderError';
    this.code = code;
    this.status = status;
  }
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

async function fetchJsonWithAbort(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('AI request timed out')), timeoutMs);
  if (typeof timer.unref === 'function' && timeoutMs >= 1000) timer.unref();

  try {
    const response = await fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await new Promise((resolve, reject) => {
      if (controller.signal.aborted) {
        const err = new Error('AI request timed out');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const onAbort = () => {
        const err = new Error('AI request timed out');
        err.name = 'AbortError';
        reject(err);
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(response.text()).then(
        (val) => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          controller.signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
    let json = null;
    if (text && text.trim().length > 0) {
      try {
        json = JSON.parse(text);
      } catch (_) {
        json = null;
      }
    }
    return { response, json };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new AiProviderError('AI_TIMEOUT', 'AI service request timed out.', 504);
    }
    throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', 'Unable to reach AI provider.', 502);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeMessages(messages, fallbackPrompt) {
  const out = [];
  if (Array.isArray(messages)) {
    for (const msg of messages.slice(-24)) {
      if (!msg || typeof msg !== 'object') continue;
      const role = msg.role === 'assistant' || msg.role === 'model' ? 'assistant' : 'user';
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (content) {
        out.push({ role, content });
      }
    }
  }
  const trimmedPrompt = typeof fallbackPrompt === 'string' ? fallbackPrompt.trim() : '';
  if (trimmedPrompt) {
    const last = out[out.length - 1];
    if (!last || last.role !== 'user' || last.content !== trimmedPrompt) {
      out.push({ role: 'user', content: trimmedPrompt });
    }
  }
  return out;
}

function createManagedAiProviderService(config, options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is required for Managed AI provider service');
  }

  const timeoutMs = config.ai?.requestTimeoutMs || 45000;

  function resolveProviderAndModel(requestedProvider) {
    const clean = typeof requestedProvider === 'string' ? requestedProvider.trim().toLowerCase() : 'gemini';
    const preferred = clean === 'claude' ? 'claude' : 'gemini';
    const hasGemini = Boolean(config.ai?.geminiApiKey);
    const hasClaude = Boolean(config.ai?.anthropicApiKey);

    if (!hasGemini && !hasClaude) {
      throw new AiProviderError('AI_PROVIDER_NOT_CONFIGURED', 'Managed AI providers are not configured on the server.', 503);
    }

    const provider = preferred === 'claude'
      ? (hasClaude ? 'claude' : 'gemini')
      : (hasGemini ? 'gemini' : 'claude');

    if (provider === 'claude') {
      return { provider: 'claude', model: config.ai.claudeModel || 'claude-haiku-5-5' };
    }

    return { provider: 'gemini', model: config.ai.geminiModel || 'gemini-2.5-flash' };
  }

  async function callGemini({ model, prompt, systemPrompt, messages, image, maxTokens }) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const normalizedMsgs = normalizeMessages(messages, prompt);
    const contents = normalizedMsgs.map((m, idx) => {
      const isLastUser = idx === normalizedMsgs.length - 1 && m.role === 'user';
      const parts = [{ text: m.content }];
      if (isLastUser && image) {
        parts.push({
          inlineData: {
            mimeType: image.mimeType,
            data: image.data,
          },
        });
      }
      return {
        role: m.role === 'assistant' ? 'model' : 'user',
        parts,
      };
    });

    if (contents.length === 0 && image) {
      contents.push({
        role: 'user',
        parts: [
          { text: 'Analyze this screenshot and provide a clear solution.' },
          { inlineData: { mimeType: image.mimeType, data: image.data } },
        ],
      });
    }

    const body = {
      contents,
      generationConfig: {
        maxOutputTokens: maxTokens,
        temperature: 0.7,
        ...(/^gemini-2\.5/i.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    };
    if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
      body.systemInstruction = {
        parts: [{ text: systemPrompt.trim() }],
      };
    }

    const { response, json } = await fetchJsonWithAbort(
      fetchImpl,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.ai.geminiApiKey,
        },
        body: JSON.stringify(body),
      },
      timeoutMs
    );

    if (!response.ok) {
      const status = response.status === 429 ? 429 : (response.status >= 500 ? 502 : 400);
      throw new AiProviderError(
        response.status === 429 ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR',
        sanitizeText(json?.error?.message || `Gemini request failed (${response.status}).`),
        status
      );
    }

    const candidate = json?.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const answer = parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    if (!answer) {
      throw new AiProviderError('AI_EMPTY_RESPONSE', 'AI returned an empty response.', 502);
    }

    return {
      provider: 'gemini',
      model,
      answer,
      usage: {
        inputTokens: Number(json?.usageMetadata?.promptTokenCount || 0),
        outputTokens: Number(json?.usageMetadata?.candidatesTokenCount || 0),
      },
    };
  }

  async function callClaude({ model, prompt, systemPrompt, messages, image, maxTokens }) {
    const endpoint = 'https://api.anthropic.com/v1/messages';
    const normalizedMsgs = normalizeMessages(messages, prompt);
    const formattedMsgs = normalizedMsgs.map((m, idx) => {
      const isLastUser = idx === normalizedMsgs.length - 1 && m.role === 'user';
      if (isLastUser && image) {
        return {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: image.mimeType,
                data: image.data,
              },
            },
            {
              type: 'text',
              text: m.content,
            },
          ],
        };
      }
      return { role: m.role, content: m.content };
    });

    if (formattedMsgs.length === 0 && image) {
      formattedMsgs.push({
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: image.mimeType,
              data: image.data,
            },
          },
          { type: 'text', text: 'Analyze this screenshot and provide a clear solution.' },
        ],
      });
    }

    const body = {
      model,
      max_tokens: maxTokens,
      messages: formattedMsgs,
    };
    if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
      body.system = systemPrompt.trim();
    }

    const { response, json } = await fetchJsonWithAbort(
      fetchImpl,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.ai.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      timeoutMs
    );

    if (!response.ok) {
      const status = response.status === 429 ? 429 : (response.status >= 500 ? 502 : 400);
      throw new AiProviderError(
        response.status === 429 ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR',
        sanitizeText(json?.error?.message || `Claude request failed (${response.status}).`),
        status
      );
    }

    const blocks = Array.isArray(json?.content) ? json.content : [];
    const answer = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('')
      .trim();

    if (!answer) {
      throw new AiProviderError('AI_EMPTY_RESPONSE', 'AI returned an empty response.', 502);
    }

    return {
      provider: 'claude',
      model,
      answer,
      usage: {
        inputTokens: Number(json?.usage?.input_tokens || 0),
        outputTokens: Number(json?.usage?.output_tokens || 0),
      },
    };
  }

  async function generateAnswer({
    provider = 'gemini',
    prompt = '',
    systemPrompt = '',
    messages = [],
    image = null,
    maxTokens = 2048,
  }) {
    const resolved = resolveProviderAndModel(provider);
    let normalizedImage = null;
    if (image) {
      let mime = typeof image.mimeType === 'string' ? image.mimeType.trim().toLowerCase() : '';
      if (mime === 'image/jpg') mime = 'image/jpeg';
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mime) || typeof image.data !== 'string' || !image.data.trim()) {
        throw new AiProviderError('INVALID_AI_PAYLOAD', 'Invalid screenshot image payload.', 400);
      }
      normalizedImage = { mimeType: mime, data: image.data.trim() };
    }

    const boundedMaxTokens = Math.max(128, Math.min(4096, Math.trunc(Number(maxTokens) || 2048)));
    const invokeProvider = async (targetProvider, model) => {
      if (targetProvider === 'claude') {
        return callClaude({
          model,
          prompt,
          systemPrompt,
          messages,
          image: normalizedImage,
          maxTokens: boundedMaxTokens,
        });
      }
      return callGemini({
        model,
        prompt,
        systemPrompt,
        messages,
        image: normalizedImage,
        maxTokens: boundedMaxTokens,
      });
    };

    try {
      return await invokeProvider(resolved.provider, resolved.model);
    } catch (primaryErr) {
      const fallbackProvider = resolved.provider === 'gemini' ? 'claude' : 'gemini';
      const hasFallbackKey = fallbackProvider === 'claude'
        ? Boolean(config.ai?.anthropicApiKey)
        : Boolean(config.ai?.geminiApiKey);
      const canFallback = hasFallbackKey && primaryErr?.code !== 'INVALID_AI_PAYLOAD';
      if (!canFallback) {
        throw primaryErr;
      }
      const fallbackModel = fallbackProvider === 'claude'
        ? (config.ai.claudeModel || 'claude-haiku-5-5')
        : (config.ai.geminiModel || 'gemini-2.5-flash');
      return invokeProvider(fallbackProvider, fallbackModel);
    }
  }

  return {
    resolveProviderAndModel,
    generateAnswer,
  };
}

module.exports = {
  AiProviderError,
  ALLOWED_IMAGE_MIME_TYPES,
  createManagedAiProviderService,
};
