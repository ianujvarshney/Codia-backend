'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../../db/pool');
const { getStorageLimitBytesForPlan } = require('../entitlements/feature-catalog');
const { getActiveOfferBonuses, redeemOfferForUser } = require('../entitlements/offer-bonus.service');
const { isValidUuid } = require('../billing/checkout-lock.service');

const MAX_SINGLE_ENTRY_BYTES = 256 * 1024;
const ALLOWED_PROVIDERS = new Set(['gemini', 'claude']);
const ALLOWED_MODES = new Set(['chat', 'screenshot_ocr', 'live_transcription', 'meeting_recap']);
const ALLOWED_FEATURES = new Set(['managed_chat', 'screenshot_ocr', 'live_transcription', 'meeting_recap']);

const SORT_COLUMN_MAP = Object.freeze({
  created_at: 'created_at',
  content_bytes: 'content_bytes',
  latency_ms: 'latency_ms',
  feature_key: 'feature_key',
  is_starred: 'is_starred',
});

class DashboardError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'DashboardError';
    this.code = code;
    this.status = status;
  }
}

function truncateUtf8ToBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;

  let truncated = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
  if (truncated.endsWith('\uFFFD')) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

function extractQuestionText({ prompt, messages, featureKey }) {
  if (typeof prompt === 'string' && prompt.trim()) {
    return prompt.trim();
  }
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role && msg.role !== 'user') continue;
      if (typeof msg.content === 'string' && msg.content.trim()) {
        return msg.content.trim();
      }
      if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter((part) => part && typeof part.text === 'string' && part.text.trim())
          .map((part) => part.text.trim());
        if (textParts.length > 0) return textParts.join('\n');
      }
    }
  }
  if (featureKey === 'screenshot_ocr') {
    return '[Screenshot OCR Request]';
  }
  return '[Codia AI Request]';
}

