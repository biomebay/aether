import type { JsonValue } from "@gen/db/general";
import { general } from "#/shared/database/general-db";
import { authLogger } from "./auth.model";

export type AuthEventResult = "success" | "failure" | "blocked";

export type AuthEventInput = {
	nickname: string;
	accountId?: number | null;
	event: string;
	result: AuthEventResult;
	ip?: string | null;
	userAgent?: string | null;
	metadata?: Record<string, unknown>;
};

export type AuthSecurityEvent = {
	id: number;
	account_id: number | null;
	nickname: string;
	event: string;
	result: string;
	ip: string | null;
	user_agent: string | null;
	metadata: Record<string, unknown>;
	created_at: string;
};

/**
 * Structured auth audit entry. Best effort by design: an audit write failure
 * must never break an auth flow; the failure is logged for log shipping.
 */
export async function recordAuthEvent(input: AuthEventInput): Promise<void> {
	try {
		let accountId = input.accountId ?? null;
		if (input.accountId === undefined) {
			const account = await general
				.selectFrom("accounts")
				.select("id")
				.where("lower_nickname", "=", input.nickname.trim().toLowerCase())
				.executeTakeFirst();
			accountId = account?.id ?? null;
		}

		await general
			.insertInto("auth_security_events")
			.values({
				account_id: accountId,
				nickname: input.nickname.trim(),
				event: input.event,
				result: input.result,
				ip: input.ip ?? null,
				user_agent: input.userAgent ?? null,
				metadata: (input.metadata ?? {}) as JsonValue,
				created_at: new Date(),
			})
			.execute();
	} catch (error) {
		authLogger.warn(`failed to record auth event ${input.event} for ${input.nickname}: ${String(error)}`);
	}
}

export async function listAuthEvents(
	nickname: string,
	limit = 50,
): Promise<AuthSecurityEvent[]> {
	const rows = await general
		.selectFrom("auth_security_events")
		.selectAll()
		.where("nickname", "=", nickname)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(Math.min(Math.max(limit, 1), 200))
		.execute();

	return rows.map((row) => ({
		id: Number(row.id),
		account_id: row.account_id === null ? null : Number(row.account_id),
		nickname: row.nickname,
		event: row.event,
		result: row.result,
		ip: row.ip,
		user_agent: row.user_agent,
		metadata: (row.metadata ?? {}) as Record<string, unknown>,
		created_at: new Date(row.created_at).toISOString(),
	}));
}

/**
 * Auth events are retained for 90 days; older rows are deleted in bounded
 * batches so a large cleanup never holds a long transaction.
 */
export async function cleanOldAuthEvents(): Promise<number> {
	const RETENTION_DAYS = 90;
	const BATCH = 5_000;
	const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
	let removed = 0;

	while (true) {
		const rows = await general
			.selectFrom("auth_security_events")
			.select("id")
			.where("created_at", "<", cutoff)
			.orderBy("created_at", "asc")
			.limit(BATCH)
			.execute();

		if (rows.length === 0) break;

		const ids = rows.map((row) => String(row.id));
		const result = await general
			.deleteFrom("auth_security_events")
			.where("id", "in", ids)
			.executeTakeFirst();

		removed += Number(result?.numDeletedRows ?? 0);
		if (rows.length < BATCH) break;
	}

	return removed;
}
