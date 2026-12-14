import Elysia, { t } from "elysia";
import { defineRequiredSession } from "#/lib/define";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { allowRequest } from "#/shared/services/rate-limit";
import { auth } from "#/modules/auth/auth.model";
import { isTwoFactorEnabled, verifySecondFactor } from "#/modules/auth/two-factor.model";
import { createRecoveryPhrase, getRecoveryStatus } from "#/modules/auth/recovery.model";

const statusSchema = t.Object({
  active: t.Boolean(),
  createdAt: t.Nullable(t.String()),
  usedAt: t.Nullable(t.String()),
});

/**
 * Web-only recovery phrase management. The phrase is shown once: there is no
 * endpoint that returns existing words, only a rotation that replaces them.
 */
export const accountRecovery = new Elysia()
  .use(defineRequiredSession())
  .group("/recovery", (app) => app
    .get("/", async ({ nickname }) => {
      return { data: await getRecoveryStatus(nickname) };
    }, {
      response: {
        200: withData(statusSchema),
      },
      detail: { summary: buildRouteSummary("Get the recovery phrase status") },
    })
    .post("/", async ({ nickname, body: { password, code }, status }) => {
      if (!(await allowRequest("recovery:create", nickname.toLowerCase(), 5, 15 * 60))) {
        return status(429, wrapError("TOO_MANY_REQUESTS"));
      }

      const account = await auth.getAccount(nickname);
      if (!account || !(await Bun.password.verify(password, account.hash))) {
        return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
      }

      if (await isTwoFactorEnabled(nickname)) {
        if (!code) return status(400, wrapError("TWO_FACTOR_REQUIRED"));

        const verified = await verifySecondFactor(nickname, code);
        if (!verified.ok) return status(400, wrapError("TWO_FACTOR_INVALID"));
      }

      const words = await createRecoveryPhrase(nickname);
      if (!words) return status(404, wrapError("NOT_FOUND"));

      return { data: { words } };
    }, {
      body: t.Object({
        password: t.String({ minLength: 1, maxLength: 72 }),
        code: t.Optional(t.String({ minLength: 6, maxLength: 20 })),
      }),
      response: {
        200: withData(t.Object({ words: t.Array(t.String()) })),
        400: withError(t.UnionEnum([
          "PASSWORD_OR_LOGIN_INCORRECT",
          "TWO_FACTOR_REQUIRED",
          "TWO_FACTOR_INVALID",
        ])),
        404: withError(t.UnionEnum(["NOT_FOUND"])),
        429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
      },
      detail: { summary: buildRouteSummary("Create or rotate the recovery phrase") },
    }),
  );
