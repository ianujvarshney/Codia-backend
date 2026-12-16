'use strict';

const { DashboardError } = require('./history.service');

const MAX_RESUME_CHARS = 24_000;
const MAX_JD_CHARS = 16_000;
const MAX_INSTRUCTIONS_CHARS = 4_000;
const MAX_META_CHARS = 120;
const MAX_FILENAME_CHARS = 180;

const ALLOWED_PERSONA_STYLES = new Set([
  'concise_bullets',
  'balanced',
  'conversational',
  'star_behavioral',
]);

const PERSONA_GUIDANCE = Object.freeze({
  concise_bullets: 'Format answers using crisp, scannable bullet points with bold lead-ins.',
  balanced: 'Provide a clear direct answer followed by concise supporting explanation.',
  conversational: 'Write natural, spoken-ready first-person answers suitable for saying aloud in a live call.',
  star_behavioral: 'Structure behavioral or experience answers cleanly using Situation, Task, Action, and Result (STAR).',
});

function createEmptyContextResponse() {
  return {
    resumeText: '',
    resumeFileName: null,
    jobDescription: '',
    targetRole: null,
    companyName: null,
    personaStyle: 'balanced',
    customInstructions: '',
    isEnabled: true,
    updatedAt: null,
    limits: {
      maxResumeChars: MAX_RESUME_CHARS,
      maxJobDescriptionChars: MAX_JD_CHARS,
      maxCustomInstructionsChars: MAX_INSTRUCTIONS_CHARS,
      unlimited: false,
    },
  };
}

function mapContextRow(row) {
  if (!row) {
    return createEmptyContextResponse();
  }
  return {
    resumeText: row.resume_text || '',
    resumeFileName: row.resume_file_name || null,
    jobDescription: row.job_description || '',
    targetRole: row.target_role || null,
    companyName: row.company_name || null,
    personaStyle: ALLOWED_PERSONA_STYLES.has(row.persona_style) ? row.persona_style : 'balanced',
    customInstructions: row.custom_instructions || '',
    isEnabled: row.is_enabled !== false,
    updatedAt: row.updated_at || null,
    limits: {
      maxResumeChars: MAX_RESUME_CHARS,
      maxJobDescriptionChars: MAX_JD_CHARS,
      maxCustomInstructionsChars: MAX_INSTRUCTIONS_CHARS,
      unlimited: false,
    },
  };
}

function validateTextField(value, fieldName, maxLen) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new DashboardError('INVALID_PAYLOAD', `${fieldName} must be a string.`, 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new DashboardError(
      'CONTEXT_SIZE_EXCEEDED',
      `${fieldName} exceeds maximum allowed length of ${maxLen} characters.`,
      400
    );
  }
  return trimmed;
}

function buildCloudContextInstruction(ctx) {
  if (!ctx || !ctx.isEnabled) return '';

  const sections = [];
  if (ctx.targetRole || ctx.companyName) {
    const targetLine = [
      ctx.targetRole ? `Target Role: ${ctx.targetRole}` : null,
      ctx.companyName ? `Target Company: ${ctx.companyName}` : null,
    ].filter(Boolean).join(' | ');
    sections.push(targetLine);
  }

  const personaRule = PERSONA_GUIDANCE[ctx.personaStyle] || PERSONA_GUIDANCE.balanced;
  if (ctx.personaStyle && ctx.personaStyle !== 'balanced') {
    sections.push(`Preferred Answer Style (${ctx.personaStyle}): ${personaRule}`);
  }

  if (ctx.customInstructions) {
    sections.push(`User Custom Guidelines:\n${ctx.customInstructions}`);
  }
  if (ctx.resumeText) {
    sections.push(`Candidate Resume / Experience:\n${ctx.resumeText}`);
  }
  if (ctx.jobDescription) {
    sections.push(`Target Job Description:\n${ctx.jobDescription}`);
  }

  if (sections.length === 0) return '';
  return `<CLOUD_PROFILE_AND_ROLE_CONTEXT>\n${sections.join('\n\n')}\n</CLOUD_PROFILE_AND_ROLE_CONTEXT>`;
}

