-- Structured authentication/security audit events for account security view,
-- incident response and alerts. Rows are retained for 90 days by cron.
--
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS "auth_security_events" (
  "id" bigserial PRIMARY KEY,
  "account_id" integer,
  "nickname" text NOT NULL,
  "event" text NOT NULL,
  "result" text NOT NULL CHECK ("result" IN ('success', 'failure', 'blocked')),
  "ip" text,
  "user_agent" text,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "auth_security_events_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "accounts"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "auth_security_events_nickname_created_idx"
  ON "auth_security_events" ("nickname", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "auth_security_events_event_created_idx"
  ON "auth_security_events" ("event", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "auth_security_events_created_idx"
  ON "auth_security_events" ("created_at");
