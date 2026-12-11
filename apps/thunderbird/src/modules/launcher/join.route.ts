import Elysia, { t } from "elysia";
import { createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { encodeBase32LowerCaseNoPadding } from "@oslojs/encoding";
import { wrapError } from "@repo/shared/lib/helpers";
import { auth } from "#/modules/auth/auth.model";
import { defineRequiredClientUser } from "#/lib/define";
import { ipPlugin } from "#/lib/plugins";
import { getEnv } from "#/shared/env";
import { general } from "#/shared/database/general-db";
import { redisService } from "#/shared/redis/client";
import { buildRouteSummary } from "#/lib/routes";
import { withData, withError } from "#/shared/schemas";
import { DateTime } from "#/helpers/typebox";
import { allowRequest } from "#/shared/services/rate-limit";
import { grantGameSession, hasGameSession } from "#/shared/services/game-session";
import { isBannedNickname } from "#/shared/database/roles";
import { SUBJECTS } from "@repo/shared/constants/subjects";
import { natsService } from "#/shared/nats/client";

/**
 * Tells the backends how the player got in: a launcher ticket, or a long-lived
 * launcher marker, means the assets are already installed and the server must
 * not send its resource pack again.
 */
function publishAuthMode(nickname: string, mode: "launcher" | "session"): void {
  try {
    natsService.getInstance().publish(
      SUBJECTS.PLAYER.COMPAT,
      JSON.stringify({ nickname, mode }),
    );
  } catch {
    // A failed marker only costs one extra or missing pack; never block the join.
  }
}

/**
 * Join gate: the launcher asks for a one-shot ticket right before the game
 * starts, the proxy plugin consumes it during login. The ticket rides in the
 * hostname the client connects to (`<server>.<ticket>.play.fasberry.fun`), so
 * no handshake parsing or client mod is needed.
 */
const TICKET_TTL_S = 180;
/** After a successful verify the nickname may reconnect without a new ticket. */
const RECONNECT_TTL_S = 1800;
/** Dummy bcrypt hash keeps the timing equal for unknown nicknames. */
const DUMMY_HASH = "$2b$10$1Pk3Hp5dHx0B45pPvSlDyu9FNpFN2U84l8LYcdkcVr/oZRtRg/05K";
/** RFC 4648 base32, lowercase, no padding: 32 random bytes -> 52 chars. */
const TICKET_PATTERN = /^[a-z2-7]{52}$/;
const SERVER_ID_PATTERN = /^[a-z0-9_-]{1,32}$/;
const GATE_HEADER = "x-join-gate";

type TicketPayload = {
  nickname: string;
  server: string | null;
  ip: string;
  created_at: number;
  /** Present when the ticket was issued to an enrolled device. */
  deviceId?: string;
  publicKey?: string;
};

const ticketKey = (ticket: string) => `join:ticket:${ticket}`;
const passKey = (nickname: string) => `join:pass:${nickname.toLowerCase()}`;
/** Long-lived provenance: this account joined through the project launcher. */
const LAUNCHER_TTL_S = 30 * 24 * 60 * 60;
const launcherKey = (nickname: string) => `join:launcher:${nickname.toLowerCase()}`;

async function markLauncher(nickname: string): Promise<void> {
  await redisService.getInstance().set(launcherKey(nickname), "1", "EX", LAUNCHER_TTL_S);
}

async function isLauncher(nickname: string): Promise<boolean> {
  return Boolean(await redisService.getInstance().get(launcherKey(nickname)));
}

/** GET + DEL in one round trip so a ticket cannot be used twice. */
const CONSUME_SCRIPT = `
local value = redis.call("GET", KEYS[1])
if value then redis.call("DEL", KEYS[1]) end
return value`;

/**
 * The server list flag is a pre-connect block: no ticket is issued and no
 * reconnect pass is honoured while ops disabled the backend.
 */
async function serverUnavailable(server: string | null): Promise<boolean> {
  if (!server) return false;

  const row = await general
    .selectFrom("servers")
    .select(["available"])
    .where("origin", "=", server.toLowerCase())
    .executeTakeFirst();

  // Unknown ids are left to the proxy routing/forced-hosts check.
  return row ? !row.available : false;
}

const gateSecret = (): string | null => getEnv().GATE_SECRET ?? null

function secretMatches(received: string | undefined): boolean {
  const expected = gateSecret();
  if (!expected || !received) return false;

  const a = Buffer.from(received);
  const b = Buffer.from(expected);

  return a.length === b.length && timingSafeEqual(a, b);
}

const ticketRoute = new Elysia()
  .use(ipPlugin())
  .use(defineRequiredClientUser())
  .post("/launcher/session/ticket", async ({ session, body, ip, status }) => {
    const payload = await auth.getSessionPayload(session);

    // Only a launcher session may mint tickets: browser sessions must not.
    if (!payload || payload.client !== "launcher") {
      return status(401, wrapError("LAUNCHER_SESSION_REQUIRED"));
    }

    // A ticket is cheap but writes to Redis; keep a runaway launcher bounded.
    if (!(await allowRequest("ticket:account", payload.nickname.toLowerCase(), 20, 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const server = body.server?.trim().toLowerCase() || null;

    if (server && !SERVER_ID_PATTERN.test(server)) {
      return status(400, wrapError("SERVER_ID_INVALID"));
    }

    if (await serverUnavailable(server)) {
      return status(403, wrapError("SERVER_UNAVAILABLE"));
    }

    const deviceFields = [body.deviceId, body.timestamp, body.nonce, body.signature];
    const hasDevice = deviceFields.some((value) => value !== undefined && value !== null);
    const attestationRequired = getEnv().ATTESTATION_REQUIRED === true;

    if (attestationRequired && !hasDevice) {
      return status(403, wrapError("DEVICE_REQUIRED"));
    }

    let device: { id: string, public_key: string } | null = null;

    if (hasDevice) {
      if (
        typeof body.deviceId !== "string" ||
        typeof body.timestamp !== "number" ||
        typeof body.nonce !== "string" ||
        typeof body.signature !== "string"
      ) {
        return status(403, wrapError("DEVICE_SIGNATURE_INVALID"));
      }

      const timestamp = Number(body.timestamp);
      if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 120_000) {
        return status(403, wrapError("DEVICE_TIMESTAMP_INVALID"));
      }

      const account = await general
        .selectFrom("accounts")
        .select("id")
        .where("lower_nickname", "=", payload.nickname.toLowerCase())
        .executeTakeFirst();

      if (!account) return status(403, wrapError("ACCOUNT_NOT_FOUND"));

      device = await general
        .selectFrom("device_keys")
        .select(["id", "public_key"])
        .where("account_id", "=", account.id)
        .where("device_id", "=", body.deviceId)
        .executeTakeFirst() ?? null;

      if (!device || device.public_key.length === 0) {
        return status(403, wrapError("DEVICE_NOT_FOUND"));
      }

      const active = await general
        .selectFrom("device_keys")
        .select("status")
        .where("id", "=", device.id)
        .executeTakeFirst();

      if (!active || active.status !== "active") {
        return status(403, wrapError("DEVICE_INACTIVE"));
      }

      const replayKey = `device:nonce:${body.deviceId}:${body.nonce}`;
      const fresh = await redisService
        .getInstance()
        .set(replayKey, "1", "EX", 120, "NX");

      if (!fresh) return status(403, wrapError("DEVICE_REPLAY"));

      const canonical = `ticket-request|${payload.nickname.toLowerCase()}|${body.deviceId}|${body.timestamp}|${body.nonce}`;

      let valid = false;
      try {
        const key = createPublicKey({
          key: Buffer.from(device.public_key, "base64"),
          format: "der",
          type: "spki",
        });
        valid = verify(null, Buffer.from(canonical), key, Buffer.from(body.signature, "base64"));
      } catch {
        valid = false;
      }

      if (!valid) return status(403, wrapError("DEVICE_SIGNATURE_INVALID"));

      await general
        .updateTable("device_keys")
        .set({ last_seen_at: new Date(), last_ip: ip })
        .where("id", "=", device.id)
        .execute();
    }

    const ticket = encodeBase32LowerCaseNoPadding(crypto.getRandomValues(new Uint8Array(32)));
    const record: TicketPayload = {
      nickname: payload.nickname,
      server,
      ip,
      created_at: Date.now(),
      ...(device ? { deviceId: body.deviceId, publicKey: device.public_key } : {}),
    };

    await redisService
      .getInstance()
      .set(ticketKey(ticket), JSON.stringify(record), "EX", TICKET_TTL_S);

    return {
      data: {
        ticket,
        expires_at: new Date(record.created_at + TICKET_TTL_S * 1000)
      }
    };
  }, {
    body: t.Object({
      server: t.Optional(t.Nullable(t.String())),
      deviceId: t.Optional(t.String({ maxLength: 64 })),
      timestamp: t.Optional(t.Number()),
      nonce: t.Optional(t.String({ maxLength: 128 })),
      signature: t.Optional(t.String({ maxLength: 256 })),
    }),
    response: {
      200: withData(
        t.Object({
          ticket: t.String(),
          expires_at: DateTime
        })
      ),
      400: withError(t.String()),
      401: withError(t.String()),
      403: withError(t.String()),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: {
      summary: buildRouteSummary("Issue a join ticket for the launcher"),
    },
  });

const verifyRoute = new Elysia()
  .post("/launcher/session/verify", async ({ body, headers, status }) => {
    // A missing secret must not turn the gate into an open door.
    if (!gateSecret()) return status(503, wrapError("GATE_DISABLED"));

    if (!secretMatches(headers[GATE_HEADER])) return status(403, wrapError("FORBIDDEN"));

    if (!TICKET_PATTERN.test(body.ticket)) return status(404, wrapError("TICKET_NOT_FOUND"));

    const raw = await redisService
      .getInstance()
      .eval(CONSUME_SCRIPT, 1, ticketKey(body.ticket));

    if (typeof raw !== "string" || !raw) return status(404, wrapError("TICKET_NOT_FOUND"));

    let record: TicketPayload | null = null;

    try {
      record = JSON.parse(raw) as TicketPayload;
    } catch {
      return status(404, wrapError("TICKET_NOT_FOUND"));
    }

    if (record.nickname.toLowerCase() !== body.nickname.toLowerCase()) {
      return status(403, wrapError("TICKET_NICKNAME_MISMATCH"));
    }

    // The ticket is bound to the backend picked in the launcher, so a ticket
    // for one server cannot be replayed against another.
    if (record.server && body.server && record.server !== body.server) {
      return status(403, wrapError("TICKET_SERVER_MISMATCH"));
    }

    // The flag can flip between issuing and consuming a ticket.
    if (await serverUnavailable(record.server)) {
      return status(403, wrapError("SERVER_UNAVAILABLE"));
    }

    // The player is in the game now. Keep a short-lived pass so that a
    // disconnect (title screen, network blip) does not need a fresh launcher
    // launch: the client reconnects with the same or the plain host.
    await redisService
      .getInstance()
      .set(passKey(record.nickname), JSON.stringify(record), "EX", RECONNECT_TTL_S);
    await grantGameSession(record.nickname);
    await markLauncher(record.nickname);
    publishAuthMode(record.nickname, "launcher");

    return {
      data: {
        nickname: record.nickname,
        server: record.server,
        deviceId: record.deviceId ?? null,
        publicKey: record.publicKey ?? null,
      },
    };
  }, {
    body: t.Object({
      ticket: t.String({ maxLength: 64 }),
      nickname: t.String({ minLength: 1, maxLength: 32 }),
      server: t.Optional(t.String({ maxLength: 32 })),
    }),
    response: {
      200: withData(t.Object({
        nickname: t.String(),
        server: t.Nullable(t.String()),
        deviceId: t.Nullable(t.String()),
        publicKey: t.Nullable(t.String()),
      })),
      403: withError(t.String()),
      404: withError(t.String()),
      503: withError(t.String()),
    },
    detail: {
      summary: buildRouteSummary("Verify and consume a join ticket (proxy gate)"),
    },
  });

/**
 * Reconnect without a fresh ticket: a player who already passed the gate keeps a
 * short-lived pass bound to the nickname (and the backend, when one was picked).
 * The client often reconnects to the plain `play.fasberry.fun` after quitting to
 * the title screen or after a network blip, and demanding a new launcher launch
 * for that is hostile.
 */
const reconnectRoute = new Elysia()
  .post("/launcher/session/reconnect", async ({ body, headers, status }) => {
    if (!gateSecret()) return status(503, wrapError("GATE_DISABLED"));

    if (!secretMatches(headers[GATE_HEADER])) return status(403, wrapError("FORBIDDEN"));

    const key = passKey(body.nickname);
    const raw = await redisService.getInstance().get(key);

    if (!raw) return status(404, wrapError("TICKET_NOT_FOUND"));

    let record: TicketPayload | null = null;

    try {
      record = JSON.parse(raw) as TicketPayload;
    } catch {
      return status(404, wrapError("TICKET_NOT_FOUND"));
    }

    if (record.nickname.toLowerCase() !== body.nickname.toLowerCase()) {
      return status(403, wrapError("TICKET_NICKNAME_MISMATCH"));
    }

    if (record.server && body.server && record.server !== body.server) {
      return status(403, wrapError("TICKET_SERVER_MISMATCH"));
    }

    if (await serverUnavailable(record.server)) {
      return status(403, wrapError("SERVER_UNAVAILABLE"));
    }

    // Sliding window: an active player is never kicked out by the pass expiring.
    await redisService.getInstance().expire(key, RECONNECT_TTL_S);
    await grantGameSession(record.nickname);
    // The pass only exists after a launcher ticket, so this is still the same
    // launcher client with the pack already in its assets. Refresh the marker
    // and clear a stale session marker on the backend.
    await markLauncher(record.nickname);
    publishAuthMode(record.nickname, "launcher");

    return {
      data: {
        nickname: record.nickname
      }
    };
  }, {
    body: t.Object({
      nickname: t.String({ minLength: 1, maxLength: 32 }),
      server: t.Optional(t.String({ maxLength: 32 })),
    }),
    response: {
      200: withData(t.Object({ nickname: t.String() })),
      403: withError(t.String()),
      404: withError(t.String()),
      503: withError(t.String()),
    },
    detail: {
      summary: buildRouteSummary("Verify a reconnect pass for the proxy gate"),
    },
  });

/**
 * `POST /launcher/session/check` answers whether the nickname has a live 24h
 * session. 200 means "let the player in"; 403 means "send them to the auth
 * limbo". The gate treats any non-2xx as a denial.
 */
const sessionCheckRoute = new Elysia()
  .post("/launcher/session/check", async ({ body, headers, status }) => {
    if (!gateSecret()) return status(503, wrapError("GATE_DISABLED"));
    if (!secretMatches(headers[GATE_HEADER])) return status(403, wrapError("FORBIDDEN"));

    if (!(await hasGameSession(body.nickname))) return status(403, wrapError("NO_SESSION"));

    // A launcher account already has the assets; the reconnect pass covers
    // older accounts that were marked before the long-lived marker existed.
    const launcher = await isLauncher(body.nickname);
    const pass = launcher ? null : await redisService.getInstance().get(passKey(body.nickname));

    // Re-mark on every session join: the backend marker lives in memory and is
    // lost on a restart, while the 24h session keeps working.
    publishAuthMode(body.nickname, launcher || pass ? "launcher" : "session");

    return { data: { nickname: body.nickname } };
  }, {
    body: t.Object({
      nickname: t.String({ minLength: 1, maxLength: 32 }),
    }),
    response: {
      200: withData(t.Object({ nickname: t.String() })),
      403: withError(t.String()),
      503: withError(t.String()),
    },
    detail: {
      summary: buildRouteSummary("Check the 24h game session for the proxy gate"),
    },
  });

/**
 * `POST /launcher/session/limbo` is called by the auth limbo plugin after the
 * player typed the password in game. It verifies the same bcrypt hash as the
 * web login and grants the 24h session.
 */
const limboAuthRoute = new Elysia()
  .use(ipPlugin())
  .post("/launcher/session/limbo", async ({ body, headers, ip, status }) => {
    if (!gateSecret()) return status(503, wrapError("GATE_DISABLED"));
    if (!secretMatches(headers[GATE_HEADER])) return status(403, wrapError("FORBIDDEN"));

    // The API only sees the limbo server's IP, so the limiter is per account.
    if (!(await allowRequest("limbo:account", body.nickname.toLowerCase(), 10, 15 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const account = await auth.getAccount(body.nickname);

    if (!account) {
      await Bun.password.verify(body.password, DUMMY_HASH).catch(() => false);
      return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
    }

    if (await isBannedNickname(account.nickname)) {
      return status(403, wrapError("RESTRICT_BY_BAN"));
    }

    const valid = await Bun.password.verify(body.password, account.hash).catch(() => false);
    if (!valid) return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));

    await grantGameSession(account.nickname);
    const launcher = await isLauncher(account.nickname);
    publishAuthMode(account.nickname, launcher ? "launcher" : "session");

    return { data: { nickname: account.nickname } };
  }, {
    body: t.Object({
      nickname: t.String({ minLength: 1, maxLength: 32 }),
      password: t.String({ minLength: 1, maxLength: 72 }),
    }),
    response: {
      200: withData(t.Object({ nickname: t.String() })),
      400: withError(t.UnionEnum(["PASSWORD_OR_LOGIN_INCORRECT"])),
      403: withError(t.String()),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
      503: withError(t.String()),
    },
    detail: {
      summary: buildRouteSummary("Authenticate a player from the auth limbo"),
    },
  });

export const joinGate = new Elysia()
  .use(ticketRoute)
  .use(verifyRoute)
  .use(reconnectRoute)
  .use(sessionCheckRoute)
  .use(limboAuthRoute);
