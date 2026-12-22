import { general } from "#/shared/database/general-db";
import { belkoinFor } from "#/modules/economy/rates.model";
import { credit, refundTopup } from "#/modules/economy/wallet.model";
import { sendEconomyAlert } from "#/modules/economy/reconciliation.model";
import { getEnv } from "#/shared/env";
import type { JsonObject, JsonValue, Orders } from "@gen/db/general";
import { nanoid } from "nanoid";
import { sql, type Selectable } from "kysely";
import { getProvider } from "./providers";
import { registerGrantHandler } from "#/modules/economy/grant-jobs.model";
import { recordOfferAcceptance, type InvoiceLegal } from "./legal.model";
import { fromMinor, type Invoice, type PaymentProviderName, type PaymentStatus } from "./types";

const db = general;

const DEFAULT_TTL_MINUTES = 15;

export type OrderRow = Selectable<Orders>;

export type OrderView = {
	orderId: string;
	provider: string;
	status: PaymentStatus;
	amountMinor: number;
	currency: string;
	belkoin: number;
	payUrl: string | null;
	expiresAt: Date;
	refundedBelkoin?: number;
	refundStatus?: string;
	chargebackStatus?: string;
};

export const CHARGEBACK_STATUSES = ["none", "pending", "won", "lost"] as const;
export type ChargebackStatus = typeof CHARGEBACK_STATUSES[number];

export class PaymentError extends Error {
	constructor(public code: string) {
		super(code);
	}
}

/** Stored JSON metadata is an object by construction; anything else is ignored. */
function storedMetadata(value: JsonValue): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as JsonObject
		: {};
}

function view(row: OrderRow, extra?: Pick<OrderView, "refundedBelkoin">): OrderView {
	return {
		orderId: row.order_id,
		provider: row.provider,
		status: row.status as PaymentStatus,
		amountMinor: Number(row.amount_minor),
		currency: row.currency,
		belkoin: Number(row.belkoin),
		payUrl: row.pay_url,
		expiresAt: row.expires_at,
		refundStatus: row.refund_status,
		chargebackStatus: row.chargeback_status,
		...extra,
	};
}

function ttlMinutes(): number {
	return getEnv().PAYMENT_INVOICE_TTL_MINUTES ?? DEFAULT_TTL_MINUTES;
}

export async function createPaymentInvoice({
	nickname,
	providerName,
	amountMinor,
	currency,
	legal,
}: {
	nickname: string;
	providerName: PaymentProviderName;
	amountMinor: number;
	currency: string;
	legal: InvoiceLegal | null;
}): Promise<OrderView> {
	const provider = getProvider(providerName);
	if (!provider || !provider.isConfigured()) throw new PaymentError("PROVIDER_NOT_CONFIGURED");
	if (!provider.currencies.includes(currency)) throw new PaymentError("CURRENCY_NOT_SUPPORTED");

	const major = fromMinor(amountMinor, currency);
	const priced = await belkoinFor(major, currency);

	if (!priced) throw new PaymentError("RATE_NOT_FOUND");
	if (priced.amount < 1) throw new PaymentError("AMOUNT_TOO_SMALL");

	const orderId = nanoid(12);
	const expiresAt = new Date(Date.now() + ttlMinutes() * 60 * 1000);

	const [order] = await db.transaction().execute(async (trx) => {
		const [row] = await trx
			.insertInto("orders")
			.values({
				order_id: orderId,
				nickname,
				provider: providerName,
				amount_minor: amountMinor,
				currency,
				belkoin: priced.amount,
				rate: priced.conversion.rate,
				spread: priced.conversion.spread,
				expires_at: expiresAt,
				offer_version: legal?.offerVersion ?? null,
				offer_accepted_at: legal?.offerAcceptedAt ?? null,
				receipt_contact: legal?.receiptContact ?? null,
				receipt_contact_type: legal?.receiptContactType ?? null,
			})
			.returningAll()
			.execute();

		if (legal) {
			await recordOfferAcceptance(trx, legal, orderId, amountMinor, currency);
		}

		return [row];
	});

	let invoice: Invoice;

	try {
		invoice = await provider.createInvoice({
			orderId,
			amountMinor,
			currency,
			expiresAt,
			origin: getEnv().PUBLIC_API_URL,
			callbackUrl: `${getEnv().PUBLIC_API_URL}/payments/webhook/${providerName}`,
			returnUrl: `${getEnv().PUBLIC_API_URL}/payments/return`,
			receiptContact: legal?.receiptContact ?? null,
			receiptContactType: legal?.receiptContactType ?? null,
		});
	} catch (error) {
		await db
			.updateTable("orders")
			.set({ status: "failed", metadata: { error: error instanceof Error ? error.message : String(error) } })
			.where("order_id", "=", orderId)
			.execute();

		throw new PaymentError("PROVIDER_ERROR");
	}

	await db
		.updateTable("orders")
		.set({ provider_payment_id: invoice.providerPaymentId, pay_url: invoice.payUrl })
		.where("order_id", "=", orderId)
		.execute();

	return view({ ...order, provider_payment_id: invoice.providerPaymentId, pay_url: invoice.payUrl });
}

