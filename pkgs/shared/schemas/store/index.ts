import * as z from "zod";
import {
	editorFieldSchema,
	GAME_CURRENCIES,
	GAMEPLAY_IMPACTS,
	nullableStoreCommandSchema,
	STORE_TYPES,
	storeItemSchema,
	storePriceStringSchema,
} from "./payment";
import type { JsonValue } from "@gen/db/general";

export type StoreItemComplianceInput = {
	type: string;
	gameplay_impact: string;
	sellable_for_fiat: boolean;
	currency: string;
};

export type StoreItemCompliancePrevious = Pick<StoreItemComplianceInput, "type" | "gameplay_impact">;

export function getStoreItemComplianceError(
	item: StoreItemComplianceInput,
	previous?: StoreItemCompliancePrevious,
): string | null {
	// Legacy hidden rows predate the kit rule. Allow editing their other fields
	// without forcing a semantic rewrite, but reject introducing this state.
	const advantageChanged = !previous
		|| item.gameplay_impact !== previous.gameplay_impact
		|| item.type !== previous.type;

	if (advantageChanged && item.gameplay_impact === "advantage" && item.type !== "kit") {
		return "Advantage items must be kits";
	}

	if (!item.sellable_for_fiat) return null;
	if (item.gameplay_impact !== "none" && item.gameplay_impact !== "cosmetic") {
		return "Advantage items cannot be sold for fiat";
	}
	if (item.currency !== "BELKOIN") {
		return "Only BELKOIN items can be sold for fiat";
	}
	return null;
}

const fields = storeItemSchema.pick({
	title: true,
	description: true,
	imageUrl: true,
	type: true,
	command: true,
	refund_cmd: true,
	value: true,
	currency: true,
	price: true,
	gameplay_impact: true,
	sellable_for_fiat: true,
	content: true,
});

export const EDITABLE_FIELDS = Object.keys(fields.shape) as (keyof typeof fields.shape)[];

export const storeItemEditSchema = z.array(
	z
		.object({
			field: z.enum(EDITABLE_FIELDS),
			value: z.union([z.boolean(), z.number(), z.string(), z.stringbool(), z.null(), editorFieldSchema]),
		})
		.superRefine(({ field, value }, ctx) => {
			const validator = fields.shape[field];
			const result = validator.safeParse(value);

			if (!result.success) {
				const issue = result.error.issues[0];

				if (issue) {
					ctx.addIssue({
						path: ["value"],
						code: "custom",
						message: issue.message,
					});
				}
			}
		}),
);

export const storeItemCreateSchema = z.object({
	title: z.string().trim().min(1),
	description: z.string().nullable(),
	price: storePriceStringSchema,
	type: z.enum(STORE_TYPES),
	value: z.string().trim().min(1),
	currency: z.enum(GAME_CURRENCIES),
	imageUrl: z.string().optional().nullable(),
	command: nullableStoreCommandSchema,
	refund_cmd: nullableStoreCommandSchema.optional(),
	gameplay_impact: z.enum(GAMEPLAY_IMPACTS).default("none"),
	sellable_for_fiat: z.boolean().default(false),
	content: z
		.object({})
		.loose()
		.transform((v) => v as JsonValue),
	}).superRefine((item, ctx) => {
		const message = getStoreItemComplianceError(item);
		if (message) {
			ctx.addIssue({
				code: "custom",
				path: message === "Advantage items must be kits"
					? ["gameplay_impact"]
					: ["sellable_for_fiat"],
				message,
			});
		}
	});
