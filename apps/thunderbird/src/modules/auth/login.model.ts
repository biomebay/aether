import { isProduction } from "#/shared/env";
import { natsService } from "#/shared/nats/client";
import { SUBJECTS } from "#/shared/nats/subjects";
import dayjs from "dayjs";
import { authLogger, auth } from "./auth.model";
import { invariant, safeJsonParse } from "@repo/shared/utils";
import Bowser from "bowser";
import { redisService } from "#/shared/redis/client";
import { encodeBase32LowerCaseNoPadding } from "@oslojs/encoding";
import { nanoid } from "nanoid";
import type { QREventsEvent, QRGeneratePayload } from "@repo/shared/types/entities/auth";
import { type Static, t, type Context } from "elysia";
import { getClientDomain, SESSION_KEY } from "#/modules/auth/cookie";
import { DateTime } from "#/helpers/typebox";
import { cookie } from "#/lib/cookies";
import {
	displayBrowser,
	displayOs,
	displayPlatform,
	recordLoginEvent,
} from "./login-events.model";

export const loginLogger = authLogger.child({ name: "login" });
export const qrLogger = loginLogger.child({ name: "qr" });

type CreateSession = {
  nickname: string;
  userAgentStr?: string;
  ip: string;
  client?: "web" | "launcher";
};

type CreateSessionPayload = {
  expires_at: Date;
  token: string;
};

export const sessionPayloadSchema = t.Object({
  nickname: t.String(),
  created_at: DateTime,
  last_seen: t.Optional(DateTime),
  new_device: t.Optional(t.Boolean()),
  ip: t.String(),
  browser: t.String(),
  platform: t.String(),
  os: t.String(),
  client: t.Optional(t.UnionEnum(["web", "launcher"])),
});

export const sessionsPayloadSchema = t.Array(sessionPayloadSchema);

export const sessionParsedPayloadSchema = t.Composite([
  t.Pick(sessionPayloadSchema, ["nickname", "ip", "created_at"]),
  t.Object({
    /** Opaque per-session id (sha256 of the token), safe to show and to put in a URL. */
    id: t.String(),
    last_seen: DateTime,
    new_device: t.Boolean(),
    browser: t.Object({
      name: t.String(),
      version: t.String(),
    }),
    os: t.Object({
      name: t.Optional(t.String()),
      versionName: t.Optional(t.String()),
    }),
    platform: t.Object({
      type: t.Optional(t.String()),
    }),
  }),
]);
export const sessionsParsedPayloadSchema = t.Array(sessionParsedPayloadSchema);

export type UserSessionPayload = Static<typeof sessionPayloadSchema>;
export type UserSessionParsedPayload = Static<typeof sessionParsedPayloadSchema>;

const SESSION_EXPIRE_S = 60 * 60 * 24 * 30; // 30 days
const SESSION_EXPIRE_MS = SESSION_EXPIRE_S * 1000;
const MIN_SESSION_EXPIRE_S = SESSION_EXPIRE_S / 2; // 15 days
const MIN_SESSION_EXPIRE_MS = MIN_SESSION_EXPIRE_S * 1000;
const SESSIONS_LENGTH_LIMIT = 15; // 15 sessions per user
/** Deleting sessions (one or all) requires the acting session to be this old. */
const SESSION_MANAGE_MIN_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Session JSON is written at most once per five minutes for `last_seen`. */
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

/** Stable opaque id for a session token; the raw token never leaves the cookie. */
export const sessionId = (token: string): string =>
  new Bun.CryptoHasher("sha256").update(token).digest("hex");

const IP_WHITELIST = ["127.0.0.1", "::1", "localhost"] as const;

type IterateKey = "platform" | "os" | "browser" | "ip";

