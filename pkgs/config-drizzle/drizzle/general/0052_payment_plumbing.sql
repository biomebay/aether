-- Payment plumbing: a public link to the signed offer text and a manual
-- chargeback state for provider events that arrive after settlement.
ALTER TABLE "store_offers"
  ADD COLUMN IF NOT EXISTS "text_url" text;

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "chargeback_status" text NOT NULL DEFAULT 'none';

DO $$
BEGIN
  ALTER TABLE "orders"
    ADD CONSTRAINT "orders_chargeback_status_check"
    CHECK ("chargeback_status" IN ('none', 'pending', 'won', 'lost'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
