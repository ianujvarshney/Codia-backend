-- Feature 6: Cloud Resume, Target Job Description (JD), and AI Persona Setup.
-- Strictly bounded text fields (no unlimited storage).

CREATE TABLE IF NOT EXISTS user_ai_context (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  resume_text TEXT NOT NULL DEFAULT '',
  job_description TEXT NOT NULL DEFAULT '',
  target_role TEXT,
  company_name TEXT,
  persona_style TEXT NOT NULL DEFAULT 'balanced'
    CHECK (persona_style IN ('concise_bullets', 'balanced', 'conversational', 'star_behavioral')),
  custom_instructions TEXT NOT NULL DEFAULT '',
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
