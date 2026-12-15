'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../../db/pool');
const { DashboardError, mapHistoryItemRow, ensureHistoryPreferenceRow } = require('./history.service');

const MAX_RECAP_CONTEXT_CHARS = 24_000;

function mapSessionRow(row) {
  return {
    id: row.id,
    title: row.title,
    skill: row.skill || null,
    questionCount: Math.max(0, Number(row.question_count || 0)),
    hasSummary: Boolean(row.summary_markdown),
    summaryMarkdown: row.summary_markdown || null,
    followUpEmail: row.follow_up_email || null,
    shareToken: row.is_shared ? row.share_token : null,
    isShared: Boolean(row.is_shared),
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseRecapModelOutput(rawAnswer) {
  const text = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
  if (!text) {
    return { summaryMarkdown: '', followUpEmail: '' };
  }

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate);
      const summaryMarkdown = typeof parsed.summaryMarkdown === 'string' ? parsed.summaryMarkdown.trim() : '';
      const followUpEmail = typeof parsed.followUpEmail === 'string' ? parsed.followUpEmail.trim() : '';
      if (summaryMarkdown || followUpEmail) {
        return {
          summaryMarkdown: summaryMarkdown || text,
          followUpEmail,
        };
      }
    } catch (_) {}
  }

  return {
    summaryMarkdown: text,
    followUpEmail: '',
  };
}

