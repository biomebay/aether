import Elysia from "elysia";
import {
  defineOptionalUser,
  defineOptionalSession,
  defineUserRole,
  defineBearer,
  handleByBearer,
  getUserRole,
  resolveNickname,
} from "./define";
import { getPermissions } from "#/modules/user/me.model";
import { ipPlugin } from "./plugins/index";
import { client } from "#/shared/api/client";
import { getEnv } from "#/shared/env";
import { logErrorMsg, logValidators } from "#/shared/observability/log";
import { urlsService } from "#/shared/services/urls";
import { isBannedNickname } from "#/shared/database/roles";
import { safeJsonParse } from "#/utils";
import { getOption } from "#/shared/constants/options";
import type { Permission } from "#/shared/constants/permissions";
import { isTwoFactorEnabled } from "#/modules/auth/two-factor.model";
import { requiresStaffTwoFactor } from "#/modules/auth/staff-two-factor";
import bearer from "@elysia/bearer";

type ValidatePermission<T extends boolean> = T extends true
  ? { as: "external"; permission: Permission }
  : { as: "internal"; role: { id: number; name: string }; nickname: string; permission: Permission };

/**
 *
 * @param permission - The permission to validate
 * @param withExternal - Whether to use external bearer authentication. Defaults to `false`.
 */
export const validatePermission = <T extends boolean = false>(
  permission: Permission,
  { withExternal }: { withExternal: T } = { withExternal: false as T },
) => new Elysia()
  .use(defineOptionalUser())
  .use(withExternal && bearer())
  .derive(async ({ status, nickname, ...args }): Promise<ValidatePermission<T>> => {
    logValidators("validatePermission");

    if (!nickname) {
      if (!withExternal) {
        throw status(401, "UNAUTHORIZED");
      }

      if ("bearer" in args) {
        const { bearer } = args;

        if (!bearer || bearer.trim().length === 0) {
          throw status(401, "BEARER_EMPTY");
        }

        const result = await handleByBearer(bearer);
        if (!result) {
          throw status(401, "UNAUTHORIZED");
        }

        return { as: "external", permission } as ValidatePermission<T>;
      }

      throw status(401, "UNAUTHORIZED");
    }

    const role = await getUserRole(nickname);

    if (role) {
      const perms = await getPermissions(nickname, role.id);

      if (!perms.has(permission)) {
        throw status(400, "PERMISSION_DENIED");
      }

      if (requiresStaffTwoFactor(perms, await isTwoFactorEnabled(nickname))) {
        throw status(403, "TWO_FACTOR_REQUIRED");
      }

      return { as: "internal", role, permission, nickname } as ValidatePermission<T>;
    }

    throw status(401, "UNAUTHORIZED");
  })
  .as("scoped");

/**
 * Accepts a user holding any of the listed permissions. Used where one action
 * is reachable from screens guarded by different rights, such as store images
 * from both the create and the edit form.
 */
export const validateAnyPermission = (permissions: Permission[]) => new Elysia()
  .use(defineOptionalUser())
  .derive(async ({ nickname, status }) => {
    logValidators("validateAnyPermission");

    if (!nickname) throw status(401, "UNAUTHORIZED");

    const role = await getUserRole(nickname);
    if (!role) throw status(401, "UNAUTHORIZED");

    const perms = await getPermissions(nickname, role.id);
    if (!permissions.some((permission) => perms.has(permission))) {
      throw status(400, "PERMISSION_DENIED");
    }

    if (requiresStaffTwoFactor(perms, await isTwoFactorEnabled(nickname))) {
      throw status(403, "TWO_FACTOR_REQUIRED");
    }

    return { nickname, permission: permissions.find((permission) => perms.has(permission))! };
  })
  .as("scoped");

export const validateAuthStatus = () =>
  new Elysia({name: "validateAuthStatus"
})
    .use(defineOptionalSession())
    .onBeforeHandle(async ({ session, request, status }) => {
      logValidators("validateAuthStatus");

      if (!session) return;

      const nickname = await resolveNickname(request, session);
      if (nickname) throw status(409, "AUTHORIZED");
    })
    .as("scoped");

export const validateBannedStatus = () =>
  new Elysia({ name: "validateBannedStatus" })
    .use(defineOptionalUser())
    .onBeforeHandle(async ({ nickname, status }) => {
      logValidators("validateBannedStatus");

      if (!nickname) return;

      if (await isBannedNickname(nickname)) throw status(400, "RESTRICT_BY_BAN");
    })
    .as("scoped");

const capClient = client.extend((opts) => ({
  ...opts,
  baseUrl: `${getEnv().CAP_URL}/${getEnv().CAP_SITE_KEY}`,
}));

/**
 * The CAP token is single use: a stale token makes the CAP server answer 4xx.
 * `throwHttpErrors` stays off because on `HTTPError` ky has already consumed the
 * body, and reading `error.response.text()` throws "Body already used".
 */
async function verifyRequest(token: string): Promise<{ ok: boolean; error?: string }> {
  const json = { secret: getEnv().CAP_SECRET, response: token };

  try {
    const response = await capClient.post("siteverify", {
      json,
      retry: 1,
      timeout: 4000,
      throwHttpErrors: false,
    });
    const parsed = safeJsonParse<{ success?: boolean; error?: string }>(await response.text());
    const body = parsed.ok ? parsed.value : null;

    // The CAP server answers 4xx for expired, reused or malformed tokens; the
    // raw upstream text is not part of our API contract, so it stays a code.
    if (!response.ok) return { ok: false, error: "TOKEN_NOT_FOUND" };

    return { ok: Boolean(body?.success), error: body?.success ? undefined : "TOKEN_NOT_FOUND" };
  } catch {
    // Network error, timeout, DNS: the CAP server is unreachable, not the token.
    return { ok: false, error: "CAP_UNAVAILABLE" };
  }
}

export const botValidator = () =>
  new Elysia({ name: "botValidator" })
    .use(ipPlugin())
    // `x-cap-token` keeps the token out of access logs; `?token=` stays for
    // older clients until they migrate.
    .resolve(({ query, headers }) => ({ token: headers["x-cap-token"] ?? query.token }))
    .onBeforeHandle(async ({ status, token, ip }) => {
      logValidators("botValidator");

      const whitelist = urlsService.getWhitelistIpList();
      if (whitelist.includes(ip)) return;

      const isEnabled = await getOption("botCheckEnabled");
      if (!isEnabled) return;

      if (!token || token.length <= 1) throw status(400, "TOKEN_IS_NOT_PROVIDED");

      // Never throw `status()` from inside a try/catch: Elysia's status
      // response is an Error, so the catch would turn a clean 400 into a 500.
      const result = await verifyRequest(token);

      if (!result.ok) {
        logErrorMsg(result.error ?? "CAPTCHA_FAILED", { subject: "captcha" });
        throw status(400, result.error ?? "CAPTCHA_FAILED");
      }
    })
    .as("scoped");