function buildUA(raw: Record<IterateKey, string | object>): Record<IterateKey, string> {
  function serializeValue(value: string | object): string {
    if (!value || (typeof value === "object" && Object.keys(value).length === 0)) {
      return "unknown";
    }
    return typeof value === "string" ? value : JSON.stringify(value);
  }

  const result: Partial<Record<IterateKey, string>> = {};
  const iterateKeys = ["platform", "os", "browser", "ip"];

  for (const [key, value] of Object.entries(raw) as [IterateKey, string | object][]) {
    if (!iterateKeys.includes(key)) continue;

    if (key === "ip" && typeof value === "string" && IP_WHITELIST.includes(value as (typeof IP_WHITELIST)[number])) {
      result[key] = IP_WHITELIST[0];
      continue;
    }

    result[key] = serializeValue(value);
  }
  return result as Record<IterateKey, string>;
}

type StringifiedUserSessionParsedPayload = Pick<UserSessionParsedPayload, "nickname" | "ip" | "created_at"> & {
  last_seen?: string | Date;
  new_device?: boolean;
  browser: string;
  platform: string;
  os: string;
  client?: "web" | "launcher";
};

export const session = {
  async refreshSession(token: string) {
    const redisClient = redisService.getInstance();
    const sessionKey = auth.getSessionKey(token);

    const remainingTtlMs = await redisClient.pttl(sessionKey);
    if (remainingTtlMs < 0) return;

    if (remainingTtlMs < MIN_SESSION_EXPIRE_MS) {
      const sessionDataStr = await redisClient.get(sessionKey);
      invariant(sessionDataStr, "User is not defined");

      const sessionData = JSON.parse(sessionDataStr) as UserSessionPayload;
      const nickname = sessionData.nickname;

      // Keep `last_seen` fresh without writing on every request.
      const nowMs = Date.now();
      const lastSeenMs = sessionData.last_seen ? new Date(sessionData.last_seen).getTime() : 0;

      if (!lastSeenMs || nowMs - lastSeenMs > LAST_SEEN_THROTTLE_MS) {
        sessionData.last_seen = new Date(nowMs);
        await redisClient.set(sessionKey, JSON.stringify(sessionData), "KEEPTTL");
      }

      const userSessionsKey = sessions.getUserSessionsKey(nickname);
      const newExpiresAtTimestamp = Date.now() + SESSION_EXPIRE_MS;

      const refreshSessionResult = await redisClient
        .multi()
        .pexpireat(sessionKey, newExpiresAtTimestamp)
        .pexpireat(userSessionsKey, newExpiresAtTimestamp)
        .exec();

      invariant(refreshSessionResult, "Transaction failed");

      refreshSessionResult.forEach(([error, result]) => {
        if (!isProduction) {
          loginLogger.log("refreshSessionResult", { error, result });
        }

        if (error) {
          throw error;
        }
      });

      return {
        nickname,
        expires_at: new Date(newExpiresAtTimestamp),
      };
    }
  },
  async getIsExistsSession(token: string): Promise<boolean> {
    const result = await auth.getUserNickname(token);
    return Boolean(result);
  },
  async updateSession(token: string | null, cookies: Context["cookie"]): Promise<{ nickname: string } | null> {
    if (!token) return null;

    const redisClient = redisService.getInstance();
    const sessionKey = auth.getSessionKey(token);

    // Read the payload and TTL in one Redis round-trip. The global session
    // derive caches the nickname for route guards.
    const result = await redisClient.multi().get(sessionKey).pttl(sessionKey).exec();
    if (!result) return null;

    const [getError, raw] = result[0] ?? [];
    const [ttlError, ttl] = result[1] ?? [];

    if (getError || ttlError || typeof raw !== "string" || typeof ttl !== "number" || ttl < 0) return null;

    const parsed = safeJsonParse<UserSessionPayload>(raw);
    if (!parsed.ok || !auth.isSessionFresh(parsed.value)) return null;

    const { nickname } = parsed.value;

    const nowMs = Date.now();
    const lastSeenMs = parsed.value.last_seen ? new Date(parsed.value.last_seen).getTime() : 0;

    if (!lastSeenMs || nowMs - lastSeenMs > LAST_SEEN_THROTTLE_MS) {
      parsed.value.last_seen = new Date(nowMs);
      await redisClient.set(sessionKey, JSON.stringify(parsed.value), "KEEPTTL");
    }

    if (ttl < MIN_SESSION_EXPIRE_MS) {
      const userSessionsKey = sessions.getUserSessionsKey(nickname);
      const newExpiresAtTimestamp = Date.now() + SESSION_EXPIRE_MS;

      const refreshSessionResult = await redisClient
        .multi()
        .pexpireat(sessionKey, newExpiresAtTimestamp)
        .pexpireat(userSessionsKey, newExpiresAtTimestamp)
        .exec();

      invariant(refreshSessionResult, "Transaction failed");

      refreshSessionResult.forEach(([error, value]) => {
        if (!isProduction) {
          loginLogger.log("refreshSessionResult", { error, result: value });
        }

        if (error) throw error;
      });

      cookie.set({
        cookies,
        domain: getClientDomain(),
        expires: new Date(newExpiresAtTimestamp),
        value: token,
        key: SESSION_KEY,
      });
    }

    return { nickname };
  },
  generateSessionToken(): string {
    const bytes = new Uint8Array(20);
    crypto.getRandomValues(bytes);
    return encodeBase32LowerCaseNoPadding(bytes);
  },
  _afterLoginEvents({ nickname }: { nickname: string }) {
    // Publishing is best effort: a NATS hiccup must not fail the login.
    try {
      natsService
        .getInstance()
        .publish(SUBJECTS.EVENTS.AUTHORIZATION.LOGIN, JSON.stringify({ created_at: dayjs().toDate(), nickname }));
    } catch (error) {
      loginLogger.warn(`failed to publish login event for ${nickname}: ${String(error)}`);
    }
  },
  async create({ userAgentStr, ip, nickname, client = "web" }: CreateSession): Promise<CreateSessionPayload> {
    const redisClient = redisService.getInstance();

    const userSessionsKey = sessions.getUserSessionsKey(nickname);
    const currSessionsCount = await redisClient.zcard(userSessionsKey);

    if (currSessionsCount >= SESSIONS_LENGTH_LIMIT) {
      const oldestSessions = await redisClient.zrange(userSessionsKey, 0, 0);

      if (oldestSessions.length > 0) {
        const oldestToken = oldestSessions[0];
        const userSessionKey = auth.getSessionKey(oldestToken);

        const removalPipeline = redisClient
          .multi()
          .zrem(userSessionsKey, oldestToken)
          .del(userSessionKey);

        await removalPipeline.exec();
      }
    }

    // Launcher requests have no User-Agent by default; Bowser throws on an empty string.
    const ua = (userAgentStr?.trim()
      ? Bowser.parse(userAgentStr)
      : { browser: {}, engine: {}, os: {}, platform: {} }) as ReturnType<typeof Bowser.parse>;
    const { browser, engine, os, platform } = ua;
    const infoUpdated = { browser, engine, os, platform, ip };
    const processedUA = buildUA(infoUpdated);

    let newDevice = false;

    try {
      newDevice = await recordLoginEvent({
        nickname,
        ip,
        browser: displayBrowser(browser),
        os: displayOs(os),
        platform: displayPlatform(platform),
        client,
        userAgent: userAgentStr ?? null,
      });
    } catch (error) {
      // A login must not fail because the history table is unavailable.
      loginLogger.warn(`failed to record login history for ${nickname}: ${String(error)}`);
    }

    const now = dayjs().toDate();
    const payload: UserSessionPayload = {
      nickname,
      created_at: now,
      last_seen: now,
      new_device: newDevice,
      client,
      ...processedUA,
    };

    const token = this.generateSessionToken();
    const newSessionKey = auth.getSessionKey(token);

    const createUserSessionResult = await redisClient
      .multi()
      .set(newSessionKey, JSON.stringify(payload), "EX", SESSION_EXPIRE_S)
      .zadd(userSessionsKey, Date.now(), token)
      .expire(userSessionsKey, SESSION_EXPIRE_S)
      .exec();

    invariant(createUserSessionResult, "Transaction failed");

    createUserSessionResult.forEach(([error, result]) => {
      if (!isProduction) {
        loginLogger.debug(`createUserSessionResult`, { error, result });
      }

      if (error) {
        throw error;
      }
    });

    const expires_at = new Date(Date.now() + SESSION_EXPIRE_MS);

    if (isProduction) {
      this._afterLoginEvents({ nickname });
    }

    if (!isProduction) {
      loginLogger.debug(`Session created for ${nickname} ${expires_at.getDate()}`);
    }

    return { token, expires_at };
  },
  async delete(sessionToken: string): Promise<void> {
    const redisClient = redisService.getInstance();
    const sessionKey = auth.getSessionKey(sessionToken);

    const sessionDataStr = await redisClient.get(sessionKey);
    invariant(sessionDataStr, "User is not defined");

    const sessionData = JSON.parse(sessionDataStr) as UserSessionPayload;
    const nickname = sessionData.nickname;

    const userSessionsKey = sessions.getUserSessionsKey(nickname);

    const deleteSessionResult = await redisClient
      .multi()
      .del(sessionKey)
      .zrem(userSessionsKey, sessionToken)
      .exec();

    invariant(deleteSessionResult, "Transaction failed");

    deleteSessionResult.forEach(([error, result]) => {
      if (!isProduction) {
        loginLogger.debug(`deleteSessionResult`, { error, result });
      }

      if (error) {
        throw error;
      }
    });

    if (!isProduction) {
      loginLogger.debug(`Session deleted for ${nickname}`);
    }
  },
  async deleteByClient(nickname: string, client: "web" | "launcher"): Promise<number> {
    const redisClient = redisService.getInstance();
    const userSessionsKey = sessions.getUserSessionsKey(nickname);

    const tokens = await redisClient.zrange(userSessionsKey, 0, -1);
    if (tokens.length === 0) return 0;

    const sessionKeys = tokens.map(token => auth.getSessionKey(token));
    const rows = await redisClient.mget(sessionKeys);

    const pipeline = redisClient.multi();
    let removed = 0;

    rows.forEach((raw, index) => {
      if (!raw) return;

      const parsed = safeJsonParse<UserSessionPayload>(raw);
      if (!parsed.ok) return;
      if (parsed.value.client !== client) return;

      pipeline.del(sessionKeys[index]);
      pipeline.zrem(userSessionsKey, tokens[index]);
      removed += 1;
    });

    if (removed > 0) {
      const result = await pipeline.exec();
      invariant(result, "Transaction failed");

      result.forEach(([error]) => {
        if (error) throw error;
      });
    }

    return removed;
  },
  /** Removes every launcher/web session of the account (password change, signout all). */
  async deleteAll(nickname: string): Promise<number> {
    const redisClient = redisService.getInstance();
    const userSessionsKey = sessions.getUserSessionsKey(nickname);

    const tokens = await redisClient.zrange(userSessionsKey, 0, -1);
    if (tokens.length === 0) return 0;

    const pipeline = redisClient.multi();

    tokens.forEach((token) => {
      pipeline.del(auth.getSessionKey(token));
    });
    pipeline.del(userSessionsKey);

    const result = await pipeline.exec();
    invariant(result, "Transaction failed");

    result.forEach(([error]) => {
      if (error) throw error;
    });

    if (!isProduction) {
      loginLogger.debug(`Deleted ${tokens.length} session(s) for ${nickname}`);
    }

    return tokens.length;
  },
  async get({
    nickname,
    sessionToken,
  }: {
    nickname: string;
    sessionToken: string;
  }): Promise<UserSessionParsedPayload | null> {
    const redisClient = redisService.getInstance();

    const sessionsKey = sessions.getUserSessionsKey(nickname);

    const dataKeysStr = await redisClient.zrange(sessionsKey, 0, -1);
    if (dataKeysStr.length === 0) return null;

    const sessionKey = auth.getSessionKey(sessionToken);
    const dataRowStr = await redisClient.get(sessionKey);
    if (!dataRowStr) return null;

    const dataRow = safeJsonParse<StringifiedUserSessionParsedPayload>(dataRowStr);
    if (dataRow.ok === false) {
      throw dataRow.error;
    }

    return {
      ...dataRow.value,
      id: sessionId(sessionToken),
      browser: parseBrowser(dataRow.value.browser),
      platform: parsePlatform(dataRow.value.platform),
      os: parseOs(dataRow.value.os),
      created_at: dayjs(dataRow.value.created_at).toDate(),
      last_seen: dayjs(dataRow.value.last_seen ?? dataRow.value.created_at).toDate(),
      new_device: dataRow.value.new_device ?? false,
    };
  },
};

