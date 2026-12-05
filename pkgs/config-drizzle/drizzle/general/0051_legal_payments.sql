-- Legal and payment seam: age band, parental consent, offer acceptance,
-- receipt contact, provider kill switches and provider refund state.
CREATE TABLE IF NOT EXISTS "account_legal" (
  "account_id" integer PRIMARY KEY REFERENCES "accounts" ("id") ON DELETE CASCADE,
  "age_band" text NOT NULL,
  "purchases_blocked" boolean NOT NULL DEFAULT false,
  "daily_limit_minor" bigint,
  "monthly_limit_minor" bigint,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "account_legal_age_band_check" CHECK ("age_band" IN ('<14', '14-17', '18+')),
  CONSTRAINT "account_legal_limits_check" CHECK (
    ("daily_limit_minor" IS NULL OR "daily_limit_minor" >= 0)
    AND ("monthly_limit_minor" IS NULL OR "monthly_limit_minor" >= 0)
  )
);

CREATE TABLE IF NOT EXISTS "parental_consents" (
  "id" bigserial PRIMARY KEY,
  "account_id" integer NOT NULL REFERENCES "accounts" ("id") ON DELETE CASCADE,
  "version" text NOT NULL,
  "text_hash" text NOT NULL,
  "confirmed_by" text NOT NULL,
  "confirmed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "revoked_at" timestamp with time zone,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS "parental_consents_active_idx"
  ON "parental_consents" ("account_id", "confirmed_at" DESC)
  WHERE "revoked_at" IS NULL;

CREATE TABLE IF NOT EXISTS "store_offers" (
  "version" text PRIMARY KEY,
  "text_hash" text NOT NULL,
  "effective_from" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "offer_acceptances" (
  "id" bigserial PRIMARY KEY,
  "order_id" text NOT NULL,
  "account_id" integer NOT NULL REFERENCES "accounts" ("id") ON DELETE CASCADE,
  "offer_version" text NOT NULL REFERENCES "store_offers" ("version"),
  "amount_minor" bigint NOT NULL,
  "currency" text NOT NULL,
  "accepted_at" timestamp with time zone NOT NULL,
  "ip_hash" text,
  "user_agent_hash" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "offer_acceptances_order_uq" UNIQUE ("order_id")
);

CREATE TABLE IF NOT EXISTS "payment_provider_settings" (
  "provider" text PRIMARY KEY,
  "enabled" boolean NOT NULL DEFAULT true,
  "updated_by" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

INSERT INTO "payment_provider_settings" ("provider", "enabled")
VALUES ('fake', true), ('sbp', true)
ON CONFLICT ("provider") DO NOTHING;

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "offer_version" text,
  ADD COLUMN IF NOT EXISTS "offer_accepted_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "receipt_contact" text,
  ADD COLUMN IF NOT EXISTS "receipt_contact_type" text,
  ADD COLUMN IF NOT EXISTS "refund_status" text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "provider_refund_id" text;

DO $$
BEGIN
  ALTER TABLE "orders"
    ADD CONSTRAINT "orders_receipt_contact_type_check"
    CHECK ("receipt_contact_type" IS NULL OR "receipt_contact_type" IN ('email', 'phone'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "orders"
    ADD CONSTRAINT "orders_refund_status_check"
    CHECK ("refund_status" IN ('none', 'requested', 'provider_pending', 'refunded', 'failed'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Keep fresh environments working without a manual GRANT step.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'general_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "account_legal" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "parental_consents" TO general_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE "parental_consents_id_seq" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "store_offers" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "offer_acceptances" TO general_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE "offer_acceptances_id_seq" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "payment_provider_settings" TO general_app';
  END IF;
END $$;
