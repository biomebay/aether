import Elysia, { t } from "elysia";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { ipPlugin } from "#/lib/plugins";
import { botValidator } from "#/lib/validators";
import { allowRequest } from "#/shared/services/rate-limit";
import {
	clearThrottle,
	getThrottleRetryAfter,
	recoveryThrottle,
} from "#/shared/services/auth-throttle";
import { recoverAccount } from "./recovery.model";
import { recordAuthFailure } from "./auth-failure";

/**
 * Public password recovery with a 12-word phrase. Unknown nickname, missing or
 * used phrase and a wrong phrase answer the same `RECOVERY_INVALID`.
 */
export const recoveryRoute = new Elysia()
  .use(botValidator())
  .use(ipPlugin())
  .post("/recover", async ({ body, ip, headers, status }) => {
    if (!(await allowRequest("recovery:ip", ip, 10, 15 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    if (!(await allowRequest("recovery:nick", body.nickname.toLowerCase(), 5, 15 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const targets = recoveryThrottle(ip, body.nickname);
    const retryAfter = await getThrottleRetryAfter(targets);
    if (retryAfter > 0) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const userAgent = headers["user-agent"] ?? null;
    const result = await recoverAccount({ ...body, ip, userAgent });

    if (!result.ok) {
      if (result.error === "RECOVERY_INVALID") {
        await recordAuthFailure({
          event: "recovery_failed",
          nickname: body.nickname,
          ip,
          userAgent,
          targets,
          lockoutContext: "recovery",
          metadata: { reason: "invalid_phrase" },
        });
      }

      return status(400, wrapError(result.error));
    }

    await clearThrottle(targets);
    return { data: "OK" as const };
  }, {
    body: t.Object({
      nickname: t.String({ minLength: 1, maxLength: 32 }),
      phrase: t.String({ minLength: 1, maxLength: 400 }),
      newPass: t.String({ minLength: 8, maxLength: 32 }),
    }),
    response: {
      200: withData(t.Literal("OK")),
      400: withError(t.UnionEnum([
        "RECOVERY_INVALID",
        "PASSWORD_IS_UNSAFE",
        "TOKEN_IS_NOT_PROVIDED",
        "TOKEN_NOT_FOUND",
        "CAP_UNAVAILABLE",
      ])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: { summary: buildRouteSummary("Recover an account with a recovery phrase") },
  });