async function getSessionsRows(tokens: string[]): Promise<UserSessionParsedPayload[]> {
  if (tokens.length === 0) return [];

  const redisClient = redisService.getInstance();
  const sessionsKeys = tokens.map((token) => auth.getSessionKey(token));

  // `mget` keeps the order, so a null row still maps to its token.
  const dataRowsStr = await redisClient.mget(sessionsKeys);
  const result: UserSessionParsedPayload[] = [];

  dataRowsStr.forEach((raw, index) => {
    if (!raw) return;

    const dataRow = safeJsonParse<StringifiedUserSessionParsedPayload>(raw);
    if (dataRow.ok === false) {
      throw dataRow.error;
    }

    result.push({
      ...dataRow.value,
      id: sessionId(tokens[index]),
      browser: parseBrowser(dataRow.value.browser),
      platform: parsePlatform(dataRow.value.platform),
      os: parseOs(dataRow.value.os),
      created_at: dayjs(dataRow.value.created_at).toDate(),
      last_seen: dayjs(dataRow.value.last_seen ?? dataRow.value.created_at).toDate(),
      new_device: dataRow.value.new_device ?? false,
    });
  });

  return result;
}

/**
 * Sessions created without a user agent (launcher) store the string "unknown"
 * for browser/os/platform instead of JSON. Parsing must never turn a session
 * list into a 500.
 */
