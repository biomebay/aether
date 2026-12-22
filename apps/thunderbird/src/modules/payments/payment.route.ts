import Elysia, { t, type Context } from "elysia";
import { defineRequiredUser } from "#/lib/define";
import { validatePermission } from "#/lib/validators";
import { createAdminActivityLog } from "#/modules/private/private.model";
import { enqueueGrantJob } from "#/modules/economy/grant-jobs.model";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import {
	PaymentError,
	createPaymentInvoice,
	getOrder,
	getOrderView,
	listOrders,
	recordPaymentEvent,
	refundPayment,
	settleOrder,
} from "./orders.model";
import { PROVIDER_NAMES, type WebhookEvent } from "./types";
import { getProvider, listProviders } from "./providers";
import { getEnv } from "#/shared/env";
import { belkoinFor } from "#/modules/economy/rates.model";
import { authorizeInvoice, getCurrentOffer, getProviderEnabled, LegalError } from "./legal.model";
import { fromMinor } from "./types";
import { withData, withError } from "#/shared/schemas";
import type { OrderView } from "./orders.model";

const orderSchema = t.Object({
	orderId: t.String(),
	provider: t.String(),
	status: t.String(),
	amountMinor: t.Number(),
	currency: t.String(),
	belkoin: t.Number(),
	payUrl: t.Nullable(t.String()),
	expiresAt: t.String(),
	refundedBelkoin: t.Optional(t.Number()),
	refundStatus: t.Optional(t.String()),
	chargebackStatus: t.Optional(t.String()),
});

/** `expiresAt` is a Date in the model, an ISO string on the wire. */
function toOrderDto(order: OrderView) {
	return { ...order, expiresAt: new Date(order.expiresAt).toISOString() };
}

const invoiceSchema = t.Object({
	provider: t.UnionEnum(PROVIDER_NAMES),
	amountMinor: t.Integer({ minimum: 1, maximum: 100_000_000_000 }),
	currency: t.UnionEnum(["RUB"]),
	offerVersion: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
	offerAcceptedAt: t.Optional(t.String({ maxLength: 64 })),
	receiptContact: t.Optional(t.String({ maxLength: 200 })),
	receiptContactType: t.Optional(t.UnionEnum(["email", "phone"])),
});

const hashValue = (value: string | null | undefined) =>
	value ? new Bun.CryptoHasher("sha256").update(value).digest("hex") : null;

