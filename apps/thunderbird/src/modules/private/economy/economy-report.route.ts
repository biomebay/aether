import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { wrapError } from "@repo/shared/lib/helpers";
import { buildRouteSummary } from "#/lib/routes";
import { withData, withError } from "#/shared/schemas";
import {
	ORDER_LIST_SORTS,
	decodeOrderCursor,
	listAllOrders,
} from "#/modules/payments/orders.model";
import {
	faucetSinkReport,
	grantJobsReport,
	paymentsReport,
	reconcileBalances,
	whaleReport,
} from "#/modules/economy/reconciliation.model";

const ordersQuery = t.Object({
	status: t.Optional(t.String({ maxLength: 16 })),
	nickname: t.Optional(t.String({ maxLength: 32 })),
	provider: t.Optional(t.String({ maxLength: 16 })),
	sort: t.Optional(t.UnionEnum(ORDER_LIST_SORTS)),
	order: t.Optional(t.UnionEnum(["asc", "desc"])),
	limit: t.Optional(t.String({ maxLength: 3 })),
	endCursor: t.Optional(t.String({ maxLength: 512 })),
});

const reportQuery = t.Object({
	from: t.Optional(t.String({ maxLength: 64 })),
	to: t.Optional(t.String({ maxLength: 64 })),
});

const adminOrderSchema = t.Object({
	id: t.Number(),
	orderId: t.String(),
	nickname: t.String(),
	provider: t.String(),
	status: t.String(),
	amountMinor: t.Number(),
	currency: t.String(),
	belkoin: t.Number(),
	refundableBelkoin: t.Number(),
	createdAt: t.String(),
	expiresAt: t.String(),
	paidAt: t.Nullable(t.String()),
	refundedAt: t.Nullable(t.String()),
	refundStatus: t.Optional(t.String()),
	chargebackStatus: t.Optional(t.String()),
});

const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const nullableIso = (value: unknown) => value == null ? null : iso(value);

const moneyRecord = t.Record(t.String(), t.Number());

const reconciliationSchema = t.Object({
	balances: t.Object({
		at: t.String(),
		checked: t.Number(),
		mismatchCount: t.Number(),
		lotMismatch: t.Number(),
		missingPlugin: t.Number(),
		pendingProjection: t.Number(),
		mismatches: t.Array(t.Object({
			nickname: t.String(),
			currency: t.String(),
			wallet: t.Number(),
			plugin: t.Number(),
			delta: t.Number(),
			direction: t.UnionEnum(["wallet_ahead", "plugin_ahead"]),
		})),
		lotMismatches: t.Array(t.Object({
			nickname: t.String(),
			currency: t.String(),
			wallet: t.Number(),
			lots: t.Number(),
			delta: t.Number(),
		})),
		missing: t.Array(t.Object({
			nickname: t.String(),
			currency: t.String(),
		})),
		pluginOnly: t.Array(t.Object({
			nickname: t.String(),
			currency: t.String(),
			plugin: t.Number(),
		})),
	}),
	jobs: t.Object({
		pending: t.Number(),
		failed: t.Number(),
		stuck: t.Number(),
		oldestPendingAt: t.Nullable(t.String()),
		failedSamples: t.Array(t.Object({
			orderId: t.String(),
			kind: t.String(),
			error: t.Nullable(t.String()),
			attempts: t.Number(),
		})),
	}),
});

const flowRowSchema = t.Object({
	currency: t.String(),
	reason: t.String(),
	inflow: t.Number(),
	outflow: t.Number(),
	net: t.Number(),
	operations: t.Number(),
});

const reportSchema = t.Object({
	period: t.Object({ from: t.String(), to: t.String() }),
	flows: t.Object({
		rows: t.Array(flowRowSchema),
		totals: t.Record(t.String(), t.Object({
			inflow: t.Number(),
			outflow: t.Number(),
			net: t.Number(),
		})),
	}),
	payments: t.Object({
		orders: moneyRecord,
		created: t.Number(),
		succeeded: t.Number(),
		refunded: t.Number(),
		conversion: t.Number(),
		revenueMinor: moneyRecord,
		refundedMinor: moneyRecord,
		netRevenueMinor: moneyRecord,
		providerRefundsImplemented: t.Boolean(),
		uniquePayers: t.Number(),
		belkoinIssued: t.Number(),
	}),
	whales: t.Object({
		totalBelkoin: t.Number(),
		topAmount: t.Number(),
		topShare: t.Number(),
		holders: t.Number(),
	}),
});

function parsePeriod(from?: string, to?: string): { from: Date; to: Date } | null {
	const end = to ? new Date(to) : new Date();
	const start = from ? new Date(from) : new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);

	if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) return null;

	return { from: start, to: end };
}

export const economyReport = new Elysia()
	.use(validatePermission("economy.read"))
	.get("/reconciliation", async () => {
		const [balances, jobs] = await Promise.all([
			reconcileBalances(),
			grantJobsReport(),
		]);

		return {
			data: {
				balances: { ...balances, at: iso(balances.at) },
				jobs: { ...jobs, oldestPendingAt: nullableIso(jobs.oldestPendingAt) },
			},
		};
	}, {
		response: {
			200: withData(reconciliationSchema),
		},
		detail: {
			summary: buildRouteSummary("Reconcile wallets with plugin balances"),
		},
	})
	.get("/orders", async ({ query, status }) => {
		const cursor = query.endCursor ? decodeOrderCursor(query.endCursor) : null;
		if (query.endCursor && !cursor) return status(400, wrapError("INVALID_CURSOR"));

		const sort = query.sort ?? "date";
		const order = query.order ?? "desc";

		if (cursor && (cursor.sort !== sort || (cursor.order && cursor.order !== order))) {
			return status(400, wrapError("INVALID_CURSOR"));
		}

		const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 100);
		const page = await listAllOrders({
			status: query.status,
			nickname: query.nickname,
			provider: query.provider,
			sort,
			order,
			cursor,
			limit,
		});

		return {
			data: {
				data: page.data.map((row) => ({
					...row,
					createdAt: iso(row.createdAt),
					expiresAt: iso(row.expiresAt),
					paidAt: nullableIso(row.paidAt),
					refundedAt: nullableIso(row.refundedAt),
				})),
				meta: page.meta,
			},
		};
	}, {
		query: ordersQuery,
		response: {
			200: withData(t.Object({
				data: t.Array(adminOrderSchema),
				meta: t.Object({
					hasNextPage: t.Boolean(),
					endCursor: t.Optional(t.String()),
				}),
			})),
			400: withError(t.Literal("INVALID_CURSOR")),
		},
		detail: {
			summary: buildRouteSummary("List payment orders"),
		},
	})
	.get("/report", async ({ query, status }) => {
		const period = parsePeriod(query.from, query.to);
		if (!period) return status(400, wrapError("INVALID_PERIOD"));

		const [flows, payments, whales] = await Promise.all([
			faucetSinkReport(period),
			paymentsReport(period),
			whaleReport(),
		]);

		return {
			data: {
				period: { from: iso(period.from), to: iso(period.to) },
				flows: { rows: flows.rows, totals: flows.totals },
				payments,
				whales,
			},
		};
	}, {
		query: reportQuery,
		response: {
			200: withData(reportSchema),
			400: withError(t.Literal("INVALID_PERIOD")),
		},
		detail: {
			summary: buildRouteSummary("Economy faucet, sink and payments report"),
		},
	});