function parseStoredObject(raw: string): Record<string, unknown> {
  const parsed = safeJsonParse<Record<string, unknown>>(raw);

  return parsed.ok && parsed.value && typeof parsed.value === "object" ? parsed.value : {};
}

function parseBrowser(raw: string) {
  const value = parseStoredObject(raw);

  return {
    name: typeof value.name === "string" ? value.name : "unknown",
    version: typeof value.version === "string" ? value.version : "unknown",
  };
}

function parseOs(raw: string) {
  const value = parseStoredObject(raw);

  return {
    name: typeof value.name === "string" ? value.name : undefined,
    versionName: typeof value.versionName === "string" ? value.versionName : undefined,
  };
}

function parsePlatform(raw: string) {
  const value = parseStoredObject(raw);

  return {
    type: typeof value.type === "string" ? value.type : undefined,
  };
}

export const sessions = {
  getUserSessionsKey: (nickname: string) => `user_sessions:${nickname}`,
  async get(nickname: string): Promise<UserSessionParsedPayload[]> {
    const redisClient = redisService.getInstance();

    const sessionsListKey = this.getUserSessionsKey(nickname);

    const sessionsStrArr: string[] = await redisClient.zrange(sessionsListKey, 0, -1);
    if (sessionsStrArr.length === 0) return [];

    const dataRows = await getSessionsRows(sessionsStrArr);
    return dataRows;
  },
  /** Deletes every session except the acting one; returns how many were removed. */
  async delete({ nickname, sessionToken, skipAgeCheck = false }: { nickname: string; sessionToken: string; skipAgeCheck?: boolean }): Promise<number> {
    const redisClient = redisService.getInstance();
    const sessionsListKey = sessions.getUserSessionsKey(nickname);

    if (!skipAgeCheck) await assertCanManageSessions(nickname, sessionToken);

    const allSessionTokens: string[] = await redisClient.zrange(sessionsListKey, 0, -1);
    const tokensToDelete = allSessionTokens.filter((token) => token !== sessionToken);

    if (tokensToDelete.length === 0) return 0;

    const pipeline = redisClient.multi();

    tokensToDelete.forEach((token) => {
      pipeline.del(auth.getSessionKey(token));
    });
    pipeline.zrem(sessionsListKey, ...tokensToDelete);

    const deleteResult = await pipeline.exec();

    invariant(deleteResult, "Transaction failed");

    deleteResult.forEach(([error, result]) => {
      if (!isProduction) {
        authLogger.debug("deleteAllSessionsResult", { error, result });
      }

      if (error) throw error;
    });

    return tokensToDelete.length;
  },
  /**
   * Deletes one session by its opaque id. The acting session must be old
   * enough and cannot delete itself. Returns false when the id is unknown
   * (already deleted or expired).
   */
  async deleteById({
    nickname,
    targetId,
    sessionToken,
    skipAgeCheck = false,
  }: {
    nickname: string;
    targetId: string;
    sessionToken: string;
    skipAgeCheck?: boolean;
  }): Promise<boolean> {
    const redisClient = redisService.getInstance();
    const sessionsListKey = sessions.getUserSessionsKey(nickname);

    if (!skipAgeCheck) await assertCanManageSessions(nickname, sessionToken);

    if (targetId === sessionId(sessionToken)) {
      throw new Error("CANNOT_DELETE_CURRENT");
    }

    const allSessionTokens: string[] = await redisClient.zrange(sessionsListKey, 0, -1);
    const targetToken = allSessionTokens.find((token) => sessionId(token) === targetId);

    if (!targetToken) return false;

    const deleteResult = await redisClient
      .multi()
      .del(auth.getSessionKey(targetToken))
      .zrem(sessionsListKey, targetToken)
      .exec();

    invariant(deleteResult, "Transaction failed");

    deleteResult.forEach(([error, result]) => {
      if (!isProduction) {
        authLogger.debug("deleteSessionByIdResult", { error, result });
      }

      if (error) throw error;
    });

    return true;
  },
};

