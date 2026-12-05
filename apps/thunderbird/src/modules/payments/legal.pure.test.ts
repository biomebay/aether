import { describe, expect, it } from "bun:test";
import {
	checkPaymentEligibility,
	isOfferAcceptanceValid,
	isReceiptContactValid,
} from "./legal.pure";

const base = {
	ageBand: "18+" as const,
	consentActive: false,
	purchasesBlocked: false,
	amountMinor: 10_000,
	dailyLimitMinor: null,
	monthlyLimitMinor: null,
	dailySpentMinor: 0,
	monthlySpentMinor: 0,
};

describe("checkPaymentEligibility", () => {
	it("allows adults without consent or limits", () => {
		expect(checkPaymentEligibility(base)).toEqual({ ok: true });
	});

	it("blocks a blocked account", () => {
		expect(checkPaymentEligibility({ ...base, purchasesBlocked: true })).toEqual({
			ok: false,
			code: "PURCHASES_BLOCKED",
		});
	});

	it("requires consent for a minor", () => {
		expect(checkPaymentEligibility({ ...base, ageBand: "14-17" })).toEqual({
			ok: false,
			code: "PARENTAL_CONSENT_REQUIRED",
		});
	});

	it("blocks a consented minor without configured limits", () => {
		expect(checkPaymentEligibility({
			...base,
			ageBand: "14-17",
			consentActive: true,
		})).toEqual({ ok: false, code: "PURCHASE_LIMIT_EXCEEDED" });
	});

	it("enforces daily and monthly limits for a minor", () => {
		const input = {
			...base,
			ageBand: "<14" as const,
			consentActive: true,
			dailyLimitMinor: 50_000,
			monthlyLimitMinor: 100_000,
			dailySpentMinor: 45_000,
			monthlySpentMinor: 45_000,
		};

		expect(checkPaymentEligibility(input)).toEqual({
			ok: false,
			code: "PURCHASE_LIMIT_EXCEEDED",
		});
		expect(checkPaymentEligibility({ ...input, dailySpentMinor: 0 })).toEqual({ ok: true });
		expect(checkPaymentEligibility({ ...input, dailySpentMinor: 0, monthlySpentMinor: 95_000 })).toEqual({
			ok: false,
			code: "PURCHASE_LIMIT_EXCEEDED",
		});
	});
});

describe("isOfferAcceptanceValid", () => {
	const now = new Date("2026-12-06T12:00:00.000Z");

	it("accepts a recent acceptance of an effective offer", () => {
		expect(isOfferAcceptanceValid({
			offerEffectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
			acceptedAt: new Date("2026-12-06T11:55:00.000Z"),
			now,
		})).toBe(true);
	});

	it("rejects a stale acceptance", () => {
		expect(isOfferAcceptanceValid({
			offerEffectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
			acceptedAt: new Date("2026-12-06T11:00:00.000Z"),
			now,
		})).toBe(false);
	});

	it("rejects an acceptance before the offer was effective", () => {
		expect(isOfferAcceptanceValid({
			offerEffectiveFrom: new Date("2026-12-06T11:56:00.000Z"),
			acceptedAt: new Date("2026-12-06T11:55:00.000Z"),
			now,
		})).toBe(false);
	});

	it("rejects a future acceptance", () => {
		expect(isOfferAcceptanceValid({
			offerEffectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
			acceptedAt: new Date("2026-12-06T12:02:00.000Z"),
			now,
		})).toBe(false);
	});
});

describe("isReceiptContactValid", () => {
	it("accepts email and phone", () => {
		expect(isReceiptContactValid("email", "player@example.com")).toBe(true);
		expect(isReceiptContactValid("phone", "+7 999 123-45-67")).toBe(true);
	});

	it("rejects malformed contacts", () => {
		expect(isReceiptContactValid("email", "not-an-email")).toBe(false);
		expect(isReceiptContactValid("phone", "12")).toBe(false);
	});
});
