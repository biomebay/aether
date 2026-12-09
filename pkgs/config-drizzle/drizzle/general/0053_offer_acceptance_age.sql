-- Snapshot the age band the player confirmed with the offer acceptance.
ALTER TABLE "offer_acceptances"
  ADD COLUMN IF NOT EXISTS "age_band" text;

DO $$
BEGIN
  ALTER TABLE "offer_acceptances"
    ADD CONSTRAINT "offer_acceptances_age_band_check"
    CHECK ("age_band" IS NULL OR "age_band" IN ('<14', '14-17', '18+'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