/** The acting session must exist and be old enough to manage other sessions. */
async function assertCanManageSessions(nickname: string, sessionToken: string): Promise<void> {
  const redisClient = redisService.getInstance();
  const score = await redisClient.zscore(sessions.getUserSessionsKey(nickname), sessionToken);

  if (score === null) throw new Error("INSUFFICIENT_PERMISSION_BY_EXISTANCE");

  if (Date.now() - Number(score) < SESSION_MANAGE_MIN_AGE_MS) {
    throw new Error("INSUFFICIENT_PERMISSION_BY_TIME");
  }
}

export type LoginQRKeyPayload = {
  ua: string;
  vId: string;
  ip: string;
  status: "pending" | "verified" | "confirmed";
  client: "web" | "launcher";
  verifiedBy?: string;
};

export const TOKEN_ERROR_CODES = {
  TOKEN_EXPIRED: 1,
  USER_NOT_FOUND: 2,
};

export const TOKEN_MSG_RECORDS = {
  [TOKEN_ERROR_CODES.TOKEN_EXPIRED]: "Token is expired or not found",
};

type LoginQRGenerateParams = {
  visitorId: string;
  userAgentStr: string;
  ip: string;
  client?: "web" | "launcher";
};
export const QR_VERIFY_TIMEOUT_S = 120;
export const QR_CONFIRM_TIMEOUT_S = 60;

