import { randomUUID } from "node:crypto";
import { sql, type Selectable } from "kysely";
import { general } from "#/shared/database/general-db";
import { bisquite } from "#/shared/database/bisquite-db";
import type { JsonObject, LedgerEntries } from "@gen/db/general";

/**
 * CHARISM is CMI-authoritative. CMI/Jobs/DeluxeMenus own the live balance, so
 * the platform must never project a wallet snapshot over it. API-originated
 * changes (referrals, admin adjustments) are delivered as a CMI command when
 * the player is online, or as a guarded direct update when they are offline.
 * The `charism_adjustments` row is the durable idempotency record; the ledger
 * entry is an audit trail, not the source of the balance.
 */

type CharismAdjustmentInput = {
	nickname: string;
	delta: number;
	reason: string;
	orderId: string;
	actor?: string | null;
	metadata?: JsonObject;
};

export type CharismAdjustmentResult = {
	balance: number;
	entry: Selectable<LedgerEntries>;
	duplicate: boolean;
};

function clamp(value: number): number {
	return Math.max(0, Math.round(value));
}

async function readCmiBalance(nickname: string, required: boolean): Promise<number> {
	const row = await bisquite
		.selectFrom("cmi_users")
		.select("Balance as balance")
		.where("username", "=", nickname)
		.executeTakeFirst();

	if (!row && required) throw new Error("CMI_PLAYER_NOT_FOUND");

	return clamp(Number(row?.balance ?? 0));
}

/** Public read used by `getBalance`; a missing CMI row means a zero balance. */
export async function getCharismBalance(nickname: string): Promise<number> {
	return readCmiBalance(nickname, false);
}

async function findLedger(orderId: string, reason: string): Promise<Selectable<LedgerEntries> | undefined> {
	return await general
		.selectFrom("ledger_entries")
		.selectAll()
		.where("order_id", "=", orderId)
		.where("reason", "=", reason)
		.executeTakeFirst();
}

