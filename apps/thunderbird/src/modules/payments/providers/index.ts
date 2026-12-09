import { fakeProvider } from "./fake";
import { sbpProvider } from "./sbp";
import { general } from "#/shared/database/general-db";
import type { PaymentProvider, PaymentProviderName } from "../types";

const registry: Record<PaymentProviderName, PaymentProvider> = {
	fake: fakeProvider,
	sbp: sbpProvider,
};

export function getProvider(name: string): PaymentProvider | null {
	if (!(name in registry)) return null;

	return registry[name as PaymentProviderName];
}

/**
 * What the client may offer. Unconfigured providers, disabled providers and
 * the admin-only fake provider stay hidden. The admin panel reaches `fake`
 * through the invoice route directly.
 */
export async function listProviders() {
	const settings = await general
		.selectFrom("payment_provider_settings")
		.select(["provider", "enabled"])
		.execute();
	const enabled = new Map(settings.map((row) => [row.provider, row.enabled]));

	return Object.values(registry)
		.filter((provider) => provider.name !== "fake")
		.filter((provider) => provider.isConfigured())
		.filter((provider) => enabled.get(provider.name) ?? true)
		.map((provider) => ({
			name: provider.name,
			currencies: provider.currencies,
			configured: true,
		}));
}

/** Admin view: every known provider with its configured/enabled state. */
export async function listAllProviders() {
	const settings = await general
		.selectFrom("payment_provider_settings")
		.select(["provider", "enabled", "updated_at"])
		.execute();
	const byName = new Map(settings.map((row) => [row.provider, row]));

	return Object.values(registry).map((provider) => ({
		name: provider.name,
		currencies: provider.currencies,
		configured: provider.isConfigured(),
		enabled: byName.get(provider.name)?.enabled ?? true,
		updatedAt: byName.get(provider.name)?.updated_at ?? null,
	}));
}
