import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { withData, withError } from "#/shared/schemas";
import { PROVIDER_NAMES } from "#/modules/payments/types";
import {
	LegalError,
	publishOffer,
	revokeParentalConsent,
	setParentalConsent,
	setProviderEnabled,
	setPurchaseSettings,
} from "#/modules/payments/legal.model";

const PERMISSION = "economy.write" as const;

export const legalPrivate = new Elysia()
	.use(validatePermission(PERMISSION))
	.group("/accounts", (app) => app
		.post("/:nickname/parental-consent", async ({ params, body, nickname: actor, status }) => {
			try {
				await setParentalConsent(params.nickname, {
					version: body.version,
					textHash: body.textHash,
					confirmedBy: body.confirmedBy,
					metadata: { actor },
				});

				return { data: "OK" };
			} catch (error) {
				if (error instanceof LegalError) return status(400, wrapError(error.code));
				throw error;
			}
		}, {
			params: t.Object({ nickname: t.String({ minLength: 1, maxLength: 32 }) }),
			body: t.Object({
				version: t.String({ minLength: 1, maxLength: 64 }),
				textHash: t.String({ minLength: 16, maxLength: 128 }),
				confirmedBy: t.String({ minLength: 1, maxLength: 120 }),
			}),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Union([
					t.Literal("ACCOUNT_NOT_FOUND"),
					t.Literal("INVALID_AGE_BAND"),
				])),
			},
			detail: { summary: buildRouteSummary("Record a parental consent") },
		})
		.delete("/:nickname/parental-consent", async ({ params, status }) => {
			try {
				await revokeParentalConsent(params.nickname);
				return { data: "OK" };
			} catch (error) {
				if (error instanceof LegalError) return status(400, wrapError(error.code));
				throw error;
			}
		}, {
			params: t.Object({ nickname: t.String({ minLength: 1, maxLength: 32 }) }),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Literal("ACCOUNT_NOT_FOUND")),
			},
			detail: { summary: buildRouteSummary("Revoke a parental consent") },
		})
		.put("/:nickname/legal", async ({ params, body, status }) => {
			try {
				await setPurchaseSettings(params.nickname, {
					purchasesBlocked: body.purchasesBlocked,
					dailyLimitMinor: body.dailyLimitMinor,
					monthlyLimitMinor: body.monthlyLimitMinor,
				});

				return { data: "OK" };
			} catch (error) {
				if (error instanceof LegalError) return status(400, wrapError(error.code));
				throw error;
			}
		}, {
			params: t.Object({ nickname: t.String({ minLength: 1, maxLength: 32 }) }),
			body: t.Object({
				purchasesBlocked: t.Boolean(),
				dailyLimitMinor: t.Nullable(t.Integer({ minimum: 0, maximum: 100_000_000 })),
				monthlyLimitMinor: t.Nullable(t.Integer({ minimum: 0, maximum: 1_000_000_000 })),
			}),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Union([
					t.Literal("ACCOUNT_NOT_FOUND"),
					t.Literal("AGE_BAND_REQUIRED"),
				])),
			},
			detail: { summary: buildRouteSummary("Set purchase limits") },
		}),
	)
	.group("/payments", (app) => app
		.post("/offers", async ({ body, status }) => {
			const effectiveFrom = new Date(body.effectiveFrom);

			if (Number.isNaN(effectiveFrom.getTime())) {
				return status(400, wrapError("INVALID_EFFECTIVE_FROM"));
			}

			await publishOffer({
				version: body.version,
				textHash: body.textHash,
				effectiveFrom,
			});

			return { data: "OK" };
		}, {
			body: t.Object({
				version: t.String({ minLength: 1, maxLength: 64 }),
				textHash: t.String({ minLength: 16, maxLength: 128 }),
				effectiveFrom: t.String({ minLength: 1, maxLength: 64 }),
			}),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Literal("INVALID_EFFECTIVE_FROM")),
			},
			detail: { summary: buildRouteSummary("Publish a store offer") },
		})
		.put("/providers/:provider", async ({ params, body, nickname: actor, status }) => {
			if (!(PROVIDER_NAMES as readonly string[]).includes(params.provider)) {
				return status(400, wrapError("UNKNOWN_PROVIDER"));
			}

			await setProviderEnabled(params.provider, body.enabled, actor);
			return { data: "OK" };
		}, {
			params: t.Object({ provider: t.String({ minLength: 1, maxLength: 32 }) }),
			body: t.Object({ enabled: t.Boolean() }),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Literal("UNKNOWN_PROVIDER")),
			},
			detail: { summary: buildRouteSummary("Toggle a payment provider") },
		}),
	);
