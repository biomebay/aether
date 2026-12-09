-- Self-service age is binary; support may still refine a minor to <14/14-17.
ALTER TABLE "account_legal"
  DROP CONSTRAINT IF EXISTS "account_legal_age_band_check";

ALTER TABLE "account_legal"
  ADD CONSTRAINT "account_legal_age_band_check"
  CHECK ("age_band" IN ('<14', '14-17', '<18', '18+'));

ALTER TABLE "offer_acceptances"
  DROP CONSTRAINT IF EXISTS "offer_acceptances_age_band_check";

ALTER TABLE "offer_acceptances"
  ADD CONSTRAINT "offer_acceptances_age_band_check"
  CHECK ("age_band" IS NULL OR "age_band" IN ('<14', '14-17', '<18', '18+'));