export async function getOrder(orderId: string): Promise<OrderRow | null> {
	const row = await db
		.selectFrom("orders")
		.selectAll()
		.where("order_id", "=", orderId)
		.executeTakeFirst();

	return row ?? null;
}

/** Manual chargeback state for provider events that arrive after settlement. */
export async function getOrderView(orderId: string): Promise<OrderView | null> {
	const row = await getOrder(orderId);
	return row ? view(row) : null;
}

export async function setChargebackStatus(
	orderId: string,
	status: ChargebackStatus,
): Promise<OrderView | null> {
	const updated = await db
		.updateTable("orders")
		.set({ chargeback_status: status })
		.where("order_id", "=", orderId)
		.returningAll()
		.executeTakeFirst();

	return updated ? view(updated) : null;
}

export async function listOrders(nickname: string, limit = 50): Promise<OrderView[]> {
	const rows = await db
		.selectFrom("orders")
		.selectAll()
		.where("nickname", "=", nickname)
		.orderBy("created_at", "desc")
		.limit(limit)
		.execute();

	return rows.map((row) => view(row));
}

/**
 * Applies a provider event. Only a pending order changes; a repeated event (or
 * a late one after a refund) returns the stored state instead of moving money.
 */
export async function settleOrder({
	provider,
	orderId,
	providerPaymentId,
	status,
	amountMinor,
	currency,
}: {
	provider: PaymentProviderName;
	orderId: string;
	providerPaymentId: string;
	status: PaymentStatus;
	amountMinor?: number;
	currency?: string;
}): Promise<OrderView | null> {
	const order = await getOrder(orderId);
	if (!order || order.provider !== provider) return null;

	const lateSuccess = order.status === "expired" && status === "succeeded";

	// Only a pending order changes. An expired order still accepts a late
	// successful payment: the provider captured the money, so the player is
	// credited instead of losing it. Repeated and post-refund events are no-ops.
	if (order.status !== "pending" && !lateSuccess) return view(order);

	if (status === "succeeded") {
		if (
			typeof amountMinor === "number"
			&& amountMinor < Number(order.amount_minor)
			&& (!currency || currency === order.currency)
		) {
			// Underpayment: never credit a partial invoice as if it were paid.
			await db
				.updateTable("orders")
				.set({
					status: "failed",
					provider_payment_id: providerPaymentId,
					metadata: { ...storedMetadata(order.metadata), underpaidMinor: amountMinor },
				})
				.where("order_id", "=", orderId)
				.execute();

			return view({ ...order, status: "failed" });
		}

		await credit(order.nickname, "BELKOIN", Number(order.belkoin), {
			reason: "payment:BELKOIN",
			orderId,
			actor: "system",
			metadata: { provider, providerPaymentId, amountMinor, currency, latePayment: lateSuccess },
		});

		if (lateSuccess) {
			sendEconomyAlert(
				`Late payment ${orderId}: ${provider} settled after expiry, ${order.belkoin} BELKOIN credited to ${order.nickname}`,
			);
		}
	}

	await db
		.updateTable("orders")
		.set({
			status,
			provider_payment_id: providerPaymentId,
			paid_at: status === "succeeded" ? new Date() : null,
			...(lateSuccess
				? { metadata: { ...storedMetadata(order.metadata), latePayment: true } }
				: {}),
		})
		.where("order_id", "=", orderId)
		.execute();

	return view({ ...order, status, provider_payment_id: providerPaymentId });
}

