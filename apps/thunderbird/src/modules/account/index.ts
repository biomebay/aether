import { defineRequiredUser } from "#/lib/define";
import { withData, withError } from "#/shared/schemas";
import Elysia, { t } from "elysia";
import { changePassword, changePasswordSchema, deleteAccount } from "./account.model";
import { accountRecovery } from "./recovery.route";
import { accountSecurityNotifications } from "./security-notifications.route";
import { ipPlugin } from "#/lib/plugins";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { getAccountLegal, setAgeBand, LegalError } from "#/modules/payments/legal.model";
import { AGE_BANDS } from "#/modules/payments/legal.pure";

const legalSchema = t.Object({
  ageBand: t.Nullable(t.String()),
  purchasesBlocked: t.Boolean(),
  dailyLimitMinor: t.Nullable(t.Number()),
  monthlyLimitMinor: t.Nullable(t.Number()),
  consentActive: t.Boolean(),
  consentVersion: t.Nullable(t.String()),
});

export const account = new Elysia()
  .use(defineRequiredUser())
  .use(ipPlugin())
  .group("/account", app => app
    .get("/legal", async ({ nickname, status }) => {
      const legal = await getAccountLegal(nickname);

      if (!legal) return status(404, wrapError("NOT_FOUND"));

      return {
        data: {
          ageBand: legal.ageBand,
          purchasesBlocked: legal.purchasesBlocked,
          dailyLimitMinor: legal.dailyLimitMinor,
          monthlyLimitMinor: legal.monthlyLimitMinor,
          consentActive: legal.consentActive,
          consentVersion: legal.consentVersion,
        },
      };
    }, {
      response: {
        200: withData(legalSchema),
        404: withError(t.Literal("NOT_FOUND")),
      },
      detail: { summary: buildRouteSummary("Get account legal status") },
    })
    .put("/legal/age-band", async ({ nickname, body, status }) => {
      try {
        const legal = await setAgeBand(nickname, body.ageBand);

        return {
          data: {
            ageBand: legal.ageBand,
            purchasesBlocked: legal.purchasesBlocked,
            dailyLimitMinor: legal.dailyLimitMinor,
            monthlyLimitMinor: legal.monthlyLimitMinor,
            consentActive: legal.consentActive,
            consentVersion: legal.consentVersion,
          },
        };
      } catch (error) {
        if (error instanceof LegalError) return status(400, wrapError(error.code));
        throw error;
      }
    }, {
      body: t.Object({ ageBand: t.UnionEnum(AGE_BANDS) }),
      response: {
        200: withData(legalSchema),
        400: withError(t.Union([
          t.Literal("INVALID_AGE_BAND"),
          t.Literal("ACCOUNT_NOT_FOUND"),
        ])),
      },
      detail: { summary: buildRouteSummary("Confirm the account is an adult") },
    })
    .delete("/", async ({ nickname, ip, status }) => {
      const result = await deleteAccount({ nickname, ip });

      if (!result.ok) return status(404, wrapError(result.error));

      return { data: "OK" };
    }, {
      response: {
        200: withData(t.Literal("OK")),
        404: withError(t.UnionEnum(["NOT_FOUND"])),
        500: withError(),
      },
      detail: {
        summary: buildRouteSummary("Delete account"),
      },
    })
    .patch("/password", async ({ nickname, ip, headers, body: { currentPass, newPass }, status }) => {
      const result = await changePassword({ nickname, ip, newPass, currentPass, userAgent: headers["user-agent"] ?? null });

      if (!result.ok) {
        return status(result.error === "NOT_FOUND" ? 404 : 400, wrapError(result.error));
      }

      return { data: "OK" };
    }, {
      body: changePasswordSchema,
      response: {
        200: withData(t.Literal("OK")),
        400: withError(t.UnionEnum(["PASSWORD_OR_LOGIN_INCORRECT", "PASSWORD_IS_UNSAFE"])),
        404: withError(t.UnionEnum(["NOT_FOUND"])),
        500: withError(),
      },
      detail: {
        summary: buildRouteSummary("Change password"),
      },
    },
    )
    .use(accountRecovery)
    .use(accountSecurityNotifications)
  );
