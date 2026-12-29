-- Store kits: the only category allowed to carry gameplay impact "advantage"
-- with neutral contents. The current catalog has one server scope (Bisquite);
-- add a server column to the limit when another server uses the store.
-- Entitlements for grant-only commands such as CMI usermeta live here so
-- duplicate checks do not depend on a game-server round trip.

CREATE TABLE IF NOT EXISTS "store_entitlements" (
  "id" integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "recipient" text NOT NULL,
  "entitlement" text NOT NULL,
  "protocol" text NOT NULL DEFAULT 'cmi_usermeta',
  "order_id" text,
  "child_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "revoked_at" timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS "store_entitlements_active_uq"
  ON "store_entitlements" ("recipient", "entitlement")
  WHERE "revoked_at" IS NULL;

CREATE OR REPLACE FUNCTION enforce_store_advantage_kit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.gameplay_impact = 'advantage' AND NEW.type <> 'kit' THEN
    -- Legacy hidden rows predate the kit rule. Their other fields can still
    -- be edited; introducing the invalid state on any row is blocked.
    IF TG_OP = 'INSERT'
      OR OLD.gameplay_impact IS DISTINCT FROM 'advantage'
      OR OLD.type IS DISTINCT FROM NEW.type
    THEN
      RAISE EXCEPTION 'STORE_ITEM_ADVANTAGE_REQUIRES_KIT'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "store_items_advantage_kit" ON "store_items";
CREATE TRIGGER "store_items_advantage_kit"
  BEFORE INSERT OR UPDATE OF "gameplay_impact", "type" ON "store_items"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_store_advantage_kit();

CREATE OR REPLACE FUNCTION enforce_store_kit_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  kit_count integer;
BEGIN
  IF NEW.type = 'kit' AND (TG_OP = 'INSERT' OR OLD.type IS DISTINCT FROM 'kit') THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_items:kit'));

    IF TG_OP = 'INSERT' THEN
      SELECT count(*) INTO kit_count FROM "store_items" WHERE "type" = 'kit';
    ELSE
      SELECT count(*) INTO kit_count FROM "store_items"
      WHERE "type" = 'kit' AND "id" <> NEW.id;
    END IF;

    IF kit_count >= 16 THEN
      RAISE EXCEPTION 'STORE_KIT_LIMIT' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "store_items_kit_limit" ON "store_items";
CREATE TRIGGER "store_items_kit_limit"
  BEFORE INSERT OR UPDATE OF "type" ON "store_items"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_store_kit_limit();
