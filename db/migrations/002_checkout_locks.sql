-- Concurrency-safe distributed checkout attempt leases (Phase 5, Task 5.2.4)
-- Prevents concurrent duplicate Dodo Checkout Session creation across multiple backend instances
-- without holding a PostgreSQL transaction open across external HTTP calls.

CREATE TABLE IF NOT EXISTS checkout_attempts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  attempt_token UUID NOT NULL,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('pro', 'team')),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_expires_at ON checkout_attempts(expires_at);