/** Reverses a paid invoice. Throws when the player already spent the coins. */
export async function refundPayment({
	orderId,
	actor,
	adminReason,
}: {
	orderId: string;
	actor: string;
	adminReason: string;
}): Promise<OrderView | null> {
	const order = await getOrder(orderId);
	if (!order || order.status !== "succeeded") return null;

	// Only the unspent part of this top-up is returned. Purchases made from the
	// spent part stay in place; the lot layer prevents a spend-then-refund loop.
	const refund = await refundTopup({ orderId, actor, adminReason });
	if (!refund) throw new Error("NOTHING_TO_REFUND");

	// The ledger refund is authoritative for the player balance. The acquirer
	// refund is a separate state: an unimplemented or failed provider refund must
	// stay visible as `provider_pending`, never as a silent success.
	let refundStatus = "provider_pending";
	let providerRefundId: string | null = null;

	const provider = getProvider(order.provider);

	if (provider?.refund) {
		try {
			const providerRefund = await provider.refund({
				orderId,
				providerPaymentId: order.provider_payment_id ?? "",
				amountMinor: Number(order.amount_minor),
				currency: order.currency,
				reason: adminReason,
			});

			refundStatus = "refunded";
			providerRefundId = providerRefund.providerRefundId;
		} catch {
			refundStatus = "provider_pending";
		}
	}

	await db
		.updateTable("orders")
		.set({
			status: "refunded",
			refunded_at: new Date(),
			refund_status: refundStatus,
			provider_refund_id: providerRefundId,
		})
		.where("order_id", "=", orderId)
		.execute();

	return view(
		{
			...order,
			status: "refunded",
			refund_status: refundStatus,
			provider_refund_id: providerRefundId,
		},
		{ refundedBelkoin: refund.amount },
	);
}

export const ORDER_LIST_SORTS = ["date", "amount"] as const;
export type OrderListSort = typeof ORDER_LIST_SORTS[number];
export type OrderListCursor = {
	sort: OrderListSort;
	order?: "asc" | "desc";
	/** Raw Postgres timestamp text for date sort, so microseconds survive. */
	value: string | number;
	id: number;
};

