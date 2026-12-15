-- Feature 1: Q&A History Storage Limits, Save/Pause Preferences, and Festival/Promo Offers.
-- Storage is strictly capped per plan (`unlimited: false`) with optional time-bounded bonus grants.

UPDATE plans
SET
  quota = '{"monthlyQuestions": 5, "lifetimeLimit": true, "storageLimitBytes": 1048576, "unlimited": false}'::jsonb,
  updated_at = NOW()
WHERE code = 'free';

UPDATE plans
SET
  quota = '{"monthlyQuestions": 500, "lifetimeLimit": false, "storageLimitBytes": 26214400, "unlimited": false}'::jsonb,
  updated_at = NOW()
WHERE code = 'pro';

UPDATE plans
SET
  quota = '{"monthlyQuestions": 2000, "lifetimeLimit": false, "storageLimitBytes": 104857600, "unlimited": false}'::jsonb,
  updated_at = NOW()
WHERE code = 'team';

UPDATE entitlements
SET
  quota = CASE
    WHEN plan_code = 'pro' AND status IN ('active', 'trialing', 'past_due', 'grace_period')
      THEN '{"monthlyQuestions": 500, "lifetimeLimit": false, "storageLimitBytes": 26214400, "unlimited": false}'::jsonb
    WHEN plan_code = 'team' AND status IN ('active', 'trialing', 'past_due', 'grace_period')
      THEN '{"monthlyQuestions": 2000, "lifetimeLimit": false, "storageLimitBytes": 104857600, "unlimited": false}'::jsonb
    ELSE '{"monthlyQuestions": 5, "lifetimeLimit": true, "storageLimitBytes": 1048576, "unlimited": false}'::jsonb
  END,
  updated_at = NOW();

CREATE TABLE IF NOT EXISTS user_history_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  save_history_content BOOLEAN NOT NULL DEFAULT TRUE,
  storage_used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_used_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promotional_offers (
  code TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  offer_type TEXT NOT NULL CHECK (offer_type IN ('storage_bonus', 'credit_bonus', 'combo')),
  bonus_storage_bytes BIGINT NOT NULL DEFAULT 0 CHECK (bonus_storage_bytes >= 0),
  bonus_questions INTEGER NOT NULL DEFAULT 0 CHECK (bonus_questions >= 0),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_offer_grants (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  offer_code TEXT NOT NULL REFERENCES promotional_offers(code) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  bonus_storage_bytes BIGINT NOT NULL DEFAULT 0 CHECK (bonus_storage_bytes >= 0),
  bonus_questions INTEGER NOT NULL DEFAULT 0 CHECK (bonus_questions >= 0),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  UNIQUE (user_id, offer_code)
);

CREATE TABLE IF NOT EXISTS ai_history_items (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('free', 'pro', 'team')),
  feature_key TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'chat',
  skill TEXT,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'claude')),
  model TEXT NOT NULL,
  question_text TEXT NOT NULL,
  answer_text TEXT NOT NULL,
  content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  is_starred BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_history_user_created ON ai_history_items(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_history_user_feature ON ai_history_items(user_id, feature_key);
CREATE INDEX IF NOT EXISTS idx_ai_history_user_starred ON ai_history_items(user_id, is_starred) WHERE is_starred = TRUE;
CREATE INDEX IF NOT EXISTS idx_user_offer_grants_user_exp ON user_offer_grants(user_id, expires_at);

INSERT INTO user_history_preferences (user_id, save_history_content, storage_used_bytes, updated_at)
SELECT id, TRUE, 0, NOW()
FROM users
ON CONFLICT (user_id) DO NOTHING;
