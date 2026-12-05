-- Store items get an explicit compliance classification before any paid launch.
-- Existing rows are frozen: they were priced in CHARISM and several grant
-- gameplay advantages, so they must not be sold for fiat until reviewed.
ALTER TABLE "store_items"
  ADD COLUMN IF NOT EXISTS "gameplay_impact" text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "sellable_for_fiat" boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  ALTER TABLE "store_items"
    ADD CONSTRAINT "store_items_gameplay_impact_check"
    CHECK ("gameplay_impact" IN ('none', 'cosmetic', 'advantage'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- The five legacy web items: three donation ranks with commands/limits and two
-- event services. Keep the rows for order history, but stop selling them.
UPDATE "store_items"
SET "gameplay_impact" = 'advantage',
    "sellable_for_fiat" = false
WHERE "id" IN (2, 3, 4, 5, 21);
