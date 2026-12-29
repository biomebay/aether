import Elysia, { t } from "elysia";
import { buildRouteSummary } from "#/lib/routes";
import { cookie } from "#/lib/cookies";
import { auth } from "./auth.model";
import { wrapError } from "@repo/shared/lib/helpers"
import { getClientDomain, SESSION_KEY, TRUSTED_DEVICE_COOKIE } from "#/modules/auth/cookie";
import { trustedDevice } from "./trusted-device.model";
import { botValidator, validateAuthStatus } from "#/lib/validators";
import { withData, withError } from "#/shared/schemas";
import { authSchema } from "@repo/shared/schemas/auth";
import { session, loginQR, TOKEN_ERROR_CODES, TOKEN_MSG_RECORDS, qrLogger, QR_VERIFY_TIMEOUT_S } from "./login.model";
import { ipPlugin } from "#/lib/plugins/index";
import { defineRequiredUser } from "#/lib/define";
import Bowser from "bowser";
import { natsService } from "#/shared/nats/client";
import { logger } from "@repo/shared/utils/logger";
import type { Subscription } from "@nats-io/nats-core";
import type { QREventsPayload, QREventsEvent, QRValidateTokenPayload } from "@repo/shared/types/entities/auth";
import { isProduction } from "#/shared/env";
import { allowRequest, LIMITS } from "#/shared/services/rate-limit";
import { clearThrottle, getThrottleRetryAfter, loginThrottle } from "#/shared/services/auth-throttle";
import { recordAuthFailure } from "./auth-failure";
import { recordAuthEvent } from "./auth-events.model";
import { nanoid } from "nanoid";
import {
	consumeTwoFactorChallenge,
	createTwoFactorChallenge,
	isTwoFactorEnabled,
} from "./two-factor.model";

const loginSchema = authSchema;

