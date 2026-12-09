import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { withData, withError } from "#/shared/schemas";
import { PROVIDER_NAMES } from "#/modules/payments/types";
import {
	getAccountLegalDetails,
	LegalError,
	listOffers,
	publishOffer,
	revokeParentalConsent,
	setAgeBand,
	setParentalConsent,
	setProviderEnabled,
	setPurchaseSettings,
} from "#/modules/payments/legal.model";
import { AGE_BANDS } from "#/modules/payments/legal.pure";
import { CHARGEBACK_STATUSES, setChargebackStatus } from "#/modules/payments/orders.model";
import { listAllProviders } from "#/modules/payments/providers";

const PERMISSION = "economy.write" as const;

export const legalPrivate = new Elysia()
	.use(validatePermission(PERMISSION))
	.group("/accounts", (app) => app
		.get("/:nickname/legal", async ({ params, status }) => {
			const data = await getAccountLegalDetails(params.nickname);
			if (!data) return status(404, wrapError("ACCOUNT_NOT_FOUND"));

			return {
				data: {
					legal: data.legal,
					consents: data.consents.map((consent) => ({
						id: String(consent.id),
						version: consent.version,
						textHash: consent.text_hash,
						confirmedBy: consent.confirmed_by,
						confirmedAt: new Date(consent.confirmed_at).toISOString(),
						revokedAt: consent.revoked_at ? new Date(consent.revoked_at).toISOString() : null,
						metadata: consent.metadata,
					})),
				},
			};
		}, {
			params: t.Object({ nickname: t.String({ minLength: 1, maxLength: 32 }) }),
			response: {
				200: withData(t.Object({
					legal: t.Object({
						accountId: t.Number(),
						nickname: t.String(),
						ageBand: t.Nullable(t.String()),
						purchasesBlocked: t.Boolean(),
						dailyLimitMinor: t.Nullable(t.Number()),
						monthlyLimitMinor: t.Nullable(t.Number()),
						consentActive: t.Boolean(),
						consentVersion: t.Nullable(t.String()),
					}),
					consents: t.Array(t.Object({
						id: t.String(),
						version: t.String(),
						textHash: t.String(),
						confirmedBy: t.String(),
						confirmedAt: t.String(),
						revokedAt: t.Nullable(t.String()),
						metadata: t.Any(),
					})),
				})),
				404: withError(t.Literal("ACCOUNT_NOT_FOUND")),
			},
			detail: { summary: buildRouteSummary("Get account legal details") },
		})
		.put("/:nickname/age-band", async ({ params, body, status }) => {
			try {
				await setAgeBand(params.nickname, body.ageBand);
				return { data: "OK" };
			} catch (error) {
				if (error instanceof LegalError) return status(400, wrapError(error.code));
				throw error;
			}
		}, {
			params: t.Object({ nickname: t.String({ minLength: 1, maxLength: 32 }) }),
			body: t.Object({ ageBand: t.UnionEnum(AGE_BANDS) }),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Union([
					t.Literal("ACCOUNT_NOT_FOUND"),
					t.Literal("INVALID_AGE_BAND"),
				])),
			},
			detail: { summary: buildRouteSummary("Set a player age band") },
		})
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
		.get("/offers", async () => {
			const offers = await listOffers();

			return {
				data: offers.map((offer) => ({
					version: offer.version,
					textHash: offer.text_hash,
					textUrl: offer.text_url,
					effectiveFrom: new Date(offer.effective_from).toISOString(),
					createdAt: new Date(offer.created_at).toISOString(),
				})),
			};
		}, {
			response: {
				200: withData(t.Array(t.Object({
					version: t.String(),
					textHash: t.String(),
					textUrl: t.Nullable(t.String()),
					effectiveFrom: t.String(),
					createdAt: t.String(),
				}))),
			},
			detail: { summary: buildRouteSummary("List store offers") },
		})
		.post("/offers", async ({ body, status }) => {
			const effectiveFrom = new Date(body.effectiveFrom);

			if (Number.isNaN(effectiveFrom.getTime())) {
				return status(400, wrapError("INVALID_EFFECTIVE_FROM"));
			}

			await publishOffer({
				version: body.version,
				textHash: body.textHash,
				textUrl: body.textUrl ?? null,
				effectiveFrom,
			});

			return { data: "OK" };
		}, {
			body: t.Object({
				version: t.String({ minLength: 1, maxLength: 64 }),
				textHash: t.String({ minLength: 16, maxLength: 128 }),
				textUrl: t.Optional(t.String({ maxLength: 500 })),
				effectiveFrom: t.String({ minLength: 1, maxLength: 64 }),
			}),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.Literal("INVALID_EFFECTIVE_FROM")),
			},
			detail: { summary: buildRouteSummary("Publish a store offer") },
		})
		.get("/providers", async () => {
			const providers = await listAllProviders();

			return {
				data: providers.map((provider) => ({
					name: provider.name,
					currencies: provider.currencies,
					configured: provider.configured,
					enabled: provider.enabled,
					updatedAt: provider.updatedAt ? new Date(provider.updatedAt).toISOString() : null,
				})),
			};
		}, {
			response: {
				200: withData(t.Array(t.Object({
					name: t.String(),
					currencies: t.Array(t.String()),
					configured: t.Boolean(),
					enabled: t.Boolean(),
					updatedAt: t.Nullable(t.String()),
				}))),
			},
			detail: { summary: buildRouteSummary("List payment providers for the panel") },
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
		})
		.put("/orders/:orderId/chargeback", async ({ params, body, status }) => {
			const order = await setChargebackStatus(params.orderId, body.status);

			if (!order) return status(404, wrapError("ORDER_NOT_FOUND"));

			return { data: { orderId: order.orderId, chargebackStatus: order.chargebackStatus } };
		}, {
			params: t.Object({ orderId: t.String({ minLength: 1, maxLength: 64 }) }),
			body: t.Object({ status: t.UnionEnum(CHARGEBACK_STATUSES) }),
			response: {
				200: withData(t.Object({
					orderId: t.String(),
					chargebackStatus: t.Optional(t.String()),
				})),
				404: withError(t.Literal("ORDER_NOT_FOUND")),
			},
			detail: { summary: buildRouteSummary("Set a manual chargeback state") },
		}),
	);
