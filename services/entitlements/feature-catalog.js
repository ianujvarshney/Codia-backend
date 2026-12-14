'use strict';

const CANONICAL_FEATURE_KEYS = Object.freeze([
  'byok_chat',
  'screenshot_ocr',
  'live_transcription',
  'meeting_recap',
  'resume_profile',
]);

const FREE_FEATURE_MAP = Object.freeze({
  byok_chat: true,
  screenshot_ocr: false,
  live_transcription: false,
  meeting_recap: false,
  resume_profile: false,
});

const PAID_FEATURE_MAP = Object.freeze({
  byok_chat: true,
  screenshot_ocr: true,
  live_transcription: true,
  meeting_recap: true,
  resume_profile: true,
});

const CANONICAL_PLAN_FEATURES = Object.freeze({
  free: FREE_FEATURE_MAP,
  pro: PAID_FEATURE_MAP,
  team: PAID_FEATURE_MAP,
});

function createFreeFeatureMap() {
  return { ...FREE_FEATURE_MAP };
}

function createPaidFeatureMap() {
  return { ...PAID_FEATURE_MAP };
}

function normalizeCanonicalFeatures(rawFeatures) {
  const source = rawFeatures && typeof rawFeatures === 'object' && !Array.isArray(rawFeatures)
    ? rawFeatures
    : {};
  const normalized = {};
  for (const key of CANONICAL_FEATURE_KEYS) {
    normalized[key] = source[key] === true;
  }
  return normalized;
}

module.exports = {
  CANONICAL_FEATURE_KEYS,
  FREE_FEATURE_MAP,
  PAID_FEATURE_MAP,
  CANONICAL_PLAN_FEATURES,
  createFreeFeatureMap,
  createPaidFeatureMap,
  normalizeCanonicalFeatures,
};