const withPassword = new Elysia()
  .use(botValidator())
  .use(validateAuthStatus())
  .resolve(({ headers }) => ({ ua: headers["user-agent"] }))
  .post("/basic", async ({ status, body: { nickname, password }, ip, ua: userAgentStr, ...ctx }) => {
    if (!(await allowRequest("web-login:ip", ip, LIMITS.webLoginIp.limit, LIMITS.webLoginIp.window))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const targets = loginThrottle(ip, nickname);
    if ((await getThrottleRetryAfter(targets)) > 0) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const account = await auth.getAccount(nickname);
    const failLogin = async (reason: "unknown_account" | "invalid_password", accountId: number | null) => {
      await recordAuthFailure({
        event: "login_failed",
        nickname,
        accountId,
        ip,
        userAgent: userAgentStr ?? null,
        targets,
        lockoutContext: "web login",
        metadata: { client: "web", reason },
      });
    };

    // Unknown account and wrong password answer the same code; the dummy verify
    // keeps the timing similar so the response cannot enumerate nicknames.
    if (!account) {
      await Bun.password.verify(password, "$2b$10$1Pk3Hp5dHx0B45pPvSlDyu9FNpFN2U84l8LYcdkcVr/oZRtRg/05K").catch(() => false);
      await failLogin("unknown_account", null);

      throw status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    const passIsValid = await Bun.password.verify(password, account.hash);
    if (!passIsValid) {
      await failLogin("invalid_password", account.id);
      throw status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    await clearThrottle(targets);

    if (await isTwoFactorEnabled(account.nickname)) {
      const trusted = await trustedDevice.verify({
        nickname: account.nickname,
        token: ctx.cookie[TRUSTED_DEVICE_COOKIE]?.value as string | undefined,
        client: "web",
      });

      if (!trusted) {
        const challenge = await createTwoFactorChallenge({
          nickname: account.nickname,
          ip,
          ua: userAgentStr ?? "",
          client: "web",
        });

        await recordAuthEvent({
          nickname: account.nickname,
          accountId: account.id,
          event: "login_challenge",
          result: "success",
          ip,
          userAgent: userAgentStr ?? null,
          metadata: { client: "web", twoFactor: true },
        });

        return { data: { requires_2fa: true as const, challenge } };
      }
    }

    const { expires_at: expires, token } = await session.create({
      nickname: account.nickname,
      userAgentStr,
      ip,
    });

    cookie.set({
      cookies: ctx.cookie,
      key: SESSION_KEY,
      expires,
      value: token,
      domain: getClientDomain(),
    })

    return { data: { nickname: account.nickname, uuid: account.uuid } };
  }, {
    body: loginSchema,
    response: {
      200: withData(
        t.Union([
          t.Object({
            nickname: t.String(),
            uuid: t.String(),
          }),
          t.Object({
            requires_2fa: t.Literal(true),
            challenge: t.String(),
          }),
        ]),
      ),
      400: withError(
        t.UnionEnum([
          "NOT_EXISTS",
          "PASSWORD_OR_LOGIN_INCORRECT",
          "TOKEN_IS_NOT_PROVIDED",
          "TOKEN_NOT_FOUND",
          "CAP_UNAVAILABLE",
        ]),
      ),
      404: withError(),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: {
      summary: buildRouteSummary("Login"),
    },
  });

const withTwoFactor = new Elysia()
  .use(ipPlugin())
  .use(validateAuthStatus())
  .resolve(({ headers }) => ({ ua: headers["user-agent"] }))
  .post("/2fa", async ({ status, body: { challenge, code, remember_device }, ip, ua: userAgentStr, ...ctx }) => {
    if (!(await allowRequest("2fa-verify:ip", ip, 10, 5 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const context = await consumeTwoFactorChallenge(challenge, code, "web");

    if (!context || context.client !== "web") {
      return status(400, wrapError("TWO_FACTOR_INVALID"));
    }

    const identity = await auth.getUserIdentity(context.nickname);
    if (!identity) return status(400, wrapError("TWO_FACTOR_INVALID"));

    const { expires_at: expires, token } = await session.create({
      nickname: identity.nickname,
      userAgentStr: context.ua || userAgentStr,
      ip: context.ip || ip,
    });

    cookie.set({
      cookies: ctx.cookie,
      key: SESSION_KEY,
      expires,
      value: token,
      domain: getClientDomain(),
    });

    if (remember_device) {
      const device = await trustedDevice.create({
        nickname: identity.nickname,
        client: "web",
        ip: context.ip || ip,
        userAgent: context.ua || userAgentStr,
      });

      if (device) {
        cookie.set({
          cookies: ctx.cookie,
          key: TRUSTED_DEVICE_COOKIE,
          expires: device.expiresAt,
          value: device.token,
          domain: getClientDomain(),
        });
      }
    } else if (ctx.cookie[TRUSTED_DEVICE_COOKIE]?.value) {
      cookie.unset({
        cookies: ctx.cookie,
        key: TRUSTED_DEVICE_COOKIE,
        domain: getClientDomain(),
      });
    }

    return { data: { nickname: identity.nickname, uuid: identity.uuid } };
  }, {
    body: t.Object({
      challenge: t.String({ minLength: 16, maxLength: 128 }),
      code: t.String({ minLength: 6, maxLength: 20 }),
      remember_device: t.Optional(t.Boolean()),
    }),
    response: {
      200: withData(t.Object({ nickname: t.String(), uuid: t.String() })),
      400: withError(t.UnionEnum(["TWO_FACTOR_INVALID"])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: {
      summary: buildRouteSummary("Complete two-factor login"),
    },
  });

const tokenSchema = t.Object({
  token: t.String(),
});

const visitorSchema = t.Object({
  visitorId: t.String(),
});

const timers = new Map<string, ReturnType<typeof setInterval>>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const subs = new Map<string, Subscription>();

export const withQR = new Elysia()
  .use(ipPlugin())
  .resolve(({ headers }) => ({ ua: headers["user-agent"] }))
  .post("/generate", async ({ ip, ua: userAgentStr, status, body: { visitorId } }) => {
    if (!userAgentStr || !ip) throw status(403, wrapError("INVALID_REQUEST"));

    const result = await loginQR.generate({
      ip,
      visitorId,
      userAgentStr,
    });

    return { data: result };
  }, {
    parse: "json",
    body: visitorSchema,
    response: {
      200: withData(
        t.Object({
          token: t.String(),
        }),
      ),
      403: withError(t.UnionEnum(["INVALID_REQUEST"])),
    },
    detail: {
      summary: buildRouteSummary("Generate QR code"),
    },
  })
  .ws("/events", {
    query: tokenSchema,
    async open({ id: wsId, data: { query: { token }, }, ...ws }) {
      const isExists = await loginQR.checkQRTokenExistence(token);
      if (!isExists) {
        return ws.close(1008, TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]);
      }

      const intervalId = setInterval(() => ws.ping(), 30000);
      timers.set(wsId, intervalId);

      // Redis keyspace notifications are an optimisation, not a requirement:
      // this timer still closes the socket when the token expires silently.
      const expiryTimer = setTimeout(() => {
        ws.send(JSON.stringify({ event: "expired" } satisfies QREventsPayload));
        ws.close(1000);
      }, QR_VERIFY_TIMEOUT_S * 1000);
      expiryTimers.set(wsId, expiryTimer);

      const nc = natsService.getInstance();
      const subject = loginQR.getQRSubject(token);

      const sub = nc.subscribe(subject, {
        callback: (err, msg) => {
          if (err) {
            logger.error("NATS callback error:", err);
            return;
          }

          const event = msg.subject.split(".")[2] as QREventsEvent;
          if (!event) return;

          const pd: QREventsPayload = {
            event,
          };

          ws.send(JSON.stringify(pd));

          if (event !== "connected") {
            const expiry = expiryTimers.get(wsId);
            if (expiry) clearTimeout(expiry);
            expiryTimers.delete(wsId);
            ws.close(1000);
          }
        },
      });

      subs.set(wsId, sub);

      const pd: QREventsPayload = {
        event: "connected",
      };

      ws.send(JSON.stringify(pd));
    },
    async close({ id: wsId, data: { query: { token }, }, }, code, reason) {
      clearInterval(timers.get(wsId));
      timers.delete(wsId);

      const expiry = expiryTimers.get(wsId);
      if (expiry) clearTimeout(expiry);
      expiryTimers.delete(wsId);

      const sub = subs.get(wsId);

      if (sub) {
        sub.unsubscribe();
        subs.delete(wsId);
      }

      await loginQR.deleteToken(token);

      if (!isProduction) {
        qrLogger.info(`Client closed. Code: ${code}; Reason: ${reason}`);
      }
    },
    detail: {
      summary: buildRouteSummary("Login via QR code"),
    },
  })
  .group("", app => app
    .use(defineRequiredUser())
    .post("/confirm", async ({ nickname, query: { token }, status }) => {
      const isExists = await loginQR.checkQRTokenExistence(token);
      if (!isExists) {
        throw status(400, wrapError(TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]));
      }

      await loginQR.confirm({ token, nickname });

      return { data: "OK" };
    }, {
      query: tokenSchema,
      response: {
        200: withData(t.Literal("OK")),
        400: withError(t.UnionEnum([TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]])),
      },
      detail: {
        summary: buildRouteSummary("Confirm QR code"),
      },
    })
    .post("/decline", async ({ query: { token }, status }) => {
      const isExists = await loginQR.checkQRTokenExistence(token);
      if (!isExists) {
        throw status(400, wrapError(TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]));
      }

      await loginQR.decline({ token });

      return { data: "OK" };
    }, {
      query: tokenSchema,
      response: {
        200: withData(t.Literal("OK")),
        400: withError(t.UnionEnum([TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]])),
      },
      detail: {
        summary: buildRouteSummary("Decline QR code"),
      },
    },)
    .get("/callback", async ({ query: { e, token }, status }) => {
      const CALLBACK_EVENTS: Record<typeof e, () => Promise<{ token: string }>> = {
        verify: async () => {
          const isExists = await loginQR.checkQRTokenExistence(token);
          if (!isExists) {
            throw status(400, wrapError(TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]));
          }

          return { token };
        },
      };

      const event = CALLBACK_EVENTS[e];
      const data = await event?.();

      return { data };
    }, {
      query: t.Composite([
        tokenSchema,
        t.Object({
          e: t.UnionEnum(["verify"]),
        }),
      ]),
      response: {
        200: withData(t.String()),
        400: withError(t.UnionEnum([TOKEN_MSG_RECORDS[TOKEN_ERROR_CODES.TOKEN_EXPIRED]])),
      },
      detail: {
        summary: buildRouteSummary("Callback"),
      },
    },
    ))
  .post("/create", async ({ query: { token: qrToken }, status, ...ctx }) => {
    const { vId, ua, ip, verifiedBy, client } = await loginQR.getData(qrToken);

    if (!verifiedBy || client === "launcher") {
      throw status(400, wrapError("LOGIN_NOT_VERIFIED"));
    }

    const { expires_at: expires, token: sessionToken } = await session.create({
      userAgentStr: ua,
      ip,
      nickname: verifiedBy,
    });

    await loginQR.afterCreateSession({ qrToken });

    cookie.set({
      cookies: ctx.cookie,
      key: SESSION_KEY,
      expires,
      value: sessionToken,
      domain: getClientDomain(),
    })

    const data = { nickname: verifiedBy };
    return { data };
  }, {
    query: tokenSchema,
    response: {
      200: withData(
        t.Object({
          nickname: t.String(),
        }),
      ),
      400: withError(t.UnionEnum(["LOGIN_NOT_VERIFIED"])),
      500: withError(),
    },
    detail: {
      summary: buildRouteSummary("Create session"),
    },
  })
  .get("/validate", async ({ query: { token } }) => {
    const isExists = await loginQR.checkQRTokenExistence(token);
    if (!isExists) return { data: false };

    const pd = await loginQR.getData(token);
    const parsedUA = Bowser.parse(pd.ua);

    const geo = {
      city: "Unknown",
      country: "Unknown",
    };

    const data: QRValidateTokenPayload = {
      browser: pd.client === "launcher" ? "Biomebay Launcher" : parsedUA.browser.name ?? "Unknown",
      geo: {
        city: geo.city,
        country: geo.country,
      },
      timestampz: pd.timestampz,
    };

    return { data };
  }, {
    query: tokenSchema,
    response: {
      200: withData(
        t.Union([
          t.Object({
            browser: t.String(),
            geo: t.Object({
              city: t.String(),
              country: t.String(),
            }),
            timestampz: t.Union([t.String(), t.Date()]),
          }),
          t.Boolean(),
        ]),
      ),
      500: withError(),
    },
    detail: {
      summary: buildRouteSummary("Validate QR code"),
    },
  });

export const withGame = new Elysia()
  .resolve(({ headers }) => ({ ua: headers["user-agent"] }))
  .post("/generate", async ({ ua, status, body: { visitorId } }) => {
    if (!ua) throw status(403, wrapError("INCORRECT_REQUEST"));

    const code = nanoid(6);

    return {
      data: {
        code: code,
      },
    };
  }, {
    parse: "json",
    body: visitorSchema,
    response: {
      200: withData(
        t.Object({
          code: t.String(),
        }),
      ),
      403: withError(t.UnionEnum(["INCORRECT_REQUEST"])),
    },
    detail: {
      summary: buildRouteSummary("Generate game code"),
    },
  });

export const login = new Elysia()
  .group("/login", app => app
    .use(withPassword)
    .use(withTwoFactor)
    .group("/qr", app => app
      .use(withQR))
    .group("/game", app => app
      .use(withGame)),
  );
