-- Post-dispatch crash-safe checkout attempt state (Phase 5, Task 5.2.8)
-- Distinguishes pre-dispatch ('in_progress') from post-dispatch ('dispatched') and
-- ambiguous outcome ('reconciliation_required') cleanly without altering migrations 001-003.

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'checkout_attempts'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE checkout_attempts DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE checkout_attempts
  ADD CONSTRAINT checkout_attempts_status_check
  CHECK (status IN ('in_progress', 'dispatched', 'reconciliation_required'));

DROP INDEX IF EXISTS idx_checkout_attempts_unresolved;

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_unresolved
  ON checkout_attempts(status, updated_at)
  WHERE status IN ('dispatched', 'reconciliation_required');
