-- Device keys for launcher attestation. The first device of an account is
-- active; later devices stay pending until approved from the settings page.
CREATE TABLE IF NOT EXISTS "device_keys" (
  "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "account_id" integer NOT NULL,
  "device_id" uuid NOT NULL,
  "public_key" text NOT NULL,
  "algorithm" text NOT NULL DEFAULT 'ed25519',
  "name" text NOT NULL,
  "platform" text NOT NULL DEFAULT 'windows',
  "os_version" text,
  "launcher_version" text,
  "status" text NOT NULL DEFAULT 'pending',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz,
  "last_ip" text,
  "approved_at" timestamptz,
  "approved_by" integer,
  "revoked_at" timestamptz,
  CONSTRAINT "device_keys_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "device_keys_approved_by_fkey"
    FOREIGN KEY ("approved_by") REFERENCES "accounts"("id")
    ON DELETE SET NULL,
  CONSTRAINT "device_keys_status_check"
    CHECK ("status" IN ('pending', 'active', 'revoked')),
  CONSTRAINT "device_keys_account_device_unique"
    UNIQUE ("account_id", "device_id")
);

CREATE INDEX IF NOT EXISTS "idx_device_keys_account_status"
  ON "device_keys" ("account_id", "status");
