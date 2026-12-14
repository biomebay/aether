import Elysia, { t } from "elysia";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { ipPlugin } from "#/lib/plugins";
import { allowRequest } from "#/shared/services/rate-limit";
import { recoverAccount } from "./recovery.model";

/**
 * Public password recovery with a 12-word phrase. Unknown nickname, missing or
 * used phrase and a wrong phrase answer the same `RECOVERY_INVALID`.
 */
export const recoveryRoute = new Elysia()
  .use(ipPlugin())
  .post("/recover", async ({ body, ip, status }) => {
    if (!(await allowRequest("recovery:ip", ip, 10, 15 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    if (!(await allowRequest("recovery:nick", body.nickname.toLowerCase(), 5, 15 * 60))) {
      return status(429, wrapError("TOO_MANY_REQUESTS"));
    }

    const result = await recoverAccount({ ...body, ip });

    if (!result.ok) {
      return status(400, wrapError(result.error));
    }

    return { data: "OK" as const };
  }, {
    body: t.Object({
      nickname: t.String({ minLength: 1, maxLength: 32 }),
      phrase: t.String({ minLength: 1, maxLength: 400 }),
      newPass: t.String({ minLength: 8, maxLength: 32 }),
    }),
    response: {
      200: withData(t.Literal("OK")),
      400: withError(t.UnionEnum(["RECOVERY_INVALID", "PASSWORD_IS_UNSAFE"])),
      429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
    },
    detail: { summary: buildRouteSummary("Recover an account with a recovery phrase") },
  });
