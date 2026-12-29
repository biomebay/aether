-- Paid store items must be explicitly BELKOIN-only and free of gameplay
-- advantages. The API checks this before insert/update; keep the same guard
-- in the database so direct SQL and future consumers cannot bypass it.
DO $$
BEGIN
  ALTER TABLE "store_items"
    ADD CONSTRAINT "store_items_sellable_compliance_check"
    CHECK (
      "sellable_for_fiat" = false
      OR (
        "gameplay_impact" IN ('none', 'cosmetic')
        AND "currency" = 'BELKOIN'
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
