export const AGE_BANDS = ["<14", "14-17", "18+"] as const;
export type AgeBand = typeof AGE_BANDS[number];

export const RECEIPT_CONTACT_TYPES = ["email", "phone"] as const;
export type ReceiptContactType = typeof RECEIPT_CONTACT_TYPES[number];

export type PaymentIneligibleCode =
	| "PURCHASES_BLOCKED"
	| "PARENTAL_CONSENT_REQUIRED"
	| "PURCHASE_LIMIT_EXCEEDED";

export type PaymentEligibilityInput = {
	ageBand: AgeBand;
	consentActive: boolean;
	purchasesBlocked: boolean;
	amountMinor: number;
	dailyLimitMinor: number | null;
	monthlyLimitMinor: number | null;
	dailySpentMinor: number;
	monthlySpentMinor: number;
};

export type PaymentEligibility =
	| { ok: true }
	| { ok: false; code: PaymentIneligibleCode };

/**
 * The legal floor for a top-up. Adults need no consent and no limits. Minors
 * need an active parental consent and an explicit limit; a null limit is a
 * block, not "unlimited". This keeps an unconfigured minor safe by default.
 */
export function checkPaymentEligibility(input: PaymentEligibilityInput): PaymentEligibility {
	if (input.purchasesBlocked) return { ok: false, code: "PURCHASES_BLOCKED" };

	if (input.ageBand === "18+") return { ok: true };

	if (!input.consentActive) return { ok: false, code: "PARENTAL_CONSENT_REQUIRED" };

	if (input.dailyLimitMinor === null || input.monthlyLimitMinor === null) {
		return { ok: false, code: "PURCHASE_LIMIT_EXCEEDED" };
	}

	if (input.dailySpentMinor + input.amountMinor > input.dailyLimitMinor) {
		return { ok: false, code: "PURCHASE_LIMIT_EXCEEDED" };
	}

	if (input.monthlySpentMinor + input.amountMinor > input.monthlyLimitMinor) {
		return { ok: false, code: "PURCHASE_LIMIT_EXCEEDED" };
	}

	return { ok: true };
}

/** The offer must be in effect before the accepted moment and recent. */
export function isOfferAcceptanceValid({
	offerEffectiveFrom,
	acceptedAt,
	now = new Date(),
	maxAgeMinutes = 30,
}: {
	offerEffectiveFrom: Date;
	acceptedAt: Date;
	now?: Date;
	maxAgeMinutes?: number;
}): boolean {
	if (Number.isNaN(acceptedAt.getTime())) return false;
	if (acceptedAt.getTime() > now.getTime() + 60_000) return false;
	if (now.getTime() - acceptedAt.getTime() > maxAgeMinutes * 60_000) return false;

	return offerEffectiveFrom.getTime() <= acceptedAt.getTime();
}

export function isReceiptContactValid(type: ReceiptContactType, value: string): boolean {
	const trimmed = value.trim();

	if (type === "email") {
		return trimmed.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
	}

	return trimmed.length <= 32 && /^\+?[0-9][0-9\s()-]{6,20}$/.test(trimmed);
}
