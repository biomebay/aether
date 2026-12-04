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
});

const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const nullableIso = (value: unknown) => value == null ? null : iso(value);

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

		return { data: { balances, jobs } };
	}, {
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

		return { data: { period, flows, payments, whales } };
	}, {
		query: reportQuery,
		detail: {
			summary: buildRouteSummary("Economy faucet, sink and payments report"),
		},
	});
