-- Long-lived "remember this device" tokens for accounts with TOTP enabled.
-- Only a SHA-256 hash of the cookie/token is stored. Revoked rows are kept
-- (rather than deleted) so a device can be audited and cannot be un-revoked by
-- reusing an old token.

CREATE TABLE IF NOT EXISTS "auth_trusted_devices" (
  "id" bigserial PRIMARY KEY,
  "account_id" integer NOT NULL
    REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "token_hash" text NOT NULL UNIQUE,
  "client" text NOT NULL DEFAULT 'web',
  "ip" text,
  "user_agent" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_used_at" timestamptz,
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  CONSTRAINT "auth_trusted_devices_client_check"
    CHECK ("client" IN ('web', 'launcher'))
);

CREATE INDEX IF NOT EXISTS "auth_trusted_devices_account_active_idx"
  ON "auth_trusted_devices" ("account_id")
  WHERE "revoked_at" IS NULL;
