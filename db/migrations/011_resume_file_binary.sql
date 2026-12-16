-- Store bounded original resume file binary (max 5MB) and MIME type for direct download from the web dashboard

ALTER TABLE user_ai_context
  ADD COLUMN IF NOT EXISTS resume_mime_type TEXT,
  ADD COLUMN IF NOT EXISTS resume_file_base64 TEXT;
