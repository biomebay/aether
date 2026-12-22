import Elysia, { t } from "elysia";
import { validatePermission } from "#/lib/validators";
import { wrapError } from "@repo/shared/lib/helpers";
import { buildRouteSummary } from "#/lib/routes";
import { refundOrder, type RefundResult } from "./economy.model";
import { createAdminActivityLog } from "../private.model";
import { withData, withError } from "#/shared/schemas";

const bodySchema = t.Object({
	orderId: t.String({ minLength: 1, maxLength: 64 }),
	reason: t.String({ minLength: 3, maxLength: 200 }),
});

export const economyRefund = new Elysia()
	.use(validatePermission("economy.write"))
	.post("/refund", async ({ body, nickname: actor, status }) => {
		let refunded: RefundResult[] | null;

		try {
			refunded = await refundOrder({
				orderId: body.orderId,
				adminReason: body.reason,
				actor,
			});
		} catch (error) {
			if (error instanceof Error && error.message === "CHARISM_REFUND_MANUAL") {
				return status(400, wrapError("CHARISM_REFUND_MANUAL"));
			}

			throw error;
		}

		if (!refunded) return status(404, wrapError("ORDER_NOT_FOUND"));

		return { data: { orderId: body.orderId, refunded } };
	}, {
		body: bodySchema,
		response: {
			200: withData(t.Object({
				orderId: t.String(),
				refunded: t.Array(t.Object({
					currency: t.String(),
					amount: t.Number(),
					balance: t.Number(),
					duplicate: t.Boolean(),
				})),
			})),
			400: withError(t.Literal("CHARISM_REFUND_MANUAL")),
			404: withError(t.Literal("ORDER_NOT_FOUND")),
		},
		afterResponse: ({ permission, nickname: initiator, body }) => {
			void createAdminActivityLog({
				event: permission,
				initiator,
				severity: "warning",
				metadata: { orderId: body.orderId, adminReason: body.reason },
			});
		},
		detail: {
			summary: buildRouteSummary("Refund a game order"),
		},
	});
