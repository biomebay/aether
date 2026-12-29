import { appLogger } from "#/shared/constants/logger";
import * as z from "zod";

export const isProduction = Bun.env.NODE_ENV === "production";

const envSchema = z.object({
  PORT: z.coerce.number(),
  /** Listen address. `127.0.0.1` keeps the API off the LAN: Traefik runs on the host. */
  HOST: z.string().optional().default("0.0.0.0"),
  /** Deploy stage: `prod` serves the public release channel, anything else `dev`. */
  STAGE: z.string().optional().default("dev"),
  NATS_HOST: z.string().min(1),
  NATS_USER: z.string().min(1),
  NATS_PASSWORD: z.string().min(1),
  SKINS_MYSQL_URI: z.url(),
  /** `command` routes selections through the game server; `db` keeps the legacy write. */
  SKINS_APPLY_MODE: z.enum(["db", "command"]).optional().default("db"),
  REPUTATION_MYSQL_URI: z.url(),
  PLAYERPOINTS_MYSQL_URI: z.url(),
  LOBBY_MYSQL_URI: z.url(),
  BISQUITE_MYSQL_URI: z.url(),
  /** Optional Muffin/CMI database; without it the server is unavailable. */
  MUFFIN_MYSQL_URI: z.optional(z.url()),
  GENERAL_POSTGRES_URI: z.url(),
  GRIM_POSTGRES_URI: z.url(),
  LIBERTYBANS_POSTGRES_URI: z.url(),
  LUCKPERMS_POSTGRES_URI: z.url(),
  VOLUME_URL: z.url(),
  /** Public API origin used for presigned avatar URLs in skin payloads. */
  PUBLIC_API_URL: z.url().optional().default("https://api.biomebay.gg"),
  /** Public app origin used for the payment return redirect. */
  PUBLIC_APP_URL: z.url().optional().default("https://app.biomebay.gg"),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),
  REDIS_HOST: z.string().min(1),
  REDIS_PORT: z.coerce.number(),
  REDIS_USER: z.string().min(1),
  REDIS_PASSWORD: z.string().min(1),
  CAP_URL: z.url(),
  CAP_SITE_KEY: z.string().min(1),
  CAP_SECRET: z.string().min(1),
  PANEL_USER: z.string().min(1),
  PANEL_PASSWORD: z.string().min(1),
  /** Shared secret for the Velocity join gate; when unset, verification is off. */
  GATE_SECRET: z.optional(z.string().min(16)),
  /** Shared secret for in-game server bridges (e.g. the /2fa HTTP API). */
  SERVER_BRIDGE_SECRET: z.optional(z.string().min(16)),
  /** Require an enrolled, signed launcher device on ticket requests. */
  ATTESTATION_REQUIRED: z.optional(z.enum(["true", "false"]).transform((value) => value === "true")),
  /** 32 random bytes (base64) for TOTP secret encryption; required in production. */
  AUTH_TOTP_KEY: z.optional(z.string().min(1)),
  /** Payments. A provider without credentials stays disabled. */
  SBP_PROVIDER_URL: z.optional(z.url()),
  SBP_MERCHANT_ID: z.optional(z.string().min(1)),
  SBP_API_KEY: z.optional(z.string().min(1)),
  PAYMENT_INVOICE_TTL_MINUTES: z.optional(z.coerce.number().min(1).max(1440)),
  /** Use the structured LuckPerms bridge in nats-spigot instead of direct SQL. */
  LUCKPERMS_BRIDGE: z.optional(z.enum(["true", "false"]).transform((value) => value === "true")),
  /** Send a chat debug message to the recipient after a bridge grant/revoke. */
  LUCKPERMS_BRIDGE_DEBUG: z.optional(z.enum(["true", "false"]).transform((value) => value === "true")),
  /** Optional: without it application notices are only logged. */
  ALERT_URL: z.optional(z.url()),
  ALERT_KEY: z.optional(z.string().min(1)),
  verbose: z.boolean().optional().default(false)
});

export type Env = z.infer<typeof envSchema> & { PROD: boolean };;

let env: Env;
export const getEnv = () => env;

export function initEnv() {
  const { success, data, error } = envSchema.safeParse(Bun.env);

  if (!success) {
    appLogger.error({ error });
    process.exit(1);
  }

  env = {
    ...data,
    PROD: Bun.env.NODE_ENV === "production",
  };

  appLogger.info("Env is fine");
}
