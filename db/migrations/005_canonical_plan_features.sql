-- Align canonical Codia Phase 5.5 feature maps on plans and existing entitlements.
-- Quota objects remain empty ({}) until authoritative usage metering is designed.

UPDATE plans
SET
  features = '{"byok_chat": true, "screenshot_ocr": false, "live_transcription": false, "meeting_recap": false, "resume_profile": false}'::jsonb,
  quota = '{}'::jsonb,
  updated_at = NOW()
WHERE code = 'free';

UPDATE plans
SET
  features = '{"byok_chat": true, "screenshot_ocr": true, "live_transcription": true, "meeting_recap": true, "resume_profile": true}'::jsonb,
  quota = '{}'::jsonb,
  updated_at = NOW()
WHERE code IN ('pro', 'team');

UPDATE entitlements
SET
  features = CASE
    WHEN plan_code IN ('pro', 'team')
      AND status IN ('active', 'trialing', 'past_due', 'grace_period')
    THEN '{"byok_chat": true, "screenshot_ocr": true, "live_transcription": true, "meeting_recap": true, "resume_profile": true}'::jsonb
    ELSE '{"byok_chat": true, "screenshot_ocr": false, "live_transcription": false, "meeting_recap": false, "resume_profile": false}'::jsonb
  END,
  quota = '{}'::jsonb,
  updated_at = NOW();