function page(title: string, body: string): string {
	return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#0a0a0a;color:#f5f5f5;display:grid;place-items:center;min-height:100vh}
  main{background:#171717;border:1px solid #2a2a2a;border-radius:16px;padding:24px;max-width:420px;width:calc(100% - 32px)}
  h1{font-size:20px;margin:0 0 12px}
  p{margin:6px 0;color:#a3a3a3}
  b{color:#f5f5f5}
  form{display:inline-block;margin:12px 8px 0 0}
  button{font:inherit;padding:8px 16px;border-radius:10px;border:0;cursor:pointer}
  .pay{background:#f5f5f5;color:#0a0a0a}
  .cancel{background:#262626;color:#f5f5f5}
</style></head><body><main>${body}</main></body></html>`;
}

const fakeCheckout = new Elysia()
	.use(validatePermission("economy.write"))
	.get("/fake/:orderId", async ({ params, set, status }) => {
		const order = await getOrder(params.orderId);

		if (!order || order.provider !== "fake") return status(404, wrapError("ORDER_NOT_FOUND"));

		set.headers["content-type"] = "text/html; charset=utf-8";

		if (order.status !== "pending") {
			return page("Тестовый платёж", `<h1>Заказ ${order.order_id}</h1><p>Статус: <b>${order.status}</b></p>`);
		}

		return page(
			"Тестовый платёж",
			`<h1>Тестовый платёж</h1>
			<p>Игрок: <b>${order.nickname}</b></p>
			<p>Сумма: <b>${order.amount_minor} ${order.currency} (minor)</b></p>
			<p>К начислению: <b>${order.belkoin} BELKOIN</b></p>
			<form method="post" action="/payments/fake/${order.order_id}/pay">
				<button class="pay" type="submit">Оплатить</button>
			</form>
			<form method="post" action="/payments/fake/${order.order_id}/cancel">
				<button class="cancel" type="submit">Отменить</button>
			</form>`,
		);
	})
	.post("/fake/:orderId/pay", async ({ params, status }) => {
		const order = await getOrder(params.orderId);
		if (!order || order.provider !== "fake") return status(404, wrapError("ORDER_NOT_FOUND"));

		const result = await settleOrder({
			provider: "fake",
			orderId: order.order_id,
			providerPaymentId: `fake:${order.order_id}`,
			status: "succeeded",
			amountMinor: Number(order.amount_minor),
			currency: order.currency,
		});

		return { data: result };
	}, {
		afterResponse: ({ nickname: initiator, params }) => {
			void createAdminActivityLog({
				event: "payment.fake.succeeded",
				initiator,
				severity: "warning",
				metadata: { orderId: params.orderId },
			});
		},
	})
	.post("/fake/:orderId/cancel", async ({ params, status }) => {
		const order = await getOrder(params.orderId);
		if (!order || order.provider !== "fake") return status(404, wrapError("ORDER_NOT_FOUND"));

		const result = await settleOrder({
			provider: "fake",
			orderId: order.order_id,
			providerPaymentId: `fake:${order.order_id}`,
			status: "failed",
		});

		return { data: result };
	});

const publicPayments = new Elysia()
	.get("/quote", async ({ query, status }) => {
		const priced = await belkoinFor(fromMinor(query.amountMinor, query.currency), query.currency);
		if (!priced) return status(400, wrapError("RATE_NOT_FOUND"));

		return {
			data: {
				amountMinor: query.amountMinor,
				currency: query.currency,
				belkoin: priced.amount,
				rate: priced.conversion.rate,
			},
		};
	}, {
		query: t.Object({
			amountMinor: t.Integer({ minimum: 1, maximum: 100_000_000_000 }),
			currency: t.UnionEnum(["RUB"]),
		}),
		response: {
			200: withData(t.Object({
				amountMinor: t.Number(),
				currency: t.String(),
				belkoin: t.Number(),
				rate: t.Number(),
			})),
			400: withError(t.Literal("RATE_NOT_FOUND")),
		},
		detail: { summary: buildRouteSummary("Quote a top-up amount") },
	})
	.get("/offers/current", async () => {
		const offer = await getCurrentOffer();

		return {
			data: offer
				? {
					version: offer.version,
					effectiveFrom: new Date(offer.effective_from).toISOString(),
					textUrl: offer.text_url,
				}
				: null,
		};
	}, {
		response: {
			200: withData(t.Nullable(t.Object({
				version: t.String(),
				effectiveFrom: t.String(),
				textUrl: t.Nullable(t.String()),
			}))),
		},
		detail: { summary: buildRouteSummary("Get the current store offer") },
	})
	.get("/return", async ({ query }) => {
		const order = query.orderId ? await getOrder(query.orderId) : null;
		const target = new URL("/store/cart", getEnv().PUBLIC_APP_URL);

		target.searchParams.set("payment", order?.status ?? "unknown");
		if (query.orderId) target.searchParams.set("orderId", query.orderId);

		return Response.redirect(target.toString(), 302);
	}, {
		query: t.Object({
			orderId: t.Optional(t.String({ maxLength: 64 })),
		}),
		detail: { summary: buildRouteSummary("Return from a payment provider") },
	});

const invoices = new Elysia()
	.use(defineRequiredUser())
	.get("/providers", async () => ({ data: await listProviders() }), {
		response: {
			200: withData(t.Array(t.Object({
				name: t.String(),
				currencies: t.Array(t.String()),
				configured: t.Boolean(),
			}))),
		},
		detail: { summary: buildRouteSummary("List payment providers") },
	})
	.post("/invoice", async ({ body, nickname, request, status }) => {
		try {
			if (!(await getProviderEnabled(body.provider))) {
				return status(400, wrapError("PROVIDER_DISABLED"));
			}

			const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
			const ip = forwarded ?? request.headers.get("x-real-ip") ?? "";
			const userAgent = request.headers.get("user-agent") ?? "";

			const legal = await authorizeInvoice({
				nickname,
				provider: body.provider,
				amountMinor: body.amountMinor,
				currency: body.currency,
				offerVersion: body.offerVersion,
				offerAcceptedAt: body.offerAcceptedAt,
				receiptContact: body.receiptContact,
				receiptContactType: body.receiptContactType,
				ipHash: hashValue(ip),
				userAgentHash: hashValue(userAgent),
			});

			const order = await createPaymentInvoice({
				nickname,
				providerName: body.provider,
				amountMinor: body.amountMinor,
				currency: body.currency,
				legal,
			});

			return { data: toOrderDto(order) };
		} catch (error) {
			if (error instanceof LegalError) return status(400, wrapError(error.code));
			if (error instanceof PaymentError) return status(400, wrapError(error.code));

			throw error;
		}
	}, {
		body: invoiceSchema,
		response: {
			200: withData(orderSchema),
			400: withError(t.String()),
		},
		detail: { summary: buildRouteSummary("Create a payment invoice") },
	})
	.get("/orders", async ({ nickname }) => {
		const data = await listOrders(nickname);
		return { data: data.map(toOrderDto) };
	}, {
		response: {
			200: withData(t.Array(orderSchema)),
		},
		detail: { summary: buildRouteSummary("List my payment orders") },
	})
	.get("/orders/:orderId", async ({ nickname, params, status }) => {
		const row = await getOrder(params.orderId);

		if (!row || row.nickname.toLowerCase() !== nickname.toLowerCase()) {
			return status(404, wrapError("ORDER_NOT_FOUND"));
		}

		const order = await getOrderView(params.orderId);
		if (!order) return status(404, wrapError("ORDER_NOT_FOUND"));

		return { data: toOrderDto(order) };
	}, {
		params: t.Object({ orderId: t.String({ minLength: 1, maxLength: 64 }) }),
		response: {
			200: withData(orderSchema),
			404: withError(t.Literal("ORDER_NOT_FOUND")),
		},
		detail: { summary: buildRouteSummary("Get one of my payment orders") },
	});

const refunds = new Elysia()
	.use(validatePermission("economy.write"))
	.post("/orders/:orderId/refund", async ({ params, nickname, body, status }) => {
		try {
			const result = await refundPayment({
				orderId: params.orderId,
				actor: nickname,
				adminReason: body.reason,
			});

			if (!result) return status(404, wrapError("ORDER_NOT_FOUND"));

			return { data: toOrderDto(result) };
		} catch (error) {
			if (error instanceof Error && error.message === "INSUFFICIENT_FUNDS") {
				return status(400, wrapError("INSUFFICIENT_FUNDS"));
			}

			if (error instanceof Error && error.message === "NOTHING_TO_REFUND") {
				return status(400, wrapError("NOTHING_TO_REFUND"));
			}

			throw error;
		}
	}, {
		body: t.Object({ reason: t.String({ minLength: 3, maxLength: 200 }) }),
		response: {
			200: withData(orderSchema),
			400: withError(t.Union([t.Literal("INSUFFICIENT_FUNDS"), t.Literal("NOTHING_TO_REFUND")])),
			404: withError(t.Literal("ORDER_NOT_FOUND")),
		},
		afterResponse: ({ permission, nickname: initiator, params, body }) => {
			void createAdminActivityLog({
				event: permission,
				initiator,
				severity: "warning",
				metadata: { orderId: params.orderId, adminReason: body.reason },
			});
		},
		detail: { summary: buildRouteSummary("Refund a payment") },
	});

export const paymentWebhook = new Elysia()
	.post("/webhook/:provider", async (ctx) => {
		const { params, status } = ctx;
		const provider = getProvider(params.provider);

		if (!provider || !provider.isConfigured()) return status(404, wrapError("PROVIDER_NOT_FOUND"));
		if (!(await getProviderEnabled(params.provider))) return status(503, wrapError("PROVIDER_DISABLED"));

		let event: WebhookEvent | null;

		try {
			event = await provider.verifyWebhook(ctx as Context);
		} catch (error) {
			await recordPaymentEvent({
				provider: provider.name,
				signatureValid: false,
				payload: ctx.body,
				error: error instanceof Error ? error.message : String(error),
			});

			return status(400, wrapError("WEBHOOK_FAILED"));
		}

		if (!event) {
			await recordPaymentEvent({
				provider: provider.name,
				signatureValid: false,
				payload: ctx.body,
				error: "INVALID_SIGNATURE",
			});

			return status(401, wrapError("INVALID_SIGNATURE"));
		}

		await recordPaymentEvent({
			provider: provider.name,
			eventId: event.eventId,
			orderId: event.orderId,
			signatureValid: true,
			payload: ctx.body,
		});

		try {
			const order = await settleOrder({
				provider: provider.name,
				orderId: event.orderId,
				providerPaymentId: event.providerPaymentId,
				status: event.status,
				amountMinor: event.amountMinor,
				currency: event.currency,
			});

			if (!order) return status(404, wrapError("ORDER_NOT_FOUND"));

			return { data: { status: order.status } };
		} catch (error) {
			// A transient database failure must not lose a paid invoice: retry
			// through the outbox and let the provider retry as well.
			await enqueueGrantJob({
				orderId: event.orderId,
				kind: "payment.settle",
				payload: {
					provider: provider.name,
					orderId: event.orderId,
					providerPaymentId: event.providerPaymentId,
					status: event.status,
					amountMinor: event.amountMinor,
					currency: event.currency,
				},
			});

			throw error;
		}
	}, {
		detail: { summary: buildRouteSummary("Payment provider webhook") },
	});

export const payments = new Elysia()
	.group("/payments", (app) => app
		.use(publicPayments)
		.use(invoices)
		.use(refunds)
		.use(fakeCheckout)
		.use(paymentWebhook)
	);