export const loginQR = {
  getQRTokenKey: (token: string) => `auth:qr:${token}`,
  getQRSubject: (token: string) => `auth.qr.*.${token}`,
  createQRSubject: (type: QREventsEvent, token: string) => `auth.qr.${type}.${token}`,
  _afterEvents(type: QREventsEvent, token: string) {
    natsService
      .getInstance()
      .publish(this.createQRSubject(type, token), JSON.stringify({ data: token }));
  },
  async generate({ visitorId, ip, userAgentStr, client = "web" }: LoginQRGenerateParams): Promise<QRGeneratePayload> {
    const token = nanoid(12);
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);

    const payload: LoginQRKeyPayload = {
      ua: userAgentStr,
      vId: visitorId,
      ip,
      status: "pending",
      client,
    };

    const createQRResult = await redisClient
      .pipeline()
      .hset(key, payload)
      .expire(key, QR_VERIFY_TIMEOUT_S)
      .exec();

    invariant(createQRResult, "Pipeline failed");

    createQRResult.forEach(([error, result]) => {
      if (!isProduction) {
        qrLogger.debug(`createQRResult`, { error, result });
      }

      if (error) {
        throw error;
      }
    });

    return { token };
  },
  async deleteToken(token: string): Promise<void> {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);
    const status = (await redisClient.hget(key, "status")) as LoginQRKeyPayload["status"];

    if (status !== "verified") {
      await redisClient.del(key);
      return;
    }
  },
  async checkQRTokenExistence(token: string): Promise<number> {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);
    return await redisClient.exists(key);
  },
  async getStatus(token: string): Promise<{ status: LoginQRKeyPayload["status"]; client: "web" | "launcher" } | null> {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);
    const status = await redisClient.hget(key, "status");
    const client = await redisClient.hget(key, "client");

    if (!status) return null;

    return {
      status: status as LoginQRKeyPayload["status"],
      client: client === "launcher" ? "launcher" : "web",
    };
  },
  async discard(token: string): Promise<void> {
    await redisService.getInstance().del(this.getQRTokenKey(token));
  },
  async confirm({ token, nickname }: { token: string; nickname: string }): Promise<void> {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);

    const currStatus = await redisClient.hget(key, "status");
    if (currStatus !== "pending") throw new Error("Invalid or expired token state");

    const updatePd: Pick<LoginQRKeyPayload, "status" | "verifiedBy"> = {
      status: "verified",
      verifiedBy: nickname,
    };

    await redisClient.hset(key, updatePd);

    this._afterEvents("verified", token);
  },
  async getData(token: string) {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);

    const data = await redisClient.hgetall(key);
    if (!data || Object.keys(data).length === 0) {
      throw new Error("Token is expired or not found")
    };

    return {
      ...(data as unknown as LoginQRKeyPayload),
      timestampz: new Date().toISOString(),
    };
  },
  async decline({ token }: { token: string }) {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(token);
    await redisClient.del(key);

    this._afterEvents("declined", token);
  },
  async afterCreateSession({ qrToken }: { qrToken: string }) {
    const redisClient = redisService.getInstance();
    const key = this.getQRTokenKey(qrToken);

    const status = await redisClient.hget(key, "status");
    if (status !== "verified") return;

    const updatePd: Partial<LoginQRKeyPayload> = {
      status: "confirmed",
    };

    const createSessionQRResult = await redisClient
      .pipeline()
      .hset(key, updatePd)
      .expire(key, QR_CONFIRM_TIMEOUT_S)
      .exec();

    invariant(createSessionQRResult, "Pipeline failed");

    createSessionQRResult.forEach(([error, result]) => {
      if (!isProduction) {
        qrLogger.debug("createSessionQRResult", { error, result });
      }

      if (error) {
        throw error;
      }
    });
  },
} as const;