export function encodeOrderCursor(cursor: OrderListCursor): string {
	return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeOrderCursor(value: string): OrderListCursor | null {
	try {
		const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<OrderListCursor> & { created_at?: string };

		// Cursors issued before sorting was added carried `created_at`.
		if (!parsed.sort && typeof parsed.created_at === "string") {
			parsed.sort = "date";
			parsed.value = parsed.created_at;
		}

		if (parsed.sort !== "date" && parsed.sort !== "amount") return null;
		if (parsed.order !== undefined && parsed.order !== "asc" && parsed.order !== "desc") return null;
		if (typeof parsed.id !== "number" || !Number.isInteger(parsed.id)) return null;
		if (parsed.sort === "date" && (typeof parsed.value !== "string" || Number.isNaN(Date.parse(parsed.value)))) return null;
		if (parsed.sort === "amount" && typeof parsed.value !== "number") return null;

		return parsed as OrderListCursor;
	} catch {
		return null;
	}
}

/** Admin order feed with keyset pagination. */
export async function listAllOrders({
	status,
	nickname,
	provider,
	sort = "date",
	order = "desc",
	cursor,
	limit = 50,
}: {
	status?: string;
	nickname?: string;
	provider?: string;
	sort?: OrderListSort;
	order?: "asc" | "desc";
	cursor?: OrderListCursor | null;
	limit?: number;
}): Promise<{ data: Record<string, unknown>[]; meta: { hasNextPage: boolean; endCursor?: string } }> {
	const direction = order === "asc" ? "asc" : "desc";
	const sortColumn = sort === "amount" ? "belkoin" : "created_at";

	let query = db
		.selectFrom("orders")
		.selectAll()
		.select(sql<string>`"created_at"::text`.as("created_at_text"))
		.orderBy(sortColumn, direction)
		.orderBy("id", direction)
		.limit(limit + 1);

	if (status) query = query.where("status", "=", status);
	if (nickname) query = query.where("nickname", "=", nickname);
	if (provider) query = query.where("provider", "=", provider);

	if (cursor) {
		const comparator = direction === "asc" ? ">" : "<";
		const value = sort === "date"
			? sql`${cursor.value}::timestamptz`
			: cursor.value;

		query = query.where(
			sql<boolean>`(
				${sql.ref(sortColumn)} ${sql.raw(comparator)} ${value}
				or (${sql.ref(sortColumn)} = ${value} and "id" ${sql.raw(comparator)} ${cursor.id})
			)`,
		);
	}

	const rows = await query.execute();
	const hasNextPage = rows.length > limit;
	if (hasNextPage) rows.pop();

	const lots = rows.length > 0
		? await db
			.selectFrom("wallet_lots")
			.select(["source_order_id", "remaining"])
			.where("kind", "=", "topup")
			.where("source_order_id", "in", rows.map((row) => row.order_id))
			.execute()
		: [];
	const refundableByOrder = new Map(lots.map((lot) => [lot.source_order_id, Number(lot.remaining)]));

	const last = rows[rows.length - 1];

	return {
		data: rows.map((row) => ({
			id: Number(row.id),
			orderId: row.order_id,
			nickname: row.nickname,
			provider: row.provider,
			status: row.status,
			amountMinor: Number(row.amount_minor),
			currency: row.currency,
			belkoin: Number(row.belkoin),
			refundableBelkoin: refundableByOrder.get(row.order_id) ?? 0,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			paidAt: row.paid_at,
			refundedAt: row.refunded_at,
			refundStatus: row.refund_status,
			chargebackStatus: row.chargeback_status,
		})),
		meta: {
			hasNextPage,
			endCursor: last
				? encodeOrderCursor({
					sort,
					order,
					value: sort === "date" ? last.created_at_text : Number(last.belkoin),
					id: Number(last.id),
				})
				: undefined,
		},
	};
}

registerGrantHandler("payment.settle", async (payload) => {
	const order = await settleOrder({
		provider: payload.provider as PaymentProviderName,
		orderId: String(payload.orderId),
		providerPaymentId: String(payload.providerPaymentId),
		status: payload.status as PaymentStatus,
		amountMinor: typeof payload.amountMinor === "number" ? payload.amountMinor : undefined,
		currency: typeof payload.currency === "string" ? payload.currency : undefined,
	});

	if (!order) throw new Error("ORDER_NOT_FOUND");
});

/** Pending invoices past their TTL are closed; a late success still credits. */
export async function expireOrders(): Promise<number> {
	const result = await db
		.updateTable("orders")
		.set({ status: "expired" })
		.where("status", "=", "pending")
		.where("expires_at", "<", new Date())
		.executeTakeFirst();

	return Number(result.numUpdatedRows ?? 0);
}

export async function recordPaymentEvent({
	provider,
	eventId,
	orderId,
	signatureValid,
	payload,
	error,
}: {
	provider: string;
	eventId?: string;
	orderId?: string;
	signatureValid: boolean;
	payload: unknown;
	error?: string;
}): Promise<void> {
	await db
		.insertInto("payment_events")
		.values({
			provider,
			provider_event_id: eventId ?? null,
			order_id: orderId ?? null,
			signature_valid: signatureValid,
			payload: (payload ?? {}) as JsonValue,
			error: error ?? null,
			processed_at: error ? null : new Date(),
		})
		.onConflict((oc) => oc.columns(["provider", "provider_event_id"]).doNothing())
		.execute();
}
