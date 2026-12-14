-- CodiaBackend Initial Schema (Phase 5, Task 5.2)
-- Maintains users, plans, subscriptions, payment webhook events (idempotent), and entitlements.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT,
  dodo_customer_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS plans (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE CHECK (code IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  dodo_product_id TEXT UNIQUE,
  ai_mode TEXT NOT NULL DEFAULT 'byok' CHECK (ai_mode IN ('byok', 'managed')),
  features JSONB NOT NULL DEFAULT '{}'::jsonb,
  quota JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id INTEGER REFERENCES plans(id) ON DELETE RESTRICT,
  dodo_subscription_id TEXT NOT NULL UNIQUE,
  dodo_customer_id TEXT NOT NULL,
  dodo_product_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('active', 'trialing', 'past_due', 'canceled', 'expired', 'grace_period', 'unlicensed')
  ),
  current_period_end TIMESTAMPTZ,
  cancel_at_next_billing_date BOOLEAN NOT NULL DEFAULT FALSE,
  last_event_id TEXT,
  last_event_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_dodo_customer_id ON subscriptions(dodo_customer_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id BIGSERIAL PRIMARY KEY,
  webhook_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  dodo_customer_id TEXT,
  dodo_subscription_id TEXT,
  event_timestamp TIMESTAMPTZ,
  payload_sha256 TEXT NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'processed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_type ON payment_webhook_events(event_type);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_subscription ON payment_webhook_events(dodo_subscription_id);

CREATE TABLE IF NOT EXISTS entitlements (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'free' CHECK (plan_code IN ('free', 'pro', 'team')),
  status TEXT NOT NULL DEFAULT 'unlicensed' CHECK (
    status IN ('active', 'trialing', 'past_due', 'canceled', 'expired', 'grace_period', 'unlicensed')
  ),
  ai_mode TEXT NOT NULL DEFAULT 'byok' CHECK (ai_mode IN ('byok', 'managed')),
  features JSONB NOT NULL DEFAULT '{}'::jsonb,
  quota JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_subscription_id BIGINT REFERENCES subscriptions(id) ON DELETE SET NULL,
  effective_until TIMESTAMPTZ,
  grace_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_entitlements_status ON entitlements(status);

-- Default plan tier rows (product IDs, feature flags, and quotas remain configurable without hardcoding business entitlements)
INSERT INTO plans (code, display_name, ai_mode, features, quota, is_active)
VALUES
  ('free', 'Free', 'byok', '{}'::jsonb, '{}'::jsonb, TRUE),
  ('pro', 'Pro', 'byok', '{}'::jsonb, '{}'::jsonb, TRUE),
  ('team', 'Team', 'byok', '{}'::jsonb, '{}'::jsonb, TRUE)
ON CONFLICT (code) DO NOTHING;
