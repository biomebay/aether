-- Collapse the age model to the binary self-service bands. The project has not
-- launched, so existing <14/14-17 rows are merged into <18.
ALTER TABLE "account_legal"
  DROP CONSTRAINT IF EXISTS "account_legal_age_band_check";

ALTER TABLE "offer_acceptances"
  DROP CONSTRAINT IF EXISTS "offer_acceptances_age_band_check";

UPDATE "account_legal" SET "age_band" = '<18' WHERE "age_band" IN ('<14', '14-17');
UPDATE "offer_acceptances" SET "age_band" = '<18' WHERE "age_band" IN ('<14', '14-17');

ALTER TABLE "account_legal"
  ADD CONSTRAINT "account_legal_age_band_check"
  CHECK ("age_band" IN ('<18', '18+'));

ALTER TABLE "offer_acceptances"
  ADD CONSTRAINT "offer_acceptances_age_band_check"
  CHECK ("age_band" IS NULL OR "age_band" IN ('<18', '18+'));
