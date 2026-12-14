-- Recovery phrase (12 BIP39 words) as a self-service password recovery factor.
-- Only the hash is stored; the words are shown once in the web settings.
CREATE TABLE IF NOT EXISTS "account_recovery" (
  "account_id" integer PRIMARY KEY,
  "phrase_hash" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "used_at" timestamptz,
  CONSTRAINT "account_recovery_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_account_recovery_used_at"
  ON "account_recovery" ("used_at");
