import {
	GAMEPLAY_IMPACTS,
	STORE_KIT_LIMIT,
	STORE_TYPES,
	type GameplayImpact,
} from "@repo/shared/schemas/store/payment";

export { GAMEPLAY_IMPACTS, STORE_KIT_LIMIT, STORE_TYPES, type GameplayImpact };

export type FiatSellableItem = {
	gameplayImpact: string;
	sellableForFiat: boolean;
};

/**
 * A paid item must be explicitly marked as sellable and must not affect
 * gameplay. `none` and `cosmetic` are allowed; `advantage` is blocked in
 * production by the legal rules.
 */
export function isSellableForFiat(item: FiatSellableItem): boolean {
	return item.sellableForFiat
		&& (item.gameplayImpact === "none" || item.gameplayImpact === "cosmetic");
}

/** Current store has one server scope (Bisquite); make this server-aware later. */
export function checkStoreKitLimit(currentKitCount: number): "STORE_KIT_LIMIT" | null {
	return currentKitCount >= STORE_KIT_LIMIT ? "STORE_KIT_LIMIT" : null;
}