function createContextService({ pool }) {
  async function getUserAiContext(userId) {
    const res = await pool.query(
      `SELECT user_id, resume_text, resume_file_name, job_description, target_role, company_name,
              persona_style, custom_instructions, is_enabled, updated_at
       FROM user_ai_context
       WHERE user_id = $1`,
      [userId]
    );
    return {
      context: mapContextRow(res.rows[0] || null),
    };
  }

  async function upsertUserAiContext(userId, payload = {}) {
    const existing = (await getUserAiContext(userId)).context;

    const resumeText = validateTextField(payload.resumeText, 'resumeText', MAX_RESUME_CHARS);
    const resumeFileName = validateTextField(payload.resumeFileName, 'resumeFileName', MAX_FILENAME_CHARS);
    const jobDescription = validateTextField(payload.jobDescription, 'jobDescription', MAX_JD_CHARS);
    const customInstructions = validateTextField(payload.customInstructions, 'customInstructions', MAX_INSTRUCTIONS_CHARS);
    const targetRole = validateTextField(payload.targetRole, 'targetRole', MAX_META_CHARS);
    const companyName = validateTextField(payload.companyName, 'companyName', MAX_META_CHARS);

    let personaStyle = existing.personaStyle;
    if (payload.personaStyle !== undefined) {
      if (typeof payload.personaStyle !== 'string' || !ALLOWED_PERSONA_STYLES.has(payload.personaStyle.trim())) {
        throw new DashboardError(
          'INVALID_PAYLOAD',
          'personaStyle must be one of concise_bullets, balanced, conversational, star_behavioral.',
          400
        );
      }
      personaStyle = payload.personaStyle.trim();
    }

    let isEnabled = existing.isEnabled;
    if (payload.isEnabled !== undefined) {
      if (typeof payload.isEnabled !== 'boolean') {
        throw new DashboardError('INVALID_PAYLOAD', 'isEnabled must be a boolean.', 400);
      }
      isEnabled = payload.isEnabled;
    }

    const nextResume = resumeText !== undefined ? resumeText : existing.resumeText;
    let nextResumeFileName = resumeFileName !== undefined ? (resumeFileName || null) : existing.resumeFileName;
    if (nextResume === '') {
      nextResumeFileName = null;
    }
    const nextJd = jobDescription !== undefined ? jobDescription : existing.jobDescription;
    const nextInstructions = customInstructions !== undefined ? customInstructions : existing.customInstructions;
    const nextRole = targetRole !== undefined ? (targetRole || null) : existing.targetRole;
    const nextCompany = companyName !== undefined ? (companyName || null) : existing.companyName;

    const res = await pool.query(
      `INSERT INTO user_ai_context (
         user_id, resume_text, resume_file_name, job_description, target_role, company_name,
         persona_style, custom_instructions, is_enabled, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET resume_text = EXCLUDED.resume_text,
             resume_file_name = EXCLUDED.resume_file_name,
             job_description = EXCLUDED.job_description,
             target_role = EXCLUDED.target_role,
             company_name = EXCLUDED.company_name,
             persona_style = EXCLUDED.persona_style,
             custom_instructions = EXCLUDED.custom_instructions,
             is_enabled = EXCLUDED.is_enabled,
             updated_at = NOW()
       RETURNING user_id, resume_text, resume_file_name, job_description, target_role, company_name,
                 persona_style, custom_instructions, is_enabled, updated_at`,
      [userId, nextResume, nextResumeFileName, nextJd, nextRole, nextCompany, personaStyle, nextInstructions, isEnabled]
    );

    return {
      context: mapContextRow(res.rows[0]),
    };
  }

  async function clearUserAiContext(userId) {
    await pool.query(
      `DELETE FROM user_ai_context WHERE user_id = $1`,
      [userId]
    );
    return {
      cleared: true,
      context: createEmptyContextResponse(),
    };
  }

  async function getPromptInjectionBlock(userId) {
    const { context } = await getUserAiContext(userId);
    return buildCloudContextInstruction(context);
  }

  return {
    getUserAiContext,
    upsertUserAiContext,
    clearUserAiContext,
    getPromptInjectionBlock,
  };
}

module.exports = {
  MAX_RESUME_CHARS,
  MAX_JD_CHARS,
  MAX_INSTRUCTIONS_CHARS,
  MAX_META_CHARS,
  ALLOWED_PERSONA_STYLES,
  buildCloudContextInstruction,
  createContextService,
};
