import Elysia, { t } from "elysia";
import { defineRequiredUser } from "#/lib/define";
import { withData } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { getRankProgress } from "./model";

const rankProgressSchema = t.Object({
	playtimeSeconds: t.Number(),
	ranks: t.Array(t.Object({
		key: t.String(),
		title: t.String(),
		playtimeSeconds: t.Number(),
		earned: t.Boolean(),
		grantedAt: t.Nullable(t.String()),
	})),
	next: t.Nullable(t.Object({
		key: t.String(),
		title: t.String(),
		playtimeSeconds: t.Number(),
		earned: t.Boolean(),
		grantedAt: t.Nullable(t.String()),
	})),
});

export const ranks = new Elysia()
	.use(defineRequiredUser())
	.get("/ranks", async ({ nickname }) => {
		const data = await getRankProgress(nickname);
		return { data };
	}, {
		response: {
			200: withData(rankProgressSchema),
		},
		detail: {
			summary: buildRouteSummary("Get earned rank progress"),
		},
	});
