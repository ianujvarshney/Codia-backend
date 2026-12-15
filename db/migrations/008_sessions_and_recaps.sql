-- Feature 5: Session / Meeting Grouping, AI Recaps, Follow-Up Drafts, and Public Shareable Links.

CREATE TABLE IF NOT EXISTS ai_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  skill TEXT,
  question_count INTEGER NOT NULL DEFAULT 0 CHECK (question_count >= 0),
  summary_markdown TEXT,
  follow_up_email TEXT,
  share_token TEXT UNIQUE,
  is_shared BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE ai_history_items
  ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES ai_sessions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_ai_sessions_user_last ON ai_sessions(user_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_sessions_share_token ON ai_sessions(share_token) WHERE is_shared = TRUE;
CREATE INDEX IF NOT EXISTS idx_ai_history_user_session ON ai_history_items(user_id, session_id, created_at ASC);
