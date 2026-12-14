-- Ambiguous checkout attempt outcome tracking (Phase 5, Task 5.2.6)
-- Extends checkout_attempts cleanly without altering earlier migrations.

ALTER TABLE checkout_attempts
  DROP CONSTRAINT IF EXISTS checkout_attempts_status_check;

ALTER TABLE checkout_attempts
  ADD CONSTRAINT checkout_attempts_status_check
  CHECK (status IN ('in_progress', 'reconciliation_required'));

ALTER TABLE checkout_attempts
  ADD COLUMN IF NOT EXISTS last_error_code TEXT,
  ADD COLUMN IF NOT EXISTS unresolved_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_unresolved
  ON checkout_attempts(status, updated_at)
  WHERE status = 'reconciliation_required';
