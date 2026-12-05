import { general } from "#/shared/database/general-db";
import { enqueueGrantJob, registerGrantHandler } from "#/modules/economy/grant-jobs.model";
import { applyDeliveryEffect } from "#/modules/store/order/internal/delivery-dedup-db";
import type { DeliveryEffect } from "#/modules/store/order/internal/delivery-dedup";
import { getPlaytimeSeconds } from "#/modules/server/playtime/playtime.model";
import { sql } from "kysely";

const RANK_GRANT_KIND = "rank.grant";

type RankRow = {
	key: string;
	title: string;
	lp_group: string;
	playtime_seconds: unknown;
	sort_order: number;
	active: boolean;
};

export type RankProgress = {
	key: string;
	title: string;
	playtimeSeconds: number;
	earned: boolean;
	grantedAt: string | null;
};

export type RankProgressView = {
	playtimeSeconds: number;
	ranks: RankProgress[];
	next: RankProgress | null;
};

function seconds(value: unknown): number {
	return Math.max(0, Math.round(Number(value ?? 0)));
}

export async function listRanks(): Promise<RankRow[]> {
	return await general
		.selectFrom("prestige_ranks")
		.selectAll()
		.where("active", "=", true)
		.orderBy("sort_order", "asc")
		.execute();
}

function rankEffect(lpGroup: string): DeliveryEffect {
	return {
		permission: `group.${lpGroup}`,
		value: true,
		world: "global",
		server: "global",
		contexts: {},
		expiry: 0,
	};
}

async function enqueueRankGrant(
	nickname: string,
	rank: RankRow,
): Promise<boolean> {
	const orderId = `rank:${nickname.toLowerCase()}:${rank.key}`;
	const inserted = await general
		.insertInto("grant_jobs")
		.values({
			order_id: orderId,
			kind: RANK_GRANT_KIND,
			payload: {
				nickname,
				rankKey: rank.key,
				lpGroup: rank.lp_group,
			},
		})
		.onConflict((oc) => oc.columns(["order_id", "kind"]).doNothing())
		.returning("id")
		.executeTakeFirst();

	if (inserted) return true;

	// A previous attempt may have exhausted its retries. The rank row is still
	// pending, so reset that job instead of creating an unbounded queue. A
	// `done` job with an unset rank row means the process died after LP apply;
	// replaying it is safe because the effect is idempotent.
	const reset = await general
		.updateTable("grant_jobs")
		.set({
			status: "pending",
			attempts: 0,
			run_after: new Date(),
			updated_at: new Date(),
			last_error: null,
		})
		.where("order_id", "=", orderId)
		.where("kind", "=", RANK_GRANT_KIND)
		.where("status", "in", ["failed", "done"])
		.executeTakeFirst();

	return Number(reset.numUpdatedRows ?? 0) > 0;
}

/**
 * Idempotently records every rank the player has reached and enqueues the
 * LuckPerms grant. Existing owners are grandfathered: the rank row is written
 * with `granted_at` set by the one-off import, and this function skips it.
 */
export async function checkRanks(nickname: string): Promise<{ enqueued: number; earned: number }> {
	const lower = nickname.toLowerCase();
	const account = await general
		.selectFrom("players")
		.select("nickname")
		.where("lower_case_nickname", "=", lower)
		.executeTakeFirst();

	// A playtime row can carry a legacy typo or a name that has no account.
	// Never enqueue an LP grant for a nickname that cannot be resolved.
	if (!account) return { enqueued: 0, earned: 0 };

	const canonical = account.nickname;
	const ranks = await listRanks();
	const playtime = await getPlaytimeSeconds([canonical]);
	const total = seconds(playtime.get(lower) ?? 0);
	let enqueued = 0;
	let earned = 0;

	for (const rank of ranks) {
		if (total < seconds(rank.playtime_seconds)) continue;
		earned += 1;

		await general
			.insertInto("player_ranks")
			.values({
				nickname: canonical,
				lower_nickname: lower,
				rank_key: rank.key,
				source: "playtime",
			})
			.onConflict((oc) => oc.columns(["lower_nickname", "rank_key"]).doNothing())
			.execute();

		const row = await general
			.selectFrom("player_ranks")
			.select(["granted_at"])
			.where("lower_nickname", "=", lower)
			.where("rank_key", "=", rank.key)
			.executeTakeFirstOrThrow();

		if (row.granted_at) continue;

		// Newly inserted rows and old pending rows both reach this branch; the
		// grant job is idempotent by (order_id, kind).
		if (await enqueueRankGrant(canonical, rank)) enqueued += 1;
	}

	return { enqueued, earned };
}

/** Cron entry point: scan the playtime leaders, not every account. */
export async function checkAllRanks(limit = 200): Promise<{ scanned: number; enqueued: number }> {
	const rows = await general
		.selectFrom("player_playtime")
		.select("lower_nickname")
		.select(sql<string>`max("nickname")`.as("nickname"))
		.groupBy("lower_nickname")
		.orderBy(sql`sum("seconds")`, "desc")
		.limit(limit)
		.execute();

	let enqueued = 0;

	for (const row of rows) {
		const result = await checkRanks(row.nickname);
		enqueued += result.enqueued;
	}

	return { scanned: rows.length, enqueued };
}

export async function getRankProgress(nickname: string): Promise<RankProgressView> {
	const [ranks, playtime, rows] = await Promise.all([
		listRanks(),
		getPlaytimeSeconds([nickname]),
		general
			.selectFrom("player_ranks")
			.select(["rank_key", "granted_at"])
			.where("lower_nickname", "=", nickname.toLowerCase())
			.execute(),
	]);

	const total = seconds(playtime.get(nickname.toLowerCase()) ?? 0);
	const granted = new Map(rows.map((row) => [row.rank_key, row.granted_at]));

	const view = ranks.map((rank) => {
		const threshold = seconds(rank.playtime_seconds);
		const grantedValue = granted.get(rank.key);
		const grantedAt = grantedValue ? new Date(grantedValue).toISOString() : null;

		return {
			key: rank.key,
			title: rank.title,
			playtimeSeconds: threshold,
			// A grandfathered group is achieved even when the account has not
			// reached the playtime threshold yet.
			earned: total >= threshold || grantedAt !== null,
			grantedAt,
		};
	});

	return {
		playtimeSeconds: total,
		ranks: view,
		next: view.find((rank) => !rank.earned) ?? null,
	};
}

registerGrantHandler(RANK_GRANT_KIND, async (payload) => {
	const nickname = String(payload.nickname);
	const rankKey = String(payload.rankKey);
	const lpGroup = String(payload.lpGroup);

	await applyDeliveryEffect(nickname, rankEffect(lpGroup), { fallbackServer: "bisquite" });

	await general
		.updateTable("player_ranks")
		.set({ granted_at: new Date() })
		.where("lower_nickname", "=", nickname.toLowerCase())
		.where("rank_key", "=", rankKey)
		.where("granted_at", "is", null)
		.execute();
});