function createSessionService({ pool, quotaService, aiProviderService }) {
  async function listSessions(userId, rawQuery = {}) {
    const q = typeof rawQuery.q === 'string' && rawQuery.q.trim() ? rawQuery.q.trim().slice(0, 160) : null;
    const limit = rawQuery.limit === undefined ? 20 : Number.parseInt(String(rawQuery.limit), 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
      throw new DashboardError('INVALID_PAGINATION', 'limit must be between 1 and 100.', 400);
    }
    const offset = rawQuery.offset === undefined ? 0 : Number.parseInt(String(rawQuery.offset), 10);
    if (!Number.isFinite(offset) || offset < 0) {
      throw new DashboardError('INVALID_PAGINATION', 'offset must be a non-negative integer.', 400);
    }

    const conditions = ['user_id = $1'];
    const params = [userId];
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(`(title ILIKE $${idx} OR COALESCE(skill, '') ILIKE $${idx})`);
    }
    const whereClause = conditions.join(' AND ');

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count
       FROM ai_sessions
       WHERE ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total_count || 0);

    const listParams = [...params, limit, offset];
    const res = await pool.query(
      `SELECT id, user_id, title, skill, question_count, summary_markdown, follow_up_email,
              share_token, is_shared, started_at, last_activity_at, created_at, updated_at
       FROM ai_sessions
       WHERE ${whereClause}
       ORDER BY last_activity_at DESC, created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    return {
      sessions: (res.rows || []).map(mapSessionRow),
      total,
      limit,
      offset,
    };
  }

  async function getSessionDetail(userId, sessionId) {
    const sessionRes = await pool.query(
      `SELECT id, user_id, title, skill, question_count, summary_markdown, follow_up_email,
              share_token, is_shared, started_at, last_activity_at, created_at, updated_at
       FROM ai_sessions
       WHERE user_id = $1 AND id = $2`,
      [userId, sessionId]
    );
    if (sessionRes.rowCount === 0) {
      throw new DashboardError('SESSION_NOT_FOUND', 'Session not found.', 404);
    }

    const itemsRes = await pool.query(
      `SELECT request_id, session_id, plan_code, feature_key, mode, skill, provider, model,
              question_text, answer_text, content_bytes, input_tokens, output_tokens,
              latency_ms, is_starred, created_at, updated_at
       FROM ai_history_items
       WHERE user_id = $1 AND session_id = $2
       ORDER BY created_at ASC, id ASC`,
      [userId, sessionId]
    );

    return {
      session: mapSessionRow(sessionRes.rows[0]),
      items: (itemsRes.rows || []).map((row) => mapHistoryItemRow(row, { includeFullText: true })),
    };
  }

  async function updateSession(userId, sessionId, { title, isShared }) {
    const existingRes = await pool.query(
      `SELECT id, user_id, title, share_token, is_shared
       FROM ai_sessions
       WHERE user_id = $1 AND id = $2`,
      [userId, sessionId]
    );
    if (existingRes.rowCount === 0) {
      throw new DashboardError('SESSION_NOT_FOUND', 'Session not found.', 404);
    }
    const existing = existingRes.rows[0];

    let nextTitle = existing.title;
    if (title !== undefined) {
      if (typeof title !== 'string' || title.trim().length === 0) {
        throw new DashboardError('INVALID_PAYLOAD', 'title must be a non-empty string.', 400);
      }
      nextTitle = title.trim().slice(0, 140);
    }

    let nextIsShared = Boolean(existing.is_shared);
    let nextShareToken = existing.share_token || null;
    if (isShared !== undefined) {
      if (typeof isShared !== 'boolean') {
        throw new DashboardError('INVALID_PAYLOAD', 'isShared must be a boolean.', 400);
      }
      nextIsShared = isShared;
      if (nextIsShared && !nextShareToken) {
        nextShareToken = crypto.randomBytes(18).toString('base64url');
      }
    }

    const updatedRes = await pool.query(
      `UPDATE ai_sessions
       SET title = $3,
           is_shared = $4,
           share_token = $5,
           updated_at = NOW()
       WHERE user_id = $1 AND id = $2
       RETURNING id, user_id, title, skill, question_count, summary_markdown, follow_up_email,
                 share_token, is_shared, started_at, last_activity_at, created_at, updated_at`,
      [userId, sessionId, nextTitle, nextIsShared, nextShareToken]
    );

    return {
      session: mapSessionRow(updatedRes.rows[0]),
    };
  }

  async function generateSessionRecap(userId, sessionId, { provider = 'gemini' } = {}) {
    if (!aiProviderService) {
      throw new DashboardError('AI_PROVIDER_NOT_CONFIGURED', 'AI provider is unavailable.', 503);
    }

    const detail = await getSessionDetail(userId, sessionId);
    if (!detail.items || detail.items.length === 0) {
      throw new DashboardError('SESSION_EMPTY', 'This session has no saved questions to summarize yet.', 400);
    }

    const rawProvider = provider === 'claude' ? 'claude' : 'gemini';
    const resolvedProvider = aiProviderService.resolveProviderAndModel(rawProvider);
    const requestId = crypto.randomUUID();
    const reservation = await quotaService.reserveQuestionCredit({
      userId,
      requestId,
      featureKey: 'meeting_recap',
      includeResumeContext: false,
      provider: resolvedProvider.provider,
      model: resolvedProvider.model,
    });

    if (!reservation.allowed) {
      throw new DashboardError(
        reservation.code || 'ENTITLEMENT_REQUIRED',
        reservation.message || 'An active Codia Pro or Team subscription is required.',
        reservation.status || 403
      );
    }

    try {
      const transcriptBlocks = detail.items.map((item, idx) => (
        `[${idx + 1}] (${item.feature}) Q: ${item.questionText}\nA: ${item.answerText}`
      ));
      const joinedContext = transcriptBlocks.join('\n\n').slice(0, MAX_RECAP_CONTEXT_CHARS);

      const aiResult = await aiProviderService.generateAnswer({
        provider: resolvedProvider.provider,
        systemPrompt: [
          'You summarize technical interviews and meetings into concise, factual notes.',
          'Respond strictly as JSON with keys "summaryMarkdown" and "followUpEmail".',
          'summaryMarkdown should use clean Markdown headings (Key Topics, Highlights, Action Items).',
          'followUpEmail should be a polite, short thank-you / follow-up email draft referencing the discussion.',
        ].join(' '),
        prompt: `Session Title: ${detail.session.title}\n\nInteractions:\n${joinedContext}`,
        maxTokens: 1536,
      });

      await quotaService.commitQuestionUsage({
        requestId,
        inputTokens: aiResult.usage?.inputTokens || 0,
        outputTokens: aiResult.usage?.outputTokens || 0,
      });

      const parsed = parseRecapModelOutput(aiResult.answer);
      const updatedRes = await pool.query(
        `UPDATE ai_sessions
         SET summary_markdown = $3,
             follow_up_email = $4,
             updated_at = NOW()
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, title, skill, question_count, summary_markdown, follow_up_email,
                   share_token, is_shared, started_at, last_activity_at, created_at, updated_at`,
        [userId, sessionId, parsed.summaryMarkdown, parsed.followUpEmail || null]
      );

      return {
        session: mapSessionRow(updatedRes.rows[0]),
        quota: reservation.quota,
      };
    } catch (err) {
      await quotaService.releaseQuestionCredit({
        requestId,
        userId,
        errorCode: err?.code || 'AI_PROVIDER_ERROR',
      }).catch(() => {});
      throw err;
    }
  }

  async function deleteSession(userId, sessionId, { deleteItems = false } = {}) {
    return withTransaction(pool, async (client) => {
      const existing = await client.query(
        `SELECT id FROM ai_sessions WHERE user_id = $1 AND id = $2`,
        [userId, sessionId]
      );
      if (existing.rowCount === 0) {
        throw new DashboardError('SESSION_NOT_FOUND', 'Session not found.', 404);
      }

      let reclaimedBytes = 0;
      let deletedItemsCount = 0;
      if (deleteItems) {
        await ensureHistoryPreferenceRow(client, userId);
        const delItems = await client.query(
          `DELETE FROM ai_history_items
           WHERE user_id = $1 AND session_id = $2
           RETURNING content_bytes`,
          [userId, sessionId]
        );
        deletedItemsCount = delItems.rowCount || 0;
        for (const row of delItems.rows || []) {
          reclaimedBytes += Math.max(0, Math.trunc(Number(row.content_bytes) || 0));
        }
        if (reclaimedBytes > 0) {
          await client.query(
            `UPDATE user_history_preferences
             SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2),
                 updated_at = NOW()
             WHERE user_id = $1`,
            [userId, reclaimedBytes]
          );
        }
      } else {
        await client.query(
          `UPDATE ai_history_items
           SET session_id = NULL,
               updated_at = NOW()
           WHERE user_id = $1 AND session_id = $2`,
          [userId, sessionId]
        );
      }

      await client.query(
        `DELETE FROM ai_sessions
         WHERE user_id = $1 AND id = $2`,
        [userId, sessionId]
      );

      return {
        deleted: true,
        sessionId,
        deletedItemsCount,
        reclaimedBytes,
      };
    });
  }

  async function getPublicRecapByShareToken(shareToken) {
    const token = typeof shareToken === 'string' ? shareToken.trim() : '';
    if (!token || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
      throw new DashboardError('INVALID_SHARE_TOKEN', 'Share link is invalid.', 400);
    }

    const res = await pool.query(
      `SELECT id, title, skill, question_count, summary_markdown, follow_up_email,
              started_at, last_activity_at
       FROM ai_sessions
       WHERE share_token = $1 AND is_shared = TRUE`,
      [token]
    );
    if (res.rowCount === 0) {
      throw new DashboardError('RECAP_NOT_FOUND', 'Shared recap was not found or sharing was disabled.', 404);
    }
    const row = res.rows[0];
    return {
      title: row.title,
      skill: row.skill || null,
      questionCount: Math.max(0, Number(row.question_count || 0)),
      summaryMarkdown: row.summary_markdown || null,
      followUpEmail: row.follow_up_email || null,
      startedAt: row.started_at,
      lastActivityAt: row.last_activity_at,
    };
  }

  return {
    listSessions,
    getSessionDetail,
    updateSession,
    generateSessionRecap,
    deleteSession,
    getPublicRecapByShareToken,
  };
}

module.exports = {
  mapSessionRow,
  parseRecapModelOutput,
  createSessionService,
};
