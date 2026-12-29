import { describe, expect, it } from "bun:test";
import {
	getStoreItemComplianceError,
	storeItemCreateSchema,
	storeItemEditSchema,
} from "@repo/shared/schemas/store";

const createBody = {
	title: "Prefix",
	description: null,
	price: "2",
	type: "donate",
	value: "prefix_biom",
	currency: "BELKOIN",
	imageUrl: null,
	command: null,
	refund_cmd: null,
	content: {},
};

describe("store item compliance schemas", () => {
	it("defaults new items to no impact and not sellable", () => {
		const result = storeItemCreateSchema.parse(createBody);

		expect(result.gameplay_impact).toBe("none");
		expect(result.sellable_for_fiat).toBe(false);
	});

	it("accepts an explicitly sellable cosmetic BELKOIN item", () => {
		const result = storeItemCreateSchema.parse({
			...createBody,
			gameplay_impact: "cosmetic",
			sellable_for_fiat: true,
		});

		expect(result.gameplay_impact).toBe("cosmetic");
		expect(result.sellable_for_fiat).toBe(true);
	});

	it("accepts the kit category and a non-sellable advantage kit", () => {
		const result = storeItemCreateSchema.safeParse({
			...createBody,
			type: "kit",
			value: "starter_bundle",
			gameplay_impact: "advantage",
			sellable_for_fiat: false,
		});

		expect(result.success).toBe(true);
	});

	it("rejects advantage items outside the kit category even when hidden", () => {
		const result = storeItemCreateSchema.safeParse({
			...createBody,
			gameplay_impact: "advantage",
			sellable_for_fiat: false,
		});

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.issues[0]?.path).toEqual(["gameplay_impact"]);
		}
	});

	it("rejects an advantage item marked sellable", () => {
		const result = storeItemCreateSchema.safeParse({
			...createBody,
			type: "kit",
			gameplay_impact: "advantage",
			sellable_for_fiat: true,
		});

		expect(result.success).toBe(false);
	});

	it("rejects a CHARISM item marked sellable", () => {
		const result = storeItemCreateSchema.safeParse({
			...createBody,
			currency: "CHARISM",
			gameplay_impact: "cosmetic",
			sellable_for_fiat: true,
		});

		expect(result.success).toBe(false);
	});

	it("accepts compliance fields in an edit patch", () => {
		const result = storeItemEditSchema.parse([
			{ field: "gameplay_impact", value: "cosmetic" },
			{ field: "sellable_for_fiat", value: true },
		]);

		expect(result).toEqual([
			{ field: "gameplay_impact", value: "cosmetic" },
			{ field: "sellable_for_fiat", value: true },
		]);
	});

	it("accepts the kit category in an edit patch", () => {
		const result = storeItemEditSchema.parse([
			{ field: "type", value: "kit" },
		]);

		expect(result).toEqual([{ field: "type", value: "kit" }]);
	});

	it("rejects invalid compliance values in an edit patch", () => {
		const result = storeItemEditSchema.safeParse([
			{ field: "sellable_for_fiat", value: "yes" },
		]);

		expect(result.success).toBe(false);
	});

	it("checks compliance against the merged item state", () => {
		expect(getStoreItemComplianceError({
			type: "donate",
			gameplay_impact: "advantage",
			sellable_for_fiat: false,
			currency: "BELKOIN",
		})).toBe("Advantage items must be kits");

		expect(getStoreItemComplianceError({
			type: "donate",
			gameplay_impact: "advantage",
			sellable_for_fiat: true,
			currency: "BELKOIN",
		})).toBe("Advantage items must be kits");

		expect(getStoreItemComplianceError({
			type: "kit",
			gameplay_impact: "advantage",
			sellable_for_fiat: true,
			currency: "BELKOIN",
		})).toBe("Advantage items cannot be sold for fiat");

		expect(getStoreItemComplianceError({
			type: "cosmetic",
			gameplay_impact: "cosmetic",
			sellable_for_fiat: true,
			currency: "CHARISM",
		})).toBe("Only BELKOIN items can be sold for fiat");

		expect(getStoreItemComplianceError({
			type: "cosmetic",
			gameplay_impact: "cosmetic",
			sellable_for_fiat: true,
			currency: "BELKOIN",
		})).toBeNull();
	});

	it("allows editing an unchanged legacy hidden advantage row", () => {
		expect(getStoreItemComplianceError({
			type: "donate",
			gameplay_impact: "advantage",
			sellable_for_fiat: false,
			currency: "CHARISM",
		}, {
			type: "donate",
			gameplay_impact: "advantage",
		})).toBeNull();
	});
});
