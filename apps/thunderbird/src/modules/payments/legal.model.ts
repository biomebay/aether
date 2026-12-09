import { sql, type Transaction } from "kysely";
import { general } from "#/shared/database/general-db";
import type { DB, JsonObject } from "@gen/db/general";
import {
	AGE_BANDS,
	checkPaymentEligibility,
	isOfferAcceptanceValid,
	isReceiptContactValid,
	type AgeBand,
	type ReceiptContactType,
} from "./legal.pure";

export class LegalError extends Error {
	constructor(public code: string) {
		super(code);
	}
}

export type AccountLegalView = {
	accountId: number;
	nickname: string;
	ageBand: AgeBand | null;
	purchasesBlocked: boolean;
	dailyLimitMinor: number | null;
	monthlyLimitMinor: number | null;
	consentActive: boolean;
	consentVersion: string | null;
};

export type InvoiceLegal = {
	accountId: number;
	ageBand: AgeBand;
	offerVersion: string;
	offerAcceptedAt: Date;
	receiptContact: string;
	receiptContactType: ReceiptContactType;
	ipHash: string | null;
	userAgentHash: string | null;
};

async function findAccount(nickname: string) {
	return await general
		.selectFrom("accounts")
		.select(["id", "nickname"])
		.where("lower_nickname", "=", nickname.toLowerCase())
		.executeTakeFirst();
}

export async function getAccountLegal(nickname: string): Promise<AccountLegalView | null> {
	const account = await findAccount(nickname);
	if (!account) return null;

	const [legal, consent] = await Promise.all([
		general
			.selectFrom("account_legal")
			.selectAll()
			.where("account_id", "=", account.id)
			.executeTakeFirst(),
		general
			.selectFrom("parental_consents")
			.select(["version"])
			.where("account_id", "=", account.id)
			.where("revoked_at", "is", null)
			.orderBy("confirmed_at", "desc")
			.limit(1)
			.executeTakeFirst(),
	]);

	return {
		accountId: account.id,
		nickname: account.nickname,
		ageBand: legal ? (legal.age_band as AgeBand) : null,
		// A missing legal row means "age not confirmed yet"; the invoice flow
		// collects it once. An explicitly blocked account always has a row.
		purchasesBlocked: legal ? Boolean(legal.purchases_blocked) : false,
		dailyLimitMinor: legal?.daily_limit_minor == null ? null : Number(legal.daily_limit_minor),
		monthlyLimitMinor: legal?.monthly_limit_minor == null ? null : Number(legal.monthly_limit_minor),
		consentActive: Boolean(consent),
		consentVersion: consent?.version ?? null,
	};
}

export async function setAgeBand(nickname: string, ageBand: string): Promise<AccountLegalView> {
	const allowed = AGE_BANDS as readonly string[];
	if (!allowed.includes(ageBand)) throw new LegalError("INVALID_AGE_BAND");

	const account = await findAccount(nickname);
	if (!account) throw new LegalError("ACCOUNT_NOT_FOUND");

	await general
		.insertInto("account_legal")
		.values({
			account_id: account.id,
			age_band: ageBand as AgeBand,
			purchases_blocked: false,
			daily_limit_minor: null,
			monthly_limit_minor: null,
		})
		.onConflict((oc) => oc.column("account_id").doUpdateSet({
			age_band: ageBand as AgeBand,
			updated_at: new Date(),
		}))
		.execute();

	return (await getAccountLegal(nickname))!;
}

export async function setParentalConsent(
	nickname: string,
	input: { version: string; textHash: string; confirmedBy: string; metadata?: JsonObject },
): Promise<void> {
	const account = await findAccount(nickname);
	if (!account) throw new LegalError("ACCOUNT_NOT_FOUND");

	await general
		.insertInto("parental_consents")
		.values({
			account_id: account.id,
			version: input.version,
			text_hash: input.textHash,
			confirmed_by: input.confirmedBy,
			metadata: input.metadata ?? {},
		})
		.execute();
}

export async function revokeParentalConsent(nickname: string): Promise<void> {
	const account = await findAccount(nickname);
	if (!account) throw new LegalError("ACCOUNT_NOT_FOUND");

	await general
		.updateTable("parental_consents")
		.set({ revoked_at: new Date() })
		.where("account_id", "=", account.id)
		.where("revoked_at", "is", null)
		.execute();
}

export async function setPurchaseSettings(
	nickname: string,
	input: { purchasesBlocked: boolean; dailyLimitMinor: number | null; monthlyLimitMinor: number | null },
): Promise<void> {
	const account = await findAccount(nickname);
	if (!account) throw new LegalError("ACCOUNT_NOT_FOUND");

	const updated = await general
		.updateTable("account_legal")
		.set({
			purchases_blocked: input.purchasesBlocked,
			daily_limit_minor: input.dailyLimitMinor,
			monthly_limit_minor: input.monthlyLimitMinor,
			updated_at: new Date(),
		})
		.where("account_id", "=", account.id)
		.executeTakeFirst();

	if (Number(updated.numUpdatedRows ?? 0) === 0) throw new LegalError("AGE_BAND_REQUIRED");
}

export async function publishOffer(input: {
	version: string;
	textHash: string;
	textUrl?: string | null;
	effectiveFrom: Date;
}): Promise<void> {
	await general
		.insertInto("store_offers")
		.values({
			version: input.version,
			text_hash: input.textHash,
			text_url: input.textUrl ?? null,
			effective_from: input.effectiveFrom,
		})
		.onConflict((oc) => oc.column("version").doNothing())
		.execute();
}

