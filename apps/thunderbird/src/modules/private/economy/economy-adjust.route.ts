import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { CURRENCIES } from "#/modules/economy/wallet.model";
import { wrapError } from "@repo/shared/lib/helpers";
import { buildRouteSummary } from "#/lib/routes";
import { adjustBalance, findPlayer } from "./economy.model";
import { createAdminActivityLog } from "../private.model";
import { withData, withError } from "#/shared/schemas";

const bodySchema = t.Object({
	nickname: t.String({ minLength: 1, maxLength: 32 }),
	currency: t.UnionEnum(CURRENCIES),
	operation: t.UnionEnum(["credit", "debit"]),
	amount: t.Integer({ minimum: 1, maximum: 1_000_000_000 }),
	reason: t.String({ minLength: 3, maxLength: 200 }),
	idempotencyKey: t.String({ minLength: 8, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" }),
});

export const economyAdjust = new Elysia()
	.use(validatePermission("economy.write"))
	.post("/adjust", async ({ body, nickname: actor, status }) => {
		const nickname = await findPlayer(body.nickname);
		if (!nickname) return status(404, wrapError("PLAYER_NOT_FOUND"));

		try {
			const result = await adjustBalance({
				nickname,
				currency: body.currency,
				amount: body.amount,
				operation: body.operation,
				adminReason: body.reason,
				actor,
				idempotencyKey: body.idempotencyKey,
			});

			return {
				data: {
					nickname,
					currency: body.currency,
					balance: result.balance,
					duplicate: result.duplicate,
				},
			};
		} catch (error) {
			if (error instanceof Error && error.message === "INSUFFICIENT_FUNDS") {
				return status(400, wrapError("INSUFFICIENT_FUNDS"));
			}

			if (error instanceof Error && error.message === "CMI_PLAYER_NOT_FOUND") {
				return status(400, wrapError("PLAYER_NOT_IN_GAME"));
			}

			if (error instanceof Error && error.message.startsWith("PLAYER_STATUS_UNAVAILABLE")) {
				return status(503, wrapError("PLAYER_STATUS_UNAVAILABLE"));
			}

			if (error instanceof Error && error.message === "CHARISM_ADJUSTMENT_IN_PROGRESS") {
				return status(409, wrapError("ADJUSTMENT_IN_PROGRESS"));
			}

			throw error;
		}
	}, {
		body: bodySchema,
		response: {
			200: withData(t.Object({
				nickname: t.String(),
				currency: t.String(),
				balance: t.Number(),
				duplicate: t.Boolean(),
			})),
			400: withError(t.Union([
				t.Literal("INSUFFICIENT_FUNDS"),
				t.Literal("PLAYER_NOT_IN_GAME"),
			])),
			404: withError(t.Literal("PLAYER_NOT_FOUND")),
			409: withError(t.Literal("ADJUSTMENT_IN_PROGRESS")),
			503: withError(t.Literal("PLAYER_STATUS_UNAVAILABLE")),
		},
		afterResponse: ({ permission, nickname: initiator, body }) => {
			void createAdminActivityLog({
				event: permission,
				initiator,
				severity: "warning",
				metadata: {
					nickname: body.nickname,
					currency: body.currency,
					operation: body.operation,
					amount: body.amount,
					adminReason: body.reason,
				},
			});
		},
		detail: {
			summary: buildRouteSummary("Adjust a player balance"),
		},
	});
