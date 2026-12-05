-- Earned prestige ranks: existing owners are grandfathered, new players earn
-- the same LuckPerms groups by playtime. Thresholds are data, not code, so the
-- owner can tune them without a deploy.
CREATE TABLE IF NOT EXISTS "prestige_ranks" (
  "key" text PRIMARY KEY,
  "title" text NOT NULL,
  "lp_group" text NOT NULL,
  "playtime_seconds" bigint NOT NULL,
  "sort_order" integer NOT NULL,
  "active" boolean NOT NULL DEFAULT true,
  CONSTRAINT "prestige_ranks_playtime_check" CHECK ("playtime_seconds" >= 0)
);

INSERT INTO "prestige_ranks" ("key", "title", "lp_group", "playtime_seconds", "sort_order")
VALUES
  ('authentic', 'Authentic', 'authentic', 90000, 10),
  ('loyal', 'Loyal', 'loyal', 270000, 20),
  ('arkhont', 'Arkhont', 'arkhont', 720000, 30)
ON CONFLICT ("key") DO NOTHING;

CREATE TABLE IF NOT EXISTS "player_ranks" (
  "id" bigserial PRIMARY KEY,
  "nickname" text NOT NULL,
  "lower_nickname" text NOT NULL,
  "rank_key" text NOT NULL REFERENCES "prestige_ranks" ("key"),
  "source" text NOT NULL DEFAULT 'playtime',
  "granted_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "player_ranks_lower_rank_uq" UNIQUE ("lower_nickname", "rank_key")
);

CREATE INDEX IF NOT EXISTS "player_ranks_pending_idx"
  ON "player_ranks" ("granted_at")
  WHERE "granted_at" IS NULL;

-- Keep fresh environments working without a manual GRANT step. Production
-- already has these roles; the block is a no-op where they do not exist.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'general_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "prestige_ranks" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "player_ranks" TO general_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE "player_ranks_id_seq" TO general_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "charism_adjustments" TO general_app';
    EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE "charism_adjustments_id_seq" TO general_app';
  END IF;
END $$;
