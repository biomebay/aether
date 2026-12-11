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

/**
 * Join gate: the launcher asks for a one-shot ticket right before the game
 * starts, the proxy plugin consumes it during login. The ticket rides in the
 * hostname the client connects to (`<server>.<ticket>.play.fasberry.fun`), so
 * no handshake parsing or client mod is needed.
 */
const TICKET_TTL_S = 180;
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

    // Revoking a device must also invalidate tickets that were issued but not
    // used yet, otherwise a revoked device keeps working for the ticket TTL.
    if (record.deviceId) {
      const device = await general
        .selectFrom("device_keys")
        .select("status")
        .where("device_id", "=", record.deviceId)
        .where("public_key", "=", record.publicKey ?? "")
        .executeTakeFirst();

      if (!device || device.status !== "active") {
        return status(403, wrapError("DEVICE_INACTIVE"));
      }
    }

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

export const joinGate = new Elysia()
  .use(ticketRoute)
  .use(verifyRoute);
