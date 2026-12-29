-- Owner-facing security notifications reuse auth_security_events and
-- auth_login_events. `read_at` is the minimal per-event read/dismiss state;
-- events are still removed by the existing 90-day retention jobs.

ALTER TABLE "auth_security_events"
  ADD COLUMN IF NOT EXISTS "read_at" timestamptz;

ALTER TABLE "auth_login_events"
  ADD COLUMN IF NOT EXISTS "read_at" timestamptz;
