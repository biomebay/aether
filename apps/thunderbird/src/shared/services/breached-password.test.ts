import { beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { isPasswordBreached, resetBreachedPasswordCache } from "./breached-password";

function hashParts(password: string) {
	const hash = createHash("sha1").update(password).digest("hex").toUpperCase();
	return { prefix: hash.slice(0, 5), suffix: hash.slice(5) };
}

beforeEach(() => resetBreachedPasswordCache());

describe("isPasswordBreached", () => {
	it("matches the password suffix from a padded HIBP range response", async () => {
		const password = "correct-horse-battery";
		const { prefix, suffix } = hashParts(password);
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];

		const fetchImpl = (async (url: string, init?: RequestInit) => {
			calls.push({
				url,
				headers: Object.fromEntries(new Headers(init?.headers).entries()),
			});
			return new Response(`PADDEDSUFFIX0000000000000000000000000:0\r\n${suffix}:7\r\n`, { status: 200 });
		}) as unknown as typeof fetch;

		expect(await isPasswordBreached(password, fetchImpl)).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(`https://api.pwnedpasswords.com/range/${prefix}`);
		expect(calls[0]?.headers["add-padding"]).toBe("true");
	});

	it("ignores padding-only entries and caches the prefix range", async () => {
		const password = "another-safe-password";
		const { prefix, suffix } = hashParts(password);
		let calls = 0;

		const fetchImpl = (async () => {
			calls += 1;
			return new Response(`${suffix}:0\n`, { status: 200 });
		}) as unknown as typeof fetch;

		expect(await isPasswordBreached(password, fetchImpl)).toBe(false);
		expect(await isPasswordBreached(password, fetchImpl)).toBe(false);
		expect(calls).toBe(1);
	});

	it("fails open when HIBP is unavailable", async () => {
		const fetchImpl = (async () => {
			throw new Error("network down");
		}) as unknown as typeof fetch;

		expect(await isPasswordBreached("network-failure-password", fetchImpl)).toBe(false);
	});

	it("fails open on a non-2xx range response", async () => {
		const fetchImpl = (async () => new Response("upstream error", { status: 503 })) as unknown as typeof fetch;

		expect(await isPasswordBreached("upstream-error-password", fetchImpl)).toBe(false);
	});
});