function normalizeSkill(rawSkill) {
  if (typeof rawSkill !== 'string') return null;
  const trimmed = rawSkill.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

function computeStorageSummary({
  plan = 'free',
  usedBytes = 0,
  bonusStorageBytes = 0,
  saveHistoryContent = true,
  activeOffers = [],
}) {
  const baseLimitBytes = getStorageLimitBytesForPlan(plan);
  const bonusBytes = Math.max(0, Math.trunc(Number(bonusStorageBytes) || 0));
  const effectiveLimitBytes = baseLimitBytes + bonusBytes;
  const safeUsedBytes = Math.max(0, Math.trunc(Number(usedBytes) || 0));
  const remainingBytes = Math.max(0, effectiveLimitBytes - safeUsedBytes);
  const percentUsed = effectiveLimitBytes > 0
    ? Math.min(100, Number(((safeUsedBytes / effectiveLimitBytes) * 100).toFixed(2)))
    : 100;

  return {
    saveHistoryContent: saveHistoryContent !== false,
    usedBytes: safeUsedBytes,
    baseLimitBytes,
    bonusBytes,
    effectiveLimitBytes,
    remainingBytes,
    percentUsed,
    isFull: safeUsedBytes >= effectiveLimitBytes,
    unlimited: false,
    activeOffers,
  };
}

function mapHistoryItemRow(row, { includeFullText = false } = {}) {
  const item = {
    requestId: row.request_id,
    sessionId: row.session_id || null,
    plan: row.plan_code,
    feature: row.feature_key,
    mode: row.mode,
    skill: row.skill || null,
    provider: row.provider,
    model: row.model,
    questionPreview: row.question_text.slice(0, 220),
    answerPreview: row.answer_text.slice(0, 260),
    contentBytes: Number(row.content_bytes || 0),
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    latencyMs: Number(row.latency_ms || 0),
    isStarred: Boolean(row.is_starred),
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  };
  if (includeFullText) {
    item.questionText = row.question_text;
    item.answerText = row.answer_text;
  }
  return item;
}

async function ensureHistoryPreferenceRow(db, userId) {
  await db.query(
    `INSERT INTO user_history_preferences (user_id, save_history_content, storage_used_bytes, updated_at)
     VALUES ($1, TRUE, 0, NOW())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

function parseBooleanFilter(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') return raw;
  const val = String(raw).trim().toLowerCase();
  if (val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  throw new DashboardError('INVALID_FILTER', `${fieldName} must be true or false.`, 400);
}

function parseTimestampFilter(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = Date.parse(String(raw).trim());
  if (!Number.isFinite(ms)) {
    throw new DashboardError('INVALID_FILTER', `${fieldName} must be a valid ISO timestamp.`, 400);
  }
  return new Date(ms).toISOString();
}

function parseListFilters(query = {}) {
  const q = typeof query.q === 'string' && query.q.trim() ? query.q.trim().slice(0, 160) : null;

  let features = null;
  if (typeof query.feature === 'string' && query.feature.trim()) {
    features = query.feature
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const f of features) {
      if (!ALLOWED_FEATURES.has(f)) {
        throw new DashboardError('INVALID_FILTER', `Unsupported feature filter: ${f}`, 400);
      }
    }
  }

  let modes = null;
  if (typeof query.mode === 'string' && query.mode.trim()) {
    modes = query.mode
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const m of modes) {
      if (!ALLOWED_MODES.has(m)) {
        throw new DashboardError('INVALID_FILTER', `Unsupported mode filter: ${m}`, 400);
      }
    }
  }

  let provider = null;
  if (typeof query.provider === 'string' && query.provider.trim()) {
    provider = query.provider.trim().toLowerCase();
    if (!ALLOWED_PROVIDERS.has(provider)) {
      throw new DashboardError('INVALID_FILTER', `Unsupported provider filter: ${provider}`, 400);
    }
  }

  const skill = normalizeSkill(query.skill);
  const starred = parseBooleanFilter(query.starred, 'starred');
  let sessionId = null;
  if (typeof query.sessionId === 'string' && query.sessionId.trim()) {
    if (!isValidUuid(query.sessionId.trim())) {
      throw new DashboardError('INVALID_FILTER', 'sessionId must be a valid UUID.', 400);
    }
    sessionId = query.sessionId.trim();
  }
  const from = parseTimestampFilter(query.from, 'from');
  const to = parseTimestampFilter(query.to, 'to');
  if (from && to && Date.parse(from) > Date.parse(to)) {
    throw new DashboardError('INVALID_FILTER', '"from" timestamp cannot be later than "to".', 400);
  }

  const rawSortBy = typeof query.sortBy === 'string' && query.sortBy.trim()
    ? query.sortBy.trim()
    : 'created_at';
  const sortColumn = SORT_COLUMN_MAP[rawSortBy];
  if (!sortColumn) {
    throw new DashboardError('INVALID_SORT', `Unsupported sortBy column: ${rawSortBy}`, 400);
  }

  const rawSortOrder = typeof query.sortOrder === 'string' && query.sortOrder.trim()
    ? query.sortOrder.trim().toLowerCase()
    : 'desc';
  if (rawSortOrder !== 'asc' && rawSortOrder !== 'desc') {
    throw new DashboardError('INVALID_SORT', 'sortOrder must be asc or desc.', 400);
  }

  const parsedLimit = query.limit === undefined ? 20 : Number.parseInt(String(query.limit), 10);
  if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new DashboardError('INVALID_PAGINATION', 'limit must be between 1 and 100.', 400);
  }

  const parsedOffset = query.offset === undefined ? 0 : Number.parseInt(String(query.offset), 10);
  if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
    throw new DashboardError('INVALID_PAGINATION', 'offset must be a non-negative integer.', 400);
  }

  return {
    q,
    features,
    modes,
    provider,
    skill,
    starred,
    sessionId,
    from,
    to,
    sortBy: rawSortBy,
    sortColumn,
    sortOrder: rawSortOrder.toUpperCase(),
    limit: parsedLimit,
    offset: parsedOffset,
  };
}

async function ensureSessionInTx(client, { userId, sessionId, title, skill }) {
  const cleanTitle = typeof title === 'string' && title.trim()
    ? title.trim().slice(0, 140)
    : 'Codia Copilot Session';
  const cleanSkill = typeof skill === 'string' && skill.trim()
    ? skill.trim().toLowerCase().slice(0, 64)
    : null;

  await client.query(
    `INSERT INTO ai_sessions (
       id, user_id, title, skill, question_count, is_shared, started_at, last_activity_at, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, 1, FALSE, NOW(), NOW(), NOW(), NOW())
     ON CONFLICT (id) DO UPDATE
       SET question_count = ai_sessions.question_count + 1,
           skill = COALESCE(ai_sessions.skill, EXCLUDED.skill),
           last_activity_at = NOW(),
           updated_at = NOW()
       WHERE ai_sessions.user_id = $2`,
    [sessionId, userId, cleanTitle, cleanSkill]
  );
}

function createHistoryService({ pool, quotaService }) {
  async function getStorageAndPreferenceState(userId, { planCode = null, nowMs = Date.now() } = {}) {
    await ensureHistoryPreferenceRow(pool, userId);

    const quota = planCode ? { plan: planCode } : await quotaService.getQuotaSummary(userId, { nowMs });
    const prefRes = await pool.query(
      `SELECT user_id, save_history_content, storage_used_bytes, updated_at
       FROM user_history_preferences
       WHERE user_id = $1`,
      [userId]
    );
    const pref = prefRes.rows[0] || { save_history_content: true, storage_used_bytes: 0 };
    const offerBonuses = await getActiveOfferBonuses(pool, userId, nowMs);

    return computeStorageSummary({
      plan: quota.plan,
      usedBytes: pref.storage_used_bytes,
      bonusStorageBytes: offerBonuses.bonusStorageBytes,
      saveHistoryContent: pref.save_history_content,
      activeOffers: offerBonuses.activeOffers,
    });
  }

  async function saveInteractionIfEnabled({
    userId,
    requestId = crypto.randomUUID(),
    sessionId = null,
    sessionTitle = null,
    planCode = 'free',
    featureKey = 'managed_chat',
    mode = 'chat',
    skill = null,
    provider = 'gemini',
    model = 'gemini-2.5-flash',
    questionText = '',
    answerText = '',
    inputTokens = 0,
    outputTokens = 0,
    latencyMs = 0,
    nowMs = Date.now(),
  }) {
    const cleanQuestion = truncateUtf8ToBytes(questionText || '[Codia AI Request]', MAX_SINGLE_ENTRY_BYTES);
    const cleanAnswer = truncateUtf8ToBytes(answerText || '', MAX_SINGLE_ENTRY_BYTES);
    const entryBytes = Buffer.byteLength(cleanQuestion, 'utf8') + Buffer.byteLength(cleanAnswer, 'utf8');
    const cleanMode = ALLOWED_MODES.has(mode) ? mode : 'chat';
    const cleanSkill = normalizeSkill(skill);
    const validSessionId = isValidUuid(sessionId) ? sessionId.trim() : null;

    return withTransaction(pool, async (client) => {
      await ensureHistoryPreferenceRow(client, userId);

      const prefRes = await client.query(
        `SELECT user_id, save_history_content, storage_used_bytes
         FROM user_history_preferences
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );
      const pref = prefRes.rows[0] || { save_history_content: true, storage_used_bytes: 0 };
      const offerBonuses = await getActiveOfferBonuses(client, userId, nowMs);

      const currentSummary = computeStorageSummary({
        plan: planCode,
        usedBytes: pref.storage_used_bytes,
        bonusStorageBytes: offerBonuses.bonusStorageBytes,
        saveHistoryContent: pref.save_history_content,
        activeOffers: offerBonuses.activeOffers,
      });

      if (!pref.save_history_content) {
        return {
          saved: false,
          reason: 'paused_by_user',
          entryBytes,
          storage: currentSummary,
        };
      }

      if (currentSummary.usedBytes + entryBytes > currentSummary.effectiveLimitBytes) {
        return {
          saved: false,
          reason: 'storage_limit_reached',
          entryBytes,
          storage: currentSummary,
        };
      }

      if (validSessionId) {
        await ensureSessionInTx(client, {
          userId,
          sessionId: validSessionId,
          title: sessionTitle || cleanQuestion.slice(0, 80),
          skill: cleanSkill,
        });
      }

      const insertRes = await client.query(
        `INSERT INTO ai_history_items (
           request_id, user_id, session_id, plan_code, feature_key, mode, skill, provider, model,
           question_text, answer_text, content_bytes, input_tokens, output_tokens, latency_ms,
           is_starred, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE, NOW(), NOW())
         ON CONFLICT (request_id) DO NOTHING
         RETURNING id, request_id, session_id, content_bytes, created_at`,
        [
          requestId,
          userId,
          validSessionId,
          planCode,
          featureKey,
          cleanMode,
          cleanSkill,
          provider,
          model,
          cleanQuestion,
          cleanAnswer,
          entryBytes,
          Math.max(0, Math.trunc(Number(inputTokens) || 0)),
          Math.max(0, Math.trunc(Number(outputTokens) || 0)),
          Math.max(0, Math.trunc(Number(latencyMs) || 0)),
        ]
      );

      if (insertRes.rowCount === 0) {
        return {
          saved: true,
          reason: 'already_recorded',
          entryBytes,
          storage: currentSummary,
        };
      }

      const nextUsedBytes = currentSummary.usedBytes + entryBytes;
      await client.query(
        `UPDATE user_history_preferences
         SET storage_used_bytes = $2,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, nextUsedBytes]
      );

      const updatedSummary = computeStorageSummary({
        plan: planCode,
        usedBytes: nextUsedBytes,
        bonusStorageBytes: offerBonuses.bonusStorageBytes,
        saveHistoryContent: pref.save_history_content,
        activeOffers: offerBonuses.activeOffers,
      });

      return {
        saved: true,
        reason: null,
        entryBytes,
        storage: updatedSummary,
      };
    });
  }

  async function getDashboardOverview(userId, { user = null, nowMs = Date.now() } = {}) {
    const quota = await quotaService.getQuotaSummary(userId, { nowMs });
    const storage = await getStorageAndPreferenceState(userId, { planCode: quota.plan, nowMs });

    const statsRes = await pool.query(
      `SELECT
         COUNT(*)::int AS total_saved,
         COUNT(*) FILTER (WHERE is_starred = TRUE)::int AS starred_count,
         MAX(created_at) AS last_activity_at
       FROM ai_history_items
       WHERE user_id = $1`,
      [userId]
    );
    const byFeatureRes = await pool.query(
      `SELECT feature_key, COUNT(*)::int AS item_count
       FROM ai_history_items
       WHERE user_id = $1
       GROUP BY feature_key`,
      [userId]
    );
    const recentRes = await pool.query(
      `SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model,
              question_text, answer_text, content_bytes, input_tokens, output_tokens,
              latency_ms, is_starred, created_at, updated_at
       FROM ai_history_items
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 5`,
      [userId]
    );

    const byFeature = {};
    for (const row of byFeatureRes.rows || []) {
      byFeature[row.feature_key] = Number(row.item_count || 0);
    }
    const statsRow = statsRes.rows[0] || { total_saved: 0, starred_count: 0, last_activity_at: null };

    return {
      user: user ? {
        id: user.id,
        email: user.email || null,
        createdAt: user.created_at || null,
      } : { id: userId, email: null, createdAt: null },
      quota,
      storage,
      stats: {
        totalSavedQuestions: Number(statsRow.total_saved || 0),
        starredCount: Number(statsRow.starred_count || 0),
        lastActivityAt: statsRow.last_activity_at || null,
        byFeature,
      },
      recentItems: (recentRes.rows || []).map((row) => mapHistoryItemRow(row)),
    };
  }

  async function listHistory(userId, rawQuery = {}) {
    const filters = parseListFilters(rawQuery);
    const conditions = ['user_id = $1'];
    const params = [userId];

    if (filters.q) {
      params.push(`%${filters.q}%`);
      const idx = params.length;
      conditions.push(`(question_text ILIKE $${idx} OR answer_text ILIKE $${idx} OR COALESCE(skill, '') ILIKE $${idx})`);
    }
    if (filters.features && filters.features.length > 0) {
      params.push(filters.features);
      conditions.push(`feature_key = ANY($${params.length})`);
    }
    if (filters.modes && filters.modes.length > 0) {
      params.push(filters.modes);
      conditions.push(`mode = ANY($${params.length})`);
    }
    if (filters.provider) {
      params.push(filters.provider);
      conditions.push(`provider = $${params.length}`);
    }
    if (filters.skill) {
      params.push(filters.skill);
      conditions.push(`skill = $${params.length}`);
    }
    if (filters.starred !== null) {
      params.push(filters.starred);
      conditions.push(`is_starred = $${params.length}`);
    }
    if (filters.sessionId) {
      params.push(filters.sessionId);
      conditions.push(`session_id = $${params.length}`);
    }
    if (filters.from) {
      params.push(filters.from);
      conditions.push(`created_at >= $${params.length}`);
    }
    if (filters.to) {
      params.push(filters.to);
      conditions.push(`created_at <= $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count
       FROM ai_history_items
       WHERE ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total_count || 0);

    const listParams = [...params, filters.limit, filters.offset];
    const listRes = await pool.query(
      `SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model,
              question_text, answer_text, content_bytes, input_tokens, output_tokens,
              latency_ms, is_starred, created_at, updated_at
       FROM ai_history_items
       WHERE ${whereClause}
       ORDER BY ${filters.sortColumn} ${filters.sortOrder}, id ${filters.sortOrder}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    return {
      items: (listRes.rows || []).map((row) => mapHistoryItemRow(row)),
      total,
      limit: filters.limit,
      offset: filters.offset,
      sort: {
        sortBy: filters.sortBy,
        sortOrder: filters.sortOrder.toLowerCase(),
      },
      appliedFilters: {
        q: filters.q,
        feature: filters.features,
        mode: filters.modes,
        provider: filters.provider,
        skill: filters.skill,
        starred: filters.starred,
        sessionId: filters.sessionId,
        from: filters.from,
        to: filters.to,
      },
    };
  }

  async function getHistoryItem(userId, requestId) {
    const res = await pool.query(
      `SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model,
              question_text, answer_text, content_bytes, input_tokens, output_tokens,
              latency_ms, is_starred, created_at, updated_at
       FROM ai_history_items
       WHERE user_id = $1 AND request_id = $2`,
      [userId, requestId]
    );
    if (res.rowCount === 0) {
      throw new DashboardError('HISTORY_ITEM_NOT_FOUND', 'History item not found.', 404);
    }
    return mapHistoryItemRow(res.rows[0], { includeFullText: true });
  }

  async function updateHistoryItem(userId, requestId, { isStarred }) {
    if (typeof isStarred !== 'boolean') {
      throw new DashboardError('INVALID_PAYLOAD', 'isStarred must be a boolean.', 400);
    }
    const res = await pool.query(
      `UPDATE ai_history_items
       SET is_starred = $3,
           updated_at = NOW()
       WHERE user_id = $1 AND request_id = $2
       RETURNING request_id, session_id, plan_code, feature_key, mode, skill, provider, model,
                 question_text, answer_text, content_bytes, input_tokens, output_tokens,
                 latency_ms, is_starred, created_at, updated_at`,
      [userId, requestId, isStarred]
    );
    if (res.rowCount === 0) {
      throw new DashboardError('HISTORY_ITEM_NOT_FOUND', 'History item not found.', 404);
    }
    return mapHistoryItemRow(res.rows[0], { includeFullText: true });
  }

  async function deleteHistoryItem(userId, requestId, { nowMs = Date.now() } = {}) {
    return withTransaction(pool, async (client) => {
      await ensureHistoryPreferenceRow(client, userId);

      const delRes = await client.query(
        `DELETE FROM ai_history_items
         WHERE user_id = $1 AND request_id = $2
         RETURNING request_id, session_id, content_bytes`,
        [userId, requestId]
      );
      if (delRes.rowCount === 0) {
        throw new DashboardError('HISTORY_ITEM_NOT_FOUND', 'History item not found.', 404);
      }

      const deletedRow = delRes.rows[0];
      if (deletedRow?.session_id) {
        await client.query(
          `UPDATE ai_sessions
           SET question_count = GREATEST(0, question_count - 1),
               updated_at = NOW()
           WHERE user_id = $1 AND id = $2`,
          [userId, deletedRow.session_id]
        );
      }

      const reclaimedBytes = Math.max(0, Math.trunc(Number(deletedRow?.content_bytes) || 0));
      await client.query(
        `UPDATE user_history_preferences
         SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2),
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, reclaimedBytes]
      );

      const storage = await getStorageAndPreferenceState(userId, { nowMs });
      return {
        deleted: true,
        requestId,
        reclaimedBytes,
        storage,
      };
    });
  }

  async function clearAllHistory(userId, { nowMs = Date.now() } = {}) {
    return withTransaction(pool, async (client) => {
      await ensureHistoryPreferenceRow(client, userId);

      const delRes = await client.query(
        `DELETE FROM ai_history_items
         WHERE user_id = $1
         RETURNING content_bytes`,
        [userId]
      );

      const deletedCount = delRes.rowCount || 0;
      await client.query(
        `UPDATE user_history_preferences
         SET storage_used_bytes = 0,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId]
      );

      const storage = await getStorageAndPreferenceState(userId, { nowMs });
      return {
        cleared: true,
        deletedCount,
        storage,
      };
    });
  }

  async function updatePreferences(userId, { saveHistoryContent }, { nowMs = Date.now() } = {}) {
    if (typeof saveHistoryContent !== 'boolean') {
      throw new DashboardError('INVALID_PAYLOAD', 'saveHistoryContent must be a boolean.', 400);
    }

    await ensureHistoryPreferenceRow(pool, userId);
    await pool.query(
      `UPDATE user_history_preferences
       SET save_history_content = $2,
           updated_at = NOW()
       WHERE user_id = $1`,
      [userId, saveHistoryContent]
    );

    const storage = await getStorageAndPreferenceState(userId, { nowMs });
    return { storage };
  }

  async function redeemOffer(userId, { code, nowMs = Date.now() }) {
    const offer = await redeemOfferForUser(pool, { userId, code, nowMs });
    const quota = await quotaService.getQuotaSummary(userId, { nowMs });
    const storage = await getStorageAndPreferenceState(userId, { planCode: quota.plan, nowMs });
    return {
      offer,
      storage,
      quota,
    };
  }

  async function getDashboardAnalytics(userId, rawQuery = {}, { nowMs = Date.now() } = {}) {
    const allowedDays = new Set([7, 30, 90]);
    const parsedDays = rawQuery.days === undefined || rawQuery.days === ''
      ? 30
      : Number.parseInt(String(rawQuery.days), 10);
    if (!allowedDays.has(parsedDays)) {
      throw new DashboardError('INVALID_FILTER', 'days must be 7, 30, or 90.', 400);
    }

    const sinceMs = nowMs - (parsedDays - 1) * 86_400_000;
    const sinceStart = new Date(sinceMs);
    sinceStart.setUTCHours(0, 0, 0, 0);
    const sinceIso = sinceStart.toISOString();

    const rowsRes = await pool.query(
      `SELECT feature_key, skill, provider, content_bytes, latency_ms, is_starred, created_at
       FROM ai_history_items
       WHERE user_id = $1 AND created_at >= $2
       ORDER BY created_at ASC`,
      [userId, sinceIso]
    );
    const sessRes = await pool.query(
      `SELECT COUNT(*)::int AS total_sessions
       FROM ai_sessions
       WHERE user_id = $1 AND last_activity_at >= $2`,
      [userId, sinceIso]
    );

    const rows = rowsRes.rows || [];
    const totalQuestions = rows.length;
    let starredCount = 0;
    let totalLatency = 0;
    let totalContentBytes = 0;

    const skillCounts = new Map();
    const featureCounts = new Map();
    const providerCounts = new Map();
    const dayCounts = new Map();

    for (let i = 0; i < parsedDays; i += 1) {
      const dayDate = new Date(sinceStart.getTime() + i * 86_400_000).toISOString().slice(0, 10);
      dayCounts.set(dayDate, 0);
    }

    for (const row of rows) {
      if (row.is_starred) starredCount += 1;
      totalLatency += Math.max(0, Number(row.latency_ms || 0));
      totalContentBytes += Math.max(0, Number(row.content_bytes || 0));

      const skillKey = typeof row.skill === 'string' && row.skill.trim() ? row.skill.trim() : 'general';
      skillCounts.set(skillKey, (skillCounts.get(skillKey) || 0) + 1);

      const featKey = row.feature_key || 'managed_chat';
      featureCounts.set(featKey, (featureCounts.get(featKey) || 0) + 1);

      const provKey = row.provider || 'gemini';
      providerCounts.set(provKey, (providerCounts.get(provKey) || 0) + 1);

      const dayKey = new Date(row.created_at).toISOString().slice(0, 10);
      if (dayCounts.has(dayKey)) {
        dayCounts.set(dayKey, dayCounts.get(dayKey) + 1);
      }
    }

    const toBreakdownList = (map, labelField, limitCount = 8) => Array.from(map.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limitCount)
      .map(([key, count]) => ({
        [labelField]: key,
        count,
        percentage: totalQuestions > 0 ? Number(((count / totalQuestions) * 100).toFixed(1)) : 0,
      }));

    return {
      windowDays: parsedDays,
      totals: {
        totalQuestions,
        starredCount,
        avgLatencyMs: totalQuestions > 0 ? Math.round(totalLatency / totalQuestions) : 0,
        totalContentBytes,
        totalSessions: Number(sessRes.rows[0]?.total_sessions || 0),
      },
      bySkill: toBreakdownList(skillCounts, 'skill', 8),
      byFeature: toBreakdownList(featureCounts, 'feature', 6),
      byProvider: toBreakdownList(providerCounts, 'provider', 4),
      dailyActivity: Array.from(dayCounts.entries()).map(([date, count]) => ({ date, count })),
    };
  }

  return {
    getStorageAndPreferenceState,
    saveInteractionIfEnabled,
    getDashboardOverview,
    getDashboardAnalytics,
    listHistory,
    getHistoryItem,
    updateHistoryItem,
    deleteHistoryItem,
    clearAllHistory,
    updatePreferences,
    redeemOffer,
  };
}

module.exports = {
  DashboardError,
  MAX_SINGLE_ENTRY_BYTES,
  SORT_COLUMN_MAP,
  ensureHistoryPreferenceRow,
  mapHistoryItemRow,
  extractQuestionText,
  computeStorageSummary,
  parseListFilters,
  createHistoryService,
};
