import { describe, expect, it } from "bun:test";
import { isSellableForFiat } from "./compliance";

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