function isUniqueViolation(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

async function insertLedger(
	input: CharismAdjustmentInput,
	balance: number,
): Promise<Selectable<LedgerEntries>> {
	try {
		return await general
			.insertInto("ledger_entries")
			.values({
				nickname: input.nickname,
				currency: "CHARISM",
				delta: input.delta,
				balance_after: balance,
				reason: input.reason,
				order_id: input.orderId,
				actor: input.actor ?? null,
				metadata: input.metadata ?? {},
			})
			.returningAll()
			.executeTakeFirstOrThrow();
	} catch (error) {
		// The `(order_id, reason)` index is partial (`order_id IS NOT NULL`),
		// so `ON CONFLICT` cannot target it. Read the winning row instead.
		if (isUniqueViolation(error)) {
			const existing = await findLedger(input.orderId, input.reason);
			if (existing) return existing;
		}

		throw error;
	}
}

/** Mirrors the last delivered CMI balance into the panel cache. */
async function updateCache(nickname: string, balance: number): Promise<void> {
	await general
		.insertInto("wallets")
		.values({ nickname, currency: "CHARISM", balance })
		.onConflict((oc) => oc.columns(["nickname", "currency"]).doUpdateSet({
			balance,
			updated_at: new Date(),
		}))
		.execute();
}

async function markFailed(id: string, error: unknown): Promise<void> {
	await general
		.updateTable("charism_adjustments")
		.set({
			status: "failed",
			attempts: sql`attempts + 1`,
			last_error: error instanceof Error ? error.message : String(error),
			updated_at: new Date(),
		})
		.where("id", "=", id)
		.execute();
}

async function loadAdjustment(orderId: string, reason: string) {
	return await general
		.selectFrom("charism_adjustments")
		.selectAll()
		.where("order_id", "=", orderId)
		.where("reason", "=", reason)
		.executeTakeFirstOrThrow();
}

/**
 * Applies one signed CHARISM change. The business key `(order_id, reason)` is
 * idempotent: a retry returns the stored result or resumes an interrupted
 * delivery. Online delivery is a CMI command with a stable command id; offline
 * delivery is a compare-and-set update on the CMI row.
 */
export async function applyCharismAdjustment(input: CharismAdjustmentInput): Promise<CharismAdjustmentResult> {
	if (!Number.isInteger(input.delta) || input.delta === 0) {
		throw new Error("ZERO_DELTA");
	}

	const { nickname, delta, reason, orderId } = input;

	if (!orderId) throw new Error("ORDER_ID_REQUIRED");

	const existingLedger = await findLedger(orderId, reason);
	if (existingLedger) {
		const balance = await readCmiBalance(nickname, false);

		// A process can die after the CMI change and the ledger insert but
		// before the status update. Close that gap on the retry.
		await general
			.updateTable("charism_adjustments")
			.set({
				status: "applied",
				after_balance: balance,
				applied_at: new Date(),
				updated_at: new Date(),
				last_error: null,
			})
			.where("order_id", "=", orderId)
			.where("reason", "=", reason)
			.execute();

		await updateCache(nickname, balance);
		return { balance, entry: existingLedger, duplicate: true };
	}

	const inserted = await general
		.insertInto("charism_adjustments")
		.values({
			nickname,
			delta,
			reason,
			order_id: orderId,
			actor: input.actor ?? null,
			metadata: input.metadata ?? {},
			command_id: randomUUID(),
		})
		.onConflict((oc) => oc.columns(["order_id", "reason"]).doNothing())
		.returningAll()
		.executeTakeFirst();

	let adjustment = inserted ?? await loadAdjustment(orderId, reason);

	if (adjustment.status === "applied") {
		const entry = await findLedger(orderId, reason);

		if (entry) {
			const balance = await readCmiBalance(nickname, false);
			await updateCache(nickname, balance);
			return { balance, entry, duplicate: true };
		}

		// The money moved and the row was marked applied, but the audit row
		// was not written. Write only the audit row, never the CMI change.
		if (adjustment.after_balance !== null) {
			const balance = Number(adjustment.after_balance);
			const inserted = await insertLedger(input, balance);
			await updateCache(nickname, balance);
			return { balance, entry: inserted, duplicate: true };
		}

		throw new Error("CHARISM_ADJUSTMENT_STALE");
	}

	try {
		let before = adjustment.before_balance === null ? null : Number(adjustment.before_balance);
		let current = await readCmiBalance(nickname, true);

	// A previous attempt may have delivered and died before bookkeeping.
	if (before !== null && current === before + delta) {
		// fall through to the ledger/cache write
	} else {
		if (before === null) {
			const claimed = await general
				.updateTable("charism_adjustments")
				.set({ before_balance: current, updated_at: new Date() })
				.where("id", "=", String(adjustment.id))
				.where("before_balance", "is", null)
				.returning("before_balance")
				.executeTakeFirst();

			if (claimed) {
				before = current;
			} else {
				adjustment = await loadAdjustment(orderId, reason);
				before = adjustment.before_balance === null ? null : Number(adjustment.before_balance);
				current = await readCmiBalance(nickname, true);

				if (before === null || current !== before + delta) {
					throw new Error("CHARISM_ADJUSTMENT_IN_PROGRESS");
				}
			}
		}

		if (before !== null && current !== before + delta) {
			if (delta < 0 && current < Math.abs(delta)) {
				throw new Error("INSUFFICIENT_FUNDS");
			}

			try {
				// Lazy import: CHARISM reads must not pull the NATS command
				// consumer into every wallet module load.
				const { callServerCommand, getOnlineServer } = await import("#/shared/nats/command");
				const onlineServer = await getOnlineServer(nickname);

				if (onlineServer) {
					await callServerCommand({
						parent: "cmi",
						value: charismMoneyCommand(nickname, delta),
						meta: {
							recipient: nickname,
							server: onlineServer,
							wait: true,
							commandId: adjustment.command_id,
						},
					});

					const after = await readCmiBalance(nickname, true);
					if (after === current) throw new Error("CHARISM_NOT_APPLIED");
					current = after;
				} else {
					const updated = await bisquite
						.updateTable("cmi_users")
						.set({ Balance: sql`Balance + ${delta}` })
						.where("username", "=", nickname)
						.where("Balance", "=", before)
						.executeTakeFirst();

					current = await readCmiBalance(nickname, true);

					if (Number(updated.numUpdatedRows ?? 0) === 0 && current !== before + delta) {
						throw new Error("CMI_BALANCE_CHANGED");
					}
				}
			} catch (error) {
				throw error;
			}
		}
	}

	// Mark the money movement before the audit write. If the ledger insert
	// fails, a retry sees `applied` + `after_balance` and writes only the audit
	// row instead of moving CMI twice.
	await general
		.updateTable("charism_adjustments")
		.set({
			status: "applied",
			attempts: sql`attempts + 1`,
			last_error: null,
			before_balance: before,
			after_balance: current,
			applied_at: new Date(),
			updated_at: new Date(),
		})
		.where("id", "=", String(adjustment.id))
		.execute();

	const entry = await insertLedger(input, current);
	await updateCache(nickname, current);

	return { balance: current, entry, duplicate: false };
	} catch (error) {
		if (!(error instanceof Error && error.message === "CHARISM_ADJUSTMENT_IN_PROGRESS")) {
			const row = await general
				.selectFrom("charism_adjustments")
				.select("status")
				.where("id", "=", String(adjustment.id))
				.executeTakeFirst()
				.catch(() => undefined);

			// Once the row is applied, the CMI movement is final; a missing
			// audit/cache write is repaired on retry, not marked as a failure.
			if (row?.status !== "applied") {
				await markFailed(String(adjustment.id), error).catch(() => {});
			}
		}

		throw error;
	}
}

/** Pure command line, kept separate for a unit test without a game server. */
export function charismMoneyCommand(nickname: string, delta: number): string {
	return `money ${delta > 0 ? "give" : "take"} ${nickname} ${Math.abs(delta)}`;
}

/**
 * Retries interrupted or failed CHARISM adjustments. A referral also retries
 * its pair on the next join; this cron covers admin adjustments and transient
 * panel/command failures without requiring a player action.
 */
async function processRows(
	rows: Array<{
		nickname: string;
		delta: number;
		reason: string;
		order_id: string;
		actor: string | null;
		metadata: unknown;
	}>,
): Promise<{ processed: number; failed: number }> {
	let processed = 0;
	let failed = 0;

	for (const row of rows) {
		try {
			await applyCharismAdjustment({
				nickname: row.nickname,
				delta: Number(row.delta),
				reason: row.reason,
				orderId: row.order_id,
				actor: row.actor,
				metadata: (row.metadata ?? {}) as JsonObject,
			});
			processed += 1;
		} catch {
			failed += 1;
		}
	}

	return { processed, failed };
}

export async function processPendingCharismAdjustments(limit = 50): Promise<{ processed: number; failed: number }> {
	const rows = await general
		.selectFrom("charism_adjustments")
		.selectAll()
		.where("status", "in", ["pending", "failed"])
		.where("attempts", "<", 10)
		.orderBy("id", "asc")
		.limit(limit)
		.execute();

	return processRows(rows);
}

/**
 * Flushes this player's pending CHARISM adjustments on join. This is what
 * delivers a referral or an admin grant to a player whose CMI row did not
 * exist when the credit was requested.
 */
export async function processCharismAdjustmentsForNickname(
	nickname: string,
	limit = 50,
): Promise<{ processed: number; failed: number }> {
	const rows = await general
		.selectFrom("charism_adjustments")
		.selectAll()
		.where("nickname", "=", nickname)
		.where("status", "in", ["pending", "failed"])
		.orderBy("id", "asc")
		.limit(limit)
		.execute();

	return processRows(rows);
}
