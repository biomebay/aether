import Elysia, { t } from "elysia";
import { wrapError } from "@repo/shared/lib/helpers";
import { auth } from "./auth.model";
import { loginQR, QR_VERIFY_TIMEOUT_S, session as sessionService, sessionId, sessions as sessionList, sessionsParsedPayloadSchema } from "./login.model";
import { defineOptionalBearerSession, defineRequiredClientUser, resolveNickname } from "#/lib/define";
import { ipPlugin } from "#/lib/plugins";
import { buildRouteSummary } from "#/lib/routes";
import { withData, withError } from "#/shared/schemas";
import { DateTime } from "#/helpers/typebox";
import { skinsService } from "#/shared/services/skins";
import { changePassword } from "#/modules/account/account.model";
import { allowRequest, LIMITS } from "#/shared/services/rate-limit";
import { clearThrottle, getThrottleRetryAfter, loginThrottle, reauthThrottle } from "#/shared/services/auth-throttle";
import { recordAuthFailure } from "./auth-failure";
import { recordAuthEvent } from "./auth-events.model";
import { getEnv } from "#/shared/env";
import {
	consumeTwoFactorChallenge,
	createTwoFactorChallenge,
	isTwoFactorEnabled,
	verifySecondFactor,
} from "./two-factor.model";
import { createReauthToken, isReauthValid, REAUTH_HEADER } from "./reauth.model";
import { trustedDevice } from "./trusted-device.model";

/**
 * Head images live in a private bucket; hand the launcher an API link that it
 * can actually render (`volume.biomebay.gg/avatars/...` answers 403).
 */
const publicAvatar = (request: Request, url: string): string => {
  const marker = "/avatars/";
  const index = url.indexOf(marker);

  if (index === -1) return url;

  const file = url.slice(index + marker.length);
  const origin = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto") ?? origin.protocol.replace(":", "");

  return `${proto}://${origin.host}/avatars/${file}`;
};

const loginSchema = t.Object({
  nickname: t.String(),
  password: t.String(),
  trusted_device: t.Optional(t.String({ minLength: 32, maxLength: 128 })),
});

const loginPayloadSchema = t.Object({
  nickname: t.String(),
  uuid: t.String(),
  avatar: t.String(),
  token: t.String(),
  expires_at: DateTime,
  trusted_device: t.Optional(t.String()),
});

const validatePayloadSchema = t.Object({
  nickname: t.String(),
  uuid: t.String(),
  avatar: t.String(),
  expires_at: t.Nullable(DateTime),
});

const changePasswordSchema = t.Object({
  currentPass: t.String({ minLength: 1, maxLength: 72 }),
  newPass: t.String({ minLength: 8, maxLength: 32 }),
});

