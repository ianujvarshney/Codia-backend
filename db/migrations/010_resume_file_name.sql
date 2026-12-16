-- Persist the uploaded resume filename alongside extracted resume_text in user_ai_context

ALTER TABLE user_ai_context
  ADD COLUMN IF NOT EXISTS resume_file_name TEXT;
