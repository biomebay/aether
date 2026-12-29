import { createHash } from "node:crypto";
import { logger } from "@repo/shared/utils/logger";

const breachedLogger = logger.child({ name: "breached-password" });

const HIBP_RANGE_URL = "https://api.pwnedpasswords.com/range/";
const REQUEST_TIMEOUT_MS = 4_000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 512;

type BreachCacheEntry = {
	expiresAt: number;
	suffixes: Set<string>;
};

const rangeCache = new Map<string, BreachCacheEntry>();

export type BreachedPasswordFetch = (input: string, init?: RequestInit) => Promise<Response>;

let testFetch: BreachedPasswordFetch | null = null;

/** Test-only hook so auth e2e tests do not monkey-patch the global fetch. */
export function setBreachedPasswordFetchForTests(fetchImpl: BreachedPasswordFetch | null): void {
	testFetch = fetchImpl;
	rangeCache.clear();
}

/**
 * Checks a password against the Have I Been Pwned range API using k-anonymity:
 * only the first five SHA-1 hex characters leave the process. Padded responses
 * are requested so response length does not reveal prefix popularity.
 *
 * Network/API failures fail open: an unavailable upstream must not make
 * registration impossible. The local unsafe-password list is still enforced
 * by `auth.validatePassword`.
 */
export async function isPasswordBreached(
	password: string,
	fetchImpl?: BreachedPasswordFetch,
): Promise<boolean> {
	if (!password) return false;

	try {
		const activeFetch = fetchImpl ?? testFetch ?? fetch;
		const hash = createHash("sha1").update(password).digest("hex").toUpperCase();
		const prefix = hash.slice(0, 5);
		const suffix = hash.slice(5);

		let entry = rangeCache.get(prefix);
		const now = Date.now();

		if (!entry || entry.expiresAt <= now) {
			const response = await activeFetch(`${HIBP_RANGE_URL}${prefix}`, {
				headers: {
					"Add-Padding": "true",
					"User-Agent": "Biomebay-Password-Safety",
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});

			if (!response.ok) {
				breachedLogger.warn(`HIBP range request failed: ${response.status}`);
				return false;
			}

			const text = await response.text();
			const suffixes = new Set<string>();

			for (const line of text.split(/\r?\n/)) {
				const separator = line.indexOf(":");
				if (separator <= 0) continue;

				const candidate = line.slice(0, separator).trim().toUpperCase();
				const count = Number(line.slice(separator + 1).trim());
				if (candidate && Number.isFinite(count) && count > 0) suffixes.add(candidate);
			}

			entry = { expiresAt: now + CACHE_TTL_MS, suffixes };

			// Bound memory; Map preserves insertion order so evict the oldest prefix.
			if (rangeCache.size >= CACHE_MAX_ENTRIES) {
				const oldest = rangeCache.keys().next().value;
				if (oldest) rangeCache.delete(oldest);
			}
			rangeCache.set(prefix, entry);
		}

		return entry.suffixes.has(suffix);
	} catch (error) {
		breachedLogger.warn(`HIBP check unavailable, allowing password: ${String(error)}`);
		return false;
	}
}

/** Test-only cache reset. */
export function resetBreachedPasswordCache(): void {
	rangeCache.clear();
}
