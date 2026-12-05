-- CHARISM is CMI-authoritative: CMI/Jobs/DeluxeMenus write the game balance,
-- so the platform must not project a wallet snapshot over it. This table is
-- the durable audit/idempotency record for API-originated CHARISM changes
-- (referrals, admin adjustments), delivered through CMI commands or a guarded
-- direct update when the player is offline.
CREATE TABLE IF NOT EXISTS "charism_adjustments" (
  "id" bigserial PRIMARY KEY,
  "nickname" text NOT NULL,
  "delta" integer NOT NULL,
  "reason" text NOT NULL,
  "order_id" text NOT NULL,
  "actor" text,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "command_id" text NOT NULL,
  "before_balance" integer,
  "after_balance" integer,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "applied_at" timestamp with time zone,
  CONSTRAINT "charism_adjustments_delta_check" CHECK ("delta" <> 0),
  CONSTRAINT "charism_adjustments_status_check" CHECK ("status" IN ('pending', 'applied', 'failed')),
  CONSTRAINT "charism_adjustments_order_reason_uq" UNIQUE ("order_id", "reason")
);

CREATE INDEX IF NOT EXISTS "charism_adjustments_pending_idx"
  ON "charism_adjustments" ("status", "created_at");
