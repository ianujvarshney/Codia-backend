-- Task 5.7 (Step 2): Managed AI credit balances, usage ledger, and canonical plan quotas.
-- Free: 5 lifetime trial questions (Managed AI, sign-in required).
-- Pro: 500 monthly questions + all premium features.
-- Team: 2000 monthly questions + all premium features.

UPDATE plans
SET
  ai_mode = 'managed',
  quota = '{"monthlyQuestions": 5, "lifetimeLimit": true}'::jsonb,
  updated_at = NOW()
WHERE code = 'free';

UPDATE plans
SET
  ai_mode = 'managed',
  quota = '{"monthlyQuestions": 500, "lifetimeLimit": false}'::jsonb,
  updated_at = NOW()
WHERE code = 'pro';

UPDATE plans
SET
  ai_mode = 'managed',
  quota = '{"monthlyQuestions": 2000, "lifetimeLimit": false}'::jsonb,
  updated_at = NOW()
WHERE code = 'team';

UPDATE entitlements
SET
  ai_mode = 'managed',
  quota = CASE
    WHEN plan_code = 'pro' AND status IN ('active', 'trialing', 'past_due', 'grace_period')
      THEN '{"monthlyQuestions": 500, "lifetimeLimit": false}'::jsonb
    WHEN plan_code = 'team' AND status IN ('active', 'trialing', 'past_due', 'grace_period')
      THEN '{"monthlyQuestions": 2000, "lifetimeLimit": false}'::jsonb
    ELSE '{"monthlyQuestions": 5, "lifetimeLimit": true}'::jsonb
  END,
  updated_at = NOW();

CREATE TABLE IF NOT EXISTS credit_balances (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'free' CHECK (plan_code IN ('free', 'pro', 'team')),
  questions_limit INTEGER NOT NULL DEFAULT 5 CHECK (questions_limit >= 0),
  questions_used INTEGER NOT NULL DEFAULT 0 CHECK (questions_used >= 0),
  free_questions_used INTEGER NOT NULL DEFAULT 0 CHECK (free_questions_used >= 0),
  period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  period_end TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('free', 'pro', 'team')),
  feature_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'claude')),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'completed', 'released')),
  credits_charged INTEGER NOT NULL DEFAULT 1 CHECK (credits_charged >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_user_created ON usage_ledger(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_status ON usage_ledger(status);

-- Seed credit balances for existing users without losing active subscription tiers.
INSERT INTO credit_balances (user_id, plan_code, questions_limit, questions_used, free_questions_used, period_start, period_end)
SELECT
  u.id,
  CASE
    WHEN e.plan_code IN ('pro', 'team') AND e.status IN ('active', 'trialing', 'past_due', 'grace_period') THEN e.plan_code
    ELSE 'free'
  END,
  CASE
    WHEN e.plan_code = 'pro' AND e.status IN ('active', 'trialing', 'past_due', 'grace_period') THEN 500
    WHEN e.plan_code = 'team' AND e.status IN ('active', 'trialing', 'past_due', 'grace_period') THEN 2000
    ELSE 5
  END,
  0,
  0,
  NOW(),
  e.effective_until
FROM users u
LEFT JOIN entitlements e ON e.user_id = u.id
ON CONFLICT (user_id) DO NOTHING;
