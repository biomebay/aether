import { describe, expect, it } from "bun:test";
import { checkStoreKitLimit, isSellableForFiat } from "./compliance";

describe("isSellableForFiat", () => {
	it("allows explicitly sellable cosmetic items", () => {
		expect(isSellableForFiat({ gameplayImpact: "cosmetic", sellableForFiat: true })).toBe(true);
	});

	it("allows explicitly sellable items with no gameplay impact", () => {
		expect(isSellableForFiat({ gameplayImpact: "none", sellableForFiat: true })).toBe(true);
	});

	it("blocks advantage items even when marked sellable", () => {
		expect(isSellableForFiat({ gameplayImpact: "advantage", sellableForFiat: true })).toBe(false);
	});

	it("blocks items that were not explicitly marked sellable", () => {
		expect(isSellableForFiat({ gameplayImpact: "cosmetic", sellableForFiat: false })).toBe(false);
	});
});

describe("checkStoreKitLimit", () => {
	it("allows the first 16 kits and blocks the 17th", () => {
		expect(checkStoreKitLimit(0)).toBeNull();
		expect(checkStoreKitLimit(15)).toBeNull();
		expect(checkStoreKitLimit(16)).toBe("STORE_KIT_LIMIT");
		expect(checkStoreKitLimit(17)).toBe("STORE_KIT_LIMIT");
	});
});