const loginRoute = new Elysia()
  .use(ipPlugin())
  .post("/login", async ({ status, body: { nickname, password, trusted_device }, ip, headers, request }) => {
    // The launcher endpoint has no CAPTCHA: throttle before touching bcrypt so a
    // scripted client cannot guess passwords or burn CPU.
    if (!(await allowRequest("client-login:ip", ip, LIMITS.clientLoginIp.limit, LIMITS.clientLoginIp.window))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    if (
      !(await allowRequest(
        "client-login:nick",
        nickname.toLowerCase(),
        LIMITS.clientLoginNickname.limit,
        LIMITS.clientLoginNickname.window,
      ))
    ) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const targets = loginThrottle(ip, nickname);
    if ((await getThrottleRetryAfter(targets)) > 0) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const account = await auth.getAccount(nickname);
    const userAgent = headers["user-agent"] ?? null;
    const failLogin = async (reason: "unknown_account" | "invalid_password", accountId: number | null) => {
      await recordAuthFailure({
        event: "login_failed",
        nickname,
        accountId,
        ip,
        userAgent,
        targets,
        lockoutContext: "launcher login",
        metadata: { client: "launcher", reason },
      });
    };

    // Unknown account and wrong password answer the same code; the dummy verify
    // keeps the timing similar so the response cannot enumerate nicknames.
    if (!account) {
      await Bun.password.verify(password, "$2b$10$1Pk3Hp5dHx0B45pPvSlDyu9FNpFN2U84l8LYcdkcVr/oZRtRg/05K").catch(() => false);
      await failLogin("unknown_account", null);

      return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    if (!(await Bun.password.verify(password, account.hash))) {
      await failLogin("invalid_password", account.id);
      return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    await clearThrottle(targets);

    if (await isTwoFactorEnabled(account.nickname)) {
      const trusted = await trustedDevice.verify({
        nickname: account.nickname,
        token: trusted_device,
        client: "launcher",
      });

      if (!trusted) {
        const challenge = await createTwoFactorChallenge({
          nickname: account.nickname,
          ip,
          ua: headers["user-agent"] ?? "",
          client: "launcher",
        });

        await recordAuthEvent({
          nickname: account.nickname,
          accountId: account.id,
          event: "login_challenge",
          result: "success",
          ip,
          userAgent,
          metadata: { client: "launcher", twoFactor: true },
        });

        return { data: { requires_2fa: true as const, challenge } };
      }
    }

    // One launcher session per account. Browser sessions stay untouched.
    await sessionService.deleteByClient(account.nickname, "launcher");

    const { token, expires_at } = await sessionService.create({
      nickname: account.nickname,
      ip,
      client: "launcher",
      userAgentStr: headers["user-agent"],
    });

    const avatar = publicAvatar(request, await skinsService.player.getAvatar(account.nickname));

    return {
      data: {
        nickname: account.nickname,
        uuid: account.uuid,
        avatar,
        token,
        expires_at,
      },
    };
  }, {
    body: loginSchema,
    response: {
      200: withData(t.Union([
        loginPayloadSchema,
        t.Object({ requires_2fa: t.Literal(true), challenge: t.String() }),
      ])),
      400: withError(t.UnionEnum(["NOT_EXISTS", "PASSWORD_OR_LOGIN_INCORRECT"])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: {
      summary: buildRouteSummary("Launcher login"),
    },
  });

const loginTwoFactorRoute = new Elysia()
  .use(ipPlugin())
  .post("/login/2fa", async ({ status, body: { challenge, code, remember_device }, ip, headers, request }) => {
    if (!(await allowRequest("2fa-verify:ip", ip, 10, 5 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const context = await consumeTwoFactorChallenge(challenge, code, "launcher");

    if (!context || context.client !== "launcher") {
      return status(400, wrapError("TWO_FACTOR_INVALID"));
    }

    const identity = await auth.getUserIdentity(context.nickname);
    if (!identity) return status(400, wrapError("TWO_FACTOR_INVALID"));

    await sessionService.deleteByClient(identity.nickname, "launcher");

    const { token, expires_at } = await sessionService.create({
      nickname: identity.nickname,
      ip: context.ip || ip,
      client: "launcher",
      userAgentStr: context.ua || headers["user-agent"],
    });

    const avatar = publicAvatar(request, await skinsService.player.getAvatar(identity.nickname));
    let trustedDeviceToken: string | undefined;

    if (remember_device) {
      const device = await trustedDevice.create({
        nickname: identity.nickname,
        client: "launcher",
        ip: context.ip || ip,
        userAgent: context.ua || headers["user-agent"],
      });
      trustedDeviceToken = device?.token;
    }

    return {
      data: {
        nickname: identity.nickname,
        uuid: identity.uuid,
        avatar,
        token,
        expires_at,
        ...(trustedDeviceToken ? { trusted_device: trustedDeviceToken } : {}),
      },
    };
  }, {
    body: t.Object({
      challenge: t.String({ minLength: 16, maxLength: 128 }),
      code: t.String({ minLength: 6, maxLength: 20 }),
      remember_device: t.Optional(t.Boolean()),
    }),
    response: {
      200: withData(loginPayloadSchema),
      400: withError(t.UnionEnum(["TWO_FACTOR_INVALID"])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: {
      summary: buildRouteSummary("Complete launcher two-factor login"),
    },
  });

const sessionRoute = new Elysia()
  .use(ipPlugin())
  .use(defineOptionalBearerSession())
  .get("/validate", async ({ session, status, request }) => {
    if (!session) return status(401, wrapError("UNAUTHORIZED"));

    const nickname = await resolveNickname(request, session);
    if (!nickname) return status(401, wrapError("UNAUTHORIZED"));

    const identity = await auth.getUserIdentity(nickname);
    if (!identity) return status(401, wrapError("UNAUTHORIZED"));

    const refreshed = await sessionService.refreshSession(session);
    const avatar = publicAvatar(request, await skinsService.player.getAvatar(identity.nickname));

    return {
      data: {
        nickname: identity.nickname,
        uuid: identity.uuid,
        avatar,
        expires_at: refreshed?.expires_at ?? null,
      },
    };
  }, {
    detail: {
      summary: buildRouteSummary("Validate launcher session"),
    },
  })
  .patch("/password", async ({ session, body, status, ip, request, headers }) => {
    if (!session) return status(401, wrapError("UNAUTHORIZED"));

    const nickname = await resolveNickname(request, session);
    if (!nickname) return status(401, wrapError("UNAUTHORIZED"));

    const result = await changePassword({
      nickname,
      ip,
      currentPass: body.currentPass,
      newPass: body.newPass,
      userAgent: headers["user-agent"] ?? null,
    });

    if (!result.ok) {
      return status(result.error === "NOT_FOUND" ? 404 : 400, wrapError(result.error));
    }

    return { data: "OK" };
  }, {
    body: changePasswordSchema,
    response: {
      200: withData(t.Literal("OK")),
      400: withError(t.UnionEnum(["PASSWORD_OR_LOGIN_INCORRECT", "PASSWORD_IS_UNSAFE"])),
      401: withError(t.String()),
      404: withError(t.UnionEnum(["NOT_FOUND"])),
    },
    detail: {
      summary: buildRouteSummary("Change the launcher account password"),
    },
  })
  .post("/logout", async ({ session, status }) => {
    if (!session) return status(401, wrapError("UNAUTHORIZED"));

    await sessionService.delete(session);

    return { data: true };
  }, {
    detail: {
      summary: buildRouteSummary("Launcher logout"),
    },
  });


const qrTokenSchema = t.Object({
  token: t.String({ minLength: 8, maxLength: 64 }),
});

const qrGenerateSchema = t.Object({
  visitorId: t.Optional(t.String({ maxLength: 128 })),
});

const qrStatusPayload = t.Object({
  status: t.UnionEnum(["pending", "verified", "expired"]),
});

/**
 * Launcher QR login: the launcher shows a QR carrying a short-lived token, an
 * authenticated web session confirms it, and only then the launcher claims a
 * launcher session token. It never shares the browser `/auth/login/qr/create`
 * cookie path.
 */
const qrLoginRoute = new Elysia()
  .use(ipPlugin())
  .post("/qr/generate", async ({ ip, headers, body, status }) => {
    if (!(await allowRequest("client-qr:ip", ip, LIMITS.webLoginIp.limit, LIMITS.webLoginIp.window))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const { token } = await loginQR.generate({
      ip,
      visitorId: body.visitorId ?? "",
      userAgentStr: headers["user-agent"] ?? "Biomebay Launcher",
      client: "launcher",
    });

    const appUrl = (getEnv().PUBLIC_APP_URL ?? "https://app.biomebay.gg").replace(/\/+$/, "");
    const url = `${appUrl}/qr?token=${encodeURIComponent(token)}`;

    return { data: { token, url, expiresIn: QR_VERIFY_TIMEOUT_S } };
  }, {
    body: qrGenerateSchema,
    response: {
      200: withData(t.Object({
        token: t.String(),
        url: t.String(),
        expiresIn: t.Number(),
      })),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: { summary: buildRouteSummary("Generate a launcher login QR") },
  })
  .get("/qr/status", async ({ query: { token } }) => {
    const state = await loginQR.getStatus(token);

    if (!state || state.client !== "launcher") {
      return { data: { status: "expired" as const } };
    }

    const status = state.status === "pending" || state.status === "verified" ? state.status : "expired";
    return { data: { status } };
  }, {
    query: qrTokenSchema,
    response: { 200: withData(qrStatusPayload) },
    detail: { summary: buildRouteSummary("Check a launcher login QR") },
  })
  .post("/qr/claim", async ({ query: { token }, request, ip, status }) => {
    const state = await loginQR.getStatus(token);
    if (!state || state.client !== "launcher") {
      return status(400, wrapError("LOGIN_NOT_VERIFIED"));
    }

    const data = await loginQR.getData(token).catch(() => null);
    if (!data || data.status !== "verified" || !data.verifiedBy) {
      return status(400, wrapError("LOGIN_NOT_VERIFIED"));
    }

    const identity = await auth.getUserIdentity(data.verifiedBy);
    if (!identity) return status(400, wrapError("LOGIN_NOT_VERIFIED"));

    await sessionService.deleteByClient(identity.nickname, "launcher");

    const { token: sessionToken, expires_at } = await sessionService.create({
      nickname: identity.nickname,
      ip: data.ip || ip,
      client: "launcher",
      userAgentStr: data.ua,
    });

    await loginQR.afterCreateSession({ qrToken: token });

    const avatar = publicAvatar(request, await skinsService.player.getAvatar(identity.nickname));

    return {
      data: {
        nickname: identity.nickname,
        uuid: identity.uuid,
        avatar,
        token: sessionToken,
        expires_at,
      },
    };
  }, {
    query: qrTokenSchema,
    response: {
      200: withData(loginPayloadSchema),
      400: withError(t.UnionEnum(["LOGIN_NOT_VERIFIED"])),
    },
    detail: { summary: buildRouteSummary("Claim a confirmed launcher login QR") },
  })
  .post("/qr/cancel", async ({ query: { token } }) => {
    const state = await loginQR.getStatus(token);
    if (state?.client === "launcher") await loginQR.discard(token);
    return { data: "OK" as const };
  }, {
    query: qrTokenSchema,
    response: { 200: withData(t.Literal("OK")) },
    detail: { summary: buildRouteSummary("Cancel a launcher login QR") },
  });


const launcherSessionsPayloadSchema = t.Object({
  current: t.String(),
  sessions: sessionsParsedPayloadSchema,
});

const reauthRoute = new Elysia()
  .use(ipPlugin())
  .use(defineRequiredClientUser())
  .post("/reauth", async ({ session, nickname, body, status, ip, headers }) => {
    const payload = await auth.getSessionPayload(session);

    if (!payload || payload.client !== "launcher") {
      return status(401, wrapError("LAUNCHER_SESSION_REQUIRED"));
    }

    if (!(await allowRequest("client-reauth:nick", nickname.toLowerCase(), LIMITS.clientLoginNickname.limit, LIMITS.clientLoginNickname.window))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const targets = reauthThrottle(ip, nickname);
    if ((await getThrottleRetryAfter(targets)) > 0) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const userAgent = headers["user-agent"] ?? null;
    const account = await auth.getAccount(nickname);
    if (!account || !(await Bun.password.verify(body.password, account.hash))) {
      await recordAuthFailure({
        event: "reauth_failed",
        nickname,
        accountId: account?.id ?? null,
        ip,
        userAgent,
        targets,
        lockoutContext: "launcher reauth",
        metadata: { client: "launcher", reason: "invalid_password" },
      });
      return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    if (await isTwoFactorEnabled(nickname)) {
      const code = body.code?.trim() ?? "";
      if (!code) return status(400, wrapError("TWO_FACTOR_REQUIRED"));

      const verified = await verifySecondFactor(nickname, code);
      if (!verified.ok) {
        await recordAuthFailure({
          event: "reauth_failed",
          nickname: account.nickname,
          accountId: account.id,
          ip,
          userAgent,
          targets,
          lockoutContext: "launcher reauth",
          metadata: { client: "launcher", reason: "two_factor_invalid" },
        });
        return status(400, wrapError("TWO_FACTOR_INVALID"));
      }
    }

    await clearThrottle(targets);
    const result = await createReauthToken({ nickname, sessionToken: session });
    return { data: result };
  }, {
    body: t.Object({
      password: t.String({ minLength: 1, maxLength: 72 }),
      code: t.Optional(t.String({ maxLength: 64 })),
    }),
    response: {
      200: withData(t.Object({
        token: t.String(),
        expiresAt: t.Number(),
      })),
      400: withError(t.UnionEnum([
        "PASSWORD_OR_LOGIN_INCORRECT",
        "TWO_FACTOR_REQUIRED",
        "TWO_FACTOR_INVALID",
      ])),
      401: withError(t.UnionEnum(["LAUNCHER_SESSION_REQUIRED"])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: { summary: buildRouteSummary("Re-authenticate a launcher session") },
  });

const launcherSessionsRoute = new Elysia()
  .use(defineRequiredClientUser())
  .get("/sessions", async ({ session, nickname }) => {
    const sessions = await sessionList.get(nickname);
    return { data: { current: sessionId(session), sessions } };
  }, {
    response: { 200: withData(launcherSessionsPayloadSchema) },
    detail: { summary: buildRouteSummary("List account sessions for the launcher") },
  })
  .delete("/sessions/all", async ({ session, nickname, headers, status }) => {
    if (!(await isReauthValid({ token: headers[REAUTH_HEADER], nickname, sessionToken: session }))) {
      return status(403, wrapError("REAUTH_REQUIRED"));
    }

    const removed = await sessionList.delete({ nickname, sessionToken: session, skipAgeCheck: true });
    return { data: { removed } };
  }, {
    response: {
      200: withData(t.Object({ removed: t.Number() })),
      403: withError(t.UnionEnum(["REAUTH_REQUIRED"])),
    },
    detail: { summary: buildRouteSummary("Revoke other account sessions for the launcher") },
  })
  .delete("/sessions/:id", async ({ session, nickname, headers, params: { id }, status }) => {
    if (!(await isReauthValid({ token: headers[REAUTH_HEADER], nickname, sessionToken: session }))) {
      return status(403, wrapError("REAUTH_REQUIRED"));
    }

    try {
      const removed = await sessionList.deleteById({
        nickname,
        targetId: id,
        sessionToken: session,
        skipAgeCheck: true,
      });

      if (!removed) return status(404, wrapError("SESSION_NOT_FOUND"));
      return { data: "OK" as const };
    } catch (error) {
      const code = error instanceof Error ? error.message : "UNKNOWN";
      if (code === "CANNOT_DELETE_CURRENT") return status(400, wrapError(code));
      return status(500, wrapError("UNKNOWN"));
    }
  }, {
    params: t.Object({ id: t.String({ minLength: 16, maxLength: 128 }) }),
    response: {
      200: withData(t.Literal("OK")),
      400: withError(t.UnionEnum(["CANNOT_DELETE_CURRENT"])),
      403: withError(t.UnionEnum(["REAUTH_REQUIRED"])),
      404: withError(t.UnionEnum(["SESSION_NOT_FOUND"])),
      500: withError(t.UnionEnum(["UNKNOWN"])),
    },
    detail: { summary: buildRouteSummary("Revoke an account session for the launcher") },
  });

/**
 * Launcher-facing auth endpoints.
 *
 * Browsers get the session as a cookie from `/auth/login/basic`; the launcher
 * has no cookie jar, so it receives the raw token in JSON and sends it back as
 * `Authorization: Bearer <token>`.
 */
export const clientAuth = new Elysia()
  .group("/client", app => app
    .use(loginRoute)
    .use(loginTwoFactorRoute)
    .use(sessionRoute)
    .use(qrLoginRoute)
    .use(reauthRoute)
    .use(launcherSessionsRoute),
  );
