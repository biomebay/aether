export const GAMEPLAY_IMPACTS = ["none", "cosmetic", "advantage"] as const;
export type GameplayImpact = typeof GAMEPLAY_IMPACTS[number];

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
