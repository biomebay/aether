import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { wrapError } from "@repo/shared/lib/helpers";
import { buildRouteSummary } from "#/lib/routes";
import { decodeCursor, findPlayer, listLedger } from "./economy.model";
import { withData, withError } from "#/shared/schemas";

const querySchema = t.Object({
	nickname: t.String({ minLength: 1, maxLength: 32 }),
	limit: t.Optional(t.String({ maxLength: 3 })),
	endCursor: t.Optional(t.String({ maxLength: 512 })),
});

export const economyLedger = new Elysia()
	.use(validatePermission("economy.read"))
	.get("/ledger", async ({ query, status }) => {
		const nickname = await findPlayer(query.nickname);
		if (!nickname) return status(404, wrapError("PLAYER_NOT_FOUND"));

		const cursor = query.endCursor ? decodeCursor(query.endCursor) : null;
		if (query.endCursor && !cursor) return status(400, wrapError("INVALID_CURSOR"));

		const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 100);
		const page = await listLedger({ nickname, cursor, limit });

		// The panel client unwraps the outer `data`; `meta` travels inside.
		return {
			data: {
				data: page.data.map((entry) => ({
					...entry,
					created_at: new Date(entry.created_at).toISOString(),
				})),
				meta: page.meta,
			},
		};
	}, {
		query: querySchema,
		response: {
			200: withData(t.Object({
				data: t.Array(t.Object({
					id: t.Number(),
					created_at: t.String(),
					nickname: t.String(),
					currency: t.String(),
					delta: t.Number(),
					balance_after: t.Number(),
					reason: t.String(),
					order_id: t.Nullable(t.String()),
					actor: t.Nullable(t.String()),
					metadata: t.Any(),
				})),
				meta: t.Object({
					hasNextPage: t.Boolean(),
					endCursor: t.Optional(t.String()),
				}),
			})),
			400: withError(t.Literal("INVALID_CURSOR")),
			404: withError(t.Literal("PLAYER_NOT_FOUND")),
		},
		detail: {
			summary: buildRouteSummary("Get a player ledger"),
		},
	});
