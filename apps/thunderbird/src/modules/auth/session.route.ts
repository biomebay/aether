import { defineRequiredSession } from "#/lib/define";
import Elysia, { type SelectiveStatus, t } from "elysia";
import {
  sessionParsedPayloadSchema,
  session as sessionService,
  sessions,
  sessionsParsedPayloadSchema,
} from "./login.model";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { isError } from "@repo/shared/utils";
import { wrapError } from "@repo/shared/lib/helpers"
import { DateTime } from "#/helpers/typebox";
import { getLoginHistory } from "./login-events.model";
import { recordAuthEvent } from "./auth-events.model";
import { ipPlugin } from "#/lib/plugins";

const SESSION_ERRORS_MAP = {
  INSUFFICIENT_PERMISSION_BY_TIME: 400,
  INSUFFICIENT_PERMISSION_BY_EXISTANCE: 400,
  CANNOT_DELETE_CURRENT: 400,
} as const;

type ErrorKeys = keyof typeof SESSION_ERRORS_MAP;

const SESSION_ERRORS = Object.keys(SESSION_ERRORS_MAP) as [ErrorKeys, ...ErrorKeys[]];

function defineError(e: Error | unknown, status: SelectiveStatus<any>) {
  if (isError(e)) {
    const message = e.message as ErrorKeys;
    const target = SESSION_ERRORS_MAP[message];
    if (target) throw status(target, wrapError(message));

    throw status(500, wrapError("UNKNOWN"));
  }

  throw status(500, wrapError("UNKNOWN"));
}

export const session = new Elysia()
  .use(ipPlugin())
  .use(defineRequiredSession())
  .group("/session", app => app
    .get("/list", async ({ nickname }) => {
      const data = await sessions.get(nickname);
      return { data };
    }, {
      response: {
        200: withData(sessionsParsedPayloadSchema),
      },
      detail: {
        summary: buildRouteSummary("Get session list"),
      },
    })
    .get("/current", async ({ session: sessionToken, nickname }) => {
      const data = await sessionService.get({ nickname, sessionToken });
      return { data };
    }, {
      response: {
        200: withData(sessionParsedPayloadSchema),
      },
      detail: {
        summary: buildRouteSummary("Get current session"),
      },
    })
    .get("/history", async ({ nickname }) => {
      const data = await getLoginHistory(nickname);
      return { data };
    }, {
      response: {
        200: withData(t.Array(t.Object({
          id: t.Number(),
          nickname: t.String(),
          ip: t.String(),
          browser: t.String(),
          os: t.String(),
          platform: t.String(),
          client: t.String(),
          new_device: t.Boolean(),
          created_at: DateTime,
        }))),
      },
      detail: {
        summary: buildRouteSummary("Get login history"),
      },
    })
    .delete("/all", async ({ session: sessionToken, nickname, status, ip, headers }) => {
      try {
        const revoked = await sessions.delete({ nickname, sessionToken });
        await recordAuthEvent({
          nickname,
          event: "sessions_revoked",
          result: "success",
          ip,
          userAgent: headers["user-agent"] ?? null,
          metadata: { scope: "others", revoked },
        });
        return { data: "OK" };
      } catch (e) {
        defineError(e, status);
      }
    }, {
      response: {
        200: withData(t.Literal("OK")),
        500: withError(),
        400: withError(t.UnionEnum(SESSION_ERRORS)),
      },
      detail: {
        summary: buildRouteSummary("Delete all sessions"),
      },
    })
    .delete("/:id", async ({ params: { id }, nickname, session: sessionToken, status, ip, headers }) => {
      try {
        const revoked = await sessions.deleteById({ nickname, targetId: id, sessionToken });
        await recordAuthEvent({
          nickname,
          event: "session_revoked",
          result: revoked ? "success" : "failure",
          ip,
          userAgent: headers["user-agent"] ?? null,
          metadata: { sessionId: id, revoked },
        });
        return { data: "OK" };
      } catch (e) {
        defineError(e, status);
      }
    }, {
      params: t.Object({
        /** sha256 of the session token: 64 hex chars, but keep it loose. */
        id: t.String({ minLength: 16, maxLength: 128 }),
      }),
      response: {
        200: withData(t.Literal("OK")),
        500: withError(),
        400: withError(t.UnionEnum(SESSION_ERRORS)),
      },
      detail: {
        summary: buildRouteSummary("Delete session by id"),
      },
    },
    ),
  );
