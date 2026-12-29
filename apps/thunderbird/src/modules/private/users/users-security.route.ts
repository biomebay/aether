import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { general } from "#/shared/database/general-db";
import { sessions as sessionList } from "#/modules/auth/login.model";
import { getLoginHistory } from "#/modules/auth/login-events.model";
import { listAuthEvents } from "#/modules/auth/auth-events.model";

const toIso = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const securitySchema = t.Object({
  account: t.Object({
    id: t.Number(),
    nickname: t.String(),
    uuid: t.String(),
    created_at: t.String(),
    password_updated_at: t.Nullable(t.String()),
    recovery_active: t.Boolean(),
  }),
  twoFactor: t.Object({
    enabled: t.Boolean(),
    confirmed_at: t.Nullable(t.String()),
    backupCodesRemaining: t.Number(),
  }),
  sessions: t.Array(t.Object({
    id: t.String(),
    client: t.String(),
    ip: t.String(),
    created_at: t.String(),
    last_seen: t.String(),
    browser: t.String(),
    os: t.String(),
    platform: t.String(),
    new_device: t.Boolean(),
  })),
  trustedDevices: t.Array(t.Object({
    id: t.Number(),
    client: t.String(),
    ip: t.Nullable(t.String()),
    user_agent: t.Nullable(t.String()),
    created_at: t.String(),
    last_used_at: t.Nullable(t.String()),
    expires_at: t.String(),
    revoked_at: t.Nullable(t.String()),
    active: t.Boolean(),
  })),
  loginHistory: t.Array(t.Object({
    id: t.Number(),
    ip: t.String(),
    browser: t.String(),
    os: t.String(),
    platform: t.String(),
    client: t.String(),
    new_device: t.Boolean(),
    created_at: t.String(),
  })),
  events: t.Array(t.Object({
    id: t.Number(),
    event: t.String(),
    result: t.String(),
    ip: t.Nullable(t.String()),
    user_agent: t.Nullable(t.String()),
    metadata: t.Any(),
    created_at: t.String(),
  })),
});

/**
 * Admin account-security view: 2FA/recovery state, live sessions, trusted
 * devices, successful login history and structured auth audit events.
 */
export const playersSecurity = new Elysia()
  .use(validatePermission("players.read"))
  .get("/:nickname/security", async ({ params: { nickname }, status }) => {
    const now = new Date();
    const row = await general
      .selectFrom("accounts")
      .leftJoin("account_credentials", "account_credentials.account_id", "accounts.id")
      .leftJoin("account_totp", "account_totp.account_id", "accounts.id")
      .leftJoin("account_recovery", "account_recovery.account_id", "accounts.id")
      .select([
        "accounts.id",
        "accounts.nickname",
        "accounts.uuid",
        "accounts.created_at",
        "account_credentials.password_updated_at",
        "account_totp.confirmed_at as totp_confirmed_at",
        "account_recovery.phrase_hash as recovery_phrase_hash",
        "account_recovery.used_at as recovery_used_at",
      ])
      .where("accounts.lower_nickname", "=", nickname.toLowerCase())
      .executeTakeFirst();

    if (!row) return status(404, wrapError("NOT_FOUND"));

    const [backupCodes, trustedDevices, loginHistory, events, activeSessions] = await Promise.all([
      general
        .selectFrom("account_backup_codes")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("account_id", "=", row.id)
        .where("used_at", "is", null)
        .executeTakeFirst(),
      general
        .selectFrom("auth_trusted_devices")
        .select([
          "id",
          "client",
          "ip",
          "user_agent",
          "created_at",
          "last_used_at",
          "expires_at",
          "revoked_at",
        ])
        .where("account_id", "=", row.id)
        .orderBy("created_at", "desc")
        .limit(20)
        .execute(),
      getLoginHistory(row.nickname, 50),
      listAuthEvents(row.nickname, 100),
      sessionList.get(row.nickname).catch(() => []),
    ]);

    return {
      data: {
        account: {
          id: Number(row.id),
          nickname: row.nickname,
          uuid: row.uuid,
          created_at: toIso(row.created_at) ?? new Date(0).toISOString(),
          password_updated_at: toIso(row.password_updated_at),
          recovery_active: Boolean(row.recovery_phrase_hash && row.recovery_used_at === null),
        },
        twoFactor: {
          enabled: Boolean(row.totp_confirmed_at),
          confirmed_at: toIso(row.totp_confirmed_at),
          backupCodesRemaining: Number(backupCodes?.count ?? 0),
        },
        sessions: activeSessions.map((item) => ({
          id: item.id,
          client: (item as { client?: string }).client ?? "unknown",
          ip: item.ip,
          created_at: new Date(item.created_at).toISOString(),
          last_seen: new Date(item.last_seen).toISOString(),
          browser: item.browser.name ?? "unknown",
          os: item.os.name ?? "unknown",
          platform: item.platform.type ?? "unknown",
          new_device: item.new_device,
        })),
        trustedDevices: trustedDevices.map((device) => ({
          id: Number(device.id),
          client: device.client,
          ip: device.ip,
          user_agent: device.user_agent,
          created_at: toIso(device.created_at) ?? new Date(0).toISOString(),
          last_used_at: toIso(device.last_used_at),
          expires_at: toIso(device.expires_at) ?? new Date(0).toISOString(),
          revoked_at: toIso(device.revoked_at),
          active: device.revoked_at === null && new Date(device.expires_at) > now,
        })),
        loginHistory: loginHistory.map((item) => ({
          id: item.id,
          ip: item.ip,
          browser: item.browser,
          os: item.os,
          platform: item.platform,
          client: item.client,
          new_device: item.new_device,
          created_at: new Date(item.created_at).toISOString(),
        })),
        events: events.map((item) => ({
          id: item.id,
          event: item.event,
          result: item.result,
          ip: item.ip,
          user_agent: item.user_agent,
          metadata: item.metadata,
          created_at: item.created_at,
        })),
      },
    };
  }, {
    params: t.Object({ nickname: t.String({ minLength: 1 }) }),
    response: {
      200: withData(securitySchema),
      404: withError(t.UnionEnum(["NOT_FOUND"])),
    },
    detail: { summary: buildRouteSummary("Get account security overview") },
  });