export async function getActiveOffer(version: string) {
	return await general
		.selectFrom("store_offers")
		.selectAll()
		.where("version", "=", version)
		.where("effective_from", "<=", new Date())
		.executeTakeFirst();
}

export async function getCurrentOffer() {
	return await general
		.selectFrom("store_offers")
		.select(["version", "effective_from", "text_url"])
		.where("effective_from", "<=", new Date())
		.orderBy("effective_from", "desc")
		.limit(1)
		.executeTakeFirst();
}

export async function listOffers() {
	return await general
		.selectFrom("store_offers")
		.selectAll()
		.orderBy("effective_from", "desc")
		.execute();
}

export async function getAccountLegalDetails(nickname: string) {
	const legal = await getAccountLegal(nickname);
	if (!legal) return null;

	const consents = await general
		.selectFrom("parental_consents")
		.selectAll()
		.where("account_id", "=", legal.accountId)
		.orderBy("confirmed_at", "desc")
		.limit(20)
		.execute();

	return { legal, consents };
}

async function spentMinor(nickname: string, since: Date): Promise<number> {
	const row = await general
		.selectFrom("orders")
		.select(sql<string>`coalesce(sum("amount_minor"), 0)`.as("total"))
		.where("nickname", "=", nickname)
		.where("currency", "=", "RUB")
		.where("status", "in", ["pending", "succeeded"])
		.where("created_at", ">=", since)
		.executeTakeFirst();

	return Number(row?.total ?? 0);
}

function utcDayStart(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function utcMonthStart(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * Validates the legal envelope before an invoice exists. `fake` is the
 * admin-only test provider and intentionally bypasses real-money legal gates;
 * `sbp` and every future fiat provider must pass all checks.
 */
export async function authorizeInvoice(input: {
	nickname: string;
	provider: string;
	amountMinor: number;
	currency: string;
	offerVersion?: string;
	offerAcceptedAt?: string;
	receiptContact?: string;
	receiptContactType?: ReceiptContactType;
	ipHash?: string | null;
	userAgentHash?: string | null;
}): Promise<InvoiceLegal | null> {
	if (input.provider === "fake") return null;

	const account = await findAccount(input.nickname);
	if (!account) throw new LegalError("ACCOUNT_NOT_FOUND");

	const legal = await getAccountLegal(input.nickname);
	if (!legal?.ageBand) throw new LegalError("AGE_BAND_REQUIRED");

	if (!input.offerVersion || !input.offerAcceptedAt) {
		throw new LegalError("OFFER_NOT_ACCEPTED");
	}

	const offer = await getActiveOffer(input.offerVersion);
	if (!offer) throw new LegalError("OFFER_NOT_FOUND");

	const acceptedAt = new Date(input.offerAcceptedAt);
	if (!isOfferAcceptanceValid({
		offerEffectiveFrom: new Date(offer.effective_from),
		acceptedAt,
	})) {
		throw new LegalError("OFFER_NOT_ACCEPTED");
	}

	if (
		!input.receiptContact
		|| !input.receiptContactType
		|| !isReceiptContactValid(input.receiptContactType, input.receiptContact)
	) {
		throw new LegalError("RECEIPT_CONTACT_REQUIRED");
	}

	const now = new Date();
	const [dailySpentMinor, monthlySpentMinor] = await Promise.all([
		spentMinor(input.nickname, utcDayStart(now)),
		spentMinor(input.nickname, utcMonthStart(now)),
	]);

	const eligibility = checkPaymentEligibility({
		ageBand: legal.ageBand,
		consentActive: legal.consentActive,
		purchasesBlocked: legal.purchasesBlocked,
		amountMinor: input.amountMinor,
		dailyLimitMinor: legal.dailyLimitMinor,
		monthlyLimitMinor: legal.monthlyLimitMinor,
		dailySpentMinor,
		monthlySpentMinor,
	});

	if (!eligibility.ok) throw new LegalError(eligibility.code);

	return {
		accountId: account.id,
		ageBand: legal.ageBand,
		offerVersion: input.offerVersion,
		offerAcceptedAt: acceptedAt,
		receiptContact: input.receiptContact.trim(),
		receiptContactType: input.receiptContactType,
		ipHash: input.ipHash ?? null,
		userAgentHash: input.userAgentHash ?? null,
	};
}

export async function recordOfferAcceptance(
	trx: Transaction<DB>,
	legal: InvoiceLegal,
	orderId: string,
	amountMinor: number,
	currency: string,
): Promise<void> {
	await trx
		.insertInto("offer_acceptances")
		.values({
			order_id: orderId,
			account_id: legal.accountId,
			offer_version: legal.offerVersion,
			amount_minor: amountMinor,
			currency,
			age_band: legal.ageBand,
			accepted_at: legal.offerAcceptedAt,
			ip_hash: legal.ipHash,
			user_agent_hash: legal.userAgentHash,
		})
		.execute();
}

export async function getProviderEnabled(provider: string): Promise<boolean> {
	const row = await general
		.selectFrom("payment_provider_settings")
		.select("enabled")
		.where("provider", "=", provider)
		.executeTakeFirst();

	return row?.enabled ?? true;
}

export async function setProviderEnabled(provider: string, enabled: boolean, actor: string): Promise<void> {
	await general
		.insertInto("payment_provider_settings")
		.values({ provider, enabled, updated_by: actor })
		.onConflict((oc) => oc.column("provider").doUpdateSet({
			enabled,
			updated_by: actor,
			updated_at: new Date(),
		}))
		.execute();
}
