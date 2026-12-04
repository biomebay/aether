import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { getRefundable, getWallet } from "#/modules/economy/wallet.model";
import { wrapError } from "@repo/shared/lib/helpers";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { findPlayer } from "./economy.model";

const querySchema = t.Object({
	nickname: t.String({ minLength: 1, maxLength: 32 }),
});

export const economyWallet = new Elysia()
	.use(validatePermission("economy.read"))
	.get("/wallet", async ({ query, status }) => {
		const nickname = await findPlayer(query.nickname);
		if (!nickname) return status(404, wrapError("PLAYER_NOT_FOUND"));

		const [wallet, refundableBelkoin, refundableCharism] = await Promise.all([
			getWallet(nickname),
			getRefundable(nickname, "BELKOIN"),
			getRefundable(nickname, "CHARISM"),
		]);

		return {
			data: {
				nickname,
				...wallet,
				refundable: {
					BELKOIN: refundableBelkoin,
					CHARISM: refundableCharism,
				},
			},
		};
	}, {
		query: querySchema,
		response: {
			200: withData(t.Object({
				nickname: t.String(),
				BELKOIN: t.Number(),
				CHARISM: t.Number(),
				refundable: t.Object({
					BELKOIN: t.Number(),
					CHARISM: t.Number(),
				}),
			})),
			404: withError(t.Literal("PLAYER_NOT_FOUND")),
		},
		detail: {
			summary: buildRouteSummary("Get a player wallet"),
		},
	});
