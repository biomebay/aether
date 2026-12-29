import { redisService } from "#/shared/redis/client";

/**
 * Progressive auth throttling: consecutive failures extend an exponential
 * lockout window for each subject (IP and/or account). Successful auth clears
 * both counters. Redis values are epoch milliseconds so the window is easy to
 * inspect and tests can use an in-memory Redis double.
 */
export type ThrottlePolicy = {
	threshold: number;
	baseMs: number;
	maxMs: number;
	resetSeconds: number;
};

export type ThrottleKind = "ip" | "account";

export type ThrottleTarget = {
	bucket: string;
	kind: ThrottleKind;
	subject: string;
	policy: ThrottlePolicy;
};

export type ThrottleLock = {
	bucket: string;
	kind: ThrottleKind;
	subject: string;
	failures: number;
	retryAfterSeconds: number;
};

export type ThrottleFailureResult = {
	failures: number;
	retryAfterSeconds: number;
	justLocked: boolean;
	locks: ThrottleLock[];
};

const HOUR_MS = 60 * 60 * 1000;

export const AUTH_THROTTLE_POLICIES = {
	loginIp: { threshold: 5, baseMs: 30_000, maxMs: 15 * 60_000, resetSeconds: 24 * 3600 },
	loginAccount: { threshold: 5, baseMs: 30_000, maxMs: 15 * 60_000, resetSeconds: 24 * 3600 },
	recoveryIp: { threshold: 5, baseMs: 60_000, maxMs: 30 * 60_000, resetSeconds: 24 * 3600 },
	recoveryAccount: { threshold: 3, baseMs: 60_000, maxMs: 30 * 60_000, resetSeconds: 24 * 3600 },
	reauthIp: { threshold: 5, baseMs: 30_000, maxMs: 15 * 60_000, resetSeconds: 24 * 3600 },
	reauthAccount: { threshold: 5, baseMs: 30_000, maxMs: 15 * 60_000, resetSeconds: 24 * 3600 },
} as const satisfies Record<string, ThrottlePolicy>;

function subjectKey(bucket: string, kind: ThrottleKind, subject: string): string {
	const normalized = kind === "account" ? subject.trim().toLowerCase() : subject;
	return `auth-throttle:${bucket}:${kind}:${normalized}`;
}

export function loginThrottle(ip: string, nickname: string): ThrottleTarget[] {
	return [
		{ bucket: "login", kind: "ip", subject: ip, policy: AUTH_THROTTLE_POLICIES.loginIp },
		{ bucket: "login", kind: "account", subject: nickname, policy: AUTH_THROTTLE_POLICIES.loginAccount },
	];
}

export function recoveryThrottle(ip: string, nickname: string): ThrottleTarget[] {
	return [
		{ bucket: "recovery", kind: "ip", subject: ip, policy: AUTH_THROTTLE_POLICIES.recoveryIp },
		{ bucket: "recovery", kind: "account", subject: nickname, policy: AUTH_THROTTLE_POLICIES.recoveryAccount },
	];
}

export function reauthThrottle(ip: string, nickname: string): ThrottleTarget[] {
	return [
		{ bucket: "reauth", kind: "ip", subject: ip, policy: AUTH_THROTTLE_POLICIES.reauthIp },
		{ bucket: "reauth", kind: "account", subject: nickname, policy: AUTH_THROTTLE_POLICIES.reauthAccount },
	];
}

/** Longest active lockout among the given targets, in whole seconds. */
export async function getThrottleRetryAfter(targets: ThrottleTarget[]): Promise<number> {
	const redis = redisService.getInstance();
	const now = Date.now();
	let max = 0;

	for (const target of targets) {
		const base = subjectKey(target.bucket, target.kind, target.subject);
		const until = Number(await redis.get(`${base}:blocked`));

		if (Number.isFinite(until) && until > now) {
			max = Math.max(max, Math.ceil((until - now) / 1000));
		}
	}

	return max;
}

async function recordTargetFailure(target: ThrottleTarget, now: number): Promise<{
	failures: number;
	retryAfterSeconds: number;
	lock: ThrottleLock | null;
}> {
	const redis = redisService.getInstance();
	const base = subjectKey(target.bucket, target.kind, target.subject);
	const failsKey = `${base}:failures`;
	const blockedKey = `${base}:blocked`;
	const previousBlockedUntil = Number(await redis.get(blockedKey));

	const failures = await redis.incr(failsKey);
	if (failures === 1) await redis.expire(failsKey, target.policy.resetSeconds);

	let blockedUntil = Number.isFinite(previousBlockedUntil) ? previousBlockedUntil : 0;
	const alreadyLocked = blockedUntil > now;

	if (failures >= target.policy.threshold) {
		if (!alreadyLocked) {
			const exponent = Math.min(failures - target.policy.threshold, 6);
			const blockMs = Math.min(target.policy.maxMs, target.policy.baseMs * 2 ** exponent);
			blockedUntil = now + blockMs;
			await redis.set(blockedKey, String(blockedUntil), "EX", Math.max(1, Math.ceil(blockMs / 1000)));
		}

		const retryAfterSeconds = Math.max(1, Math.ceil((blockedUntil - now) / 1000));
		return {
			failures,
			retryAfterSeconds,
			lock: alreadyLocked
				? null
				: {
						bucket: target.bucket,
						kind: target.kind,
						subject: target.subject,
						failures,
						retryAfterSeconds,
					},
		};
	}

	return { failures, retryAfterSeconds: 0, lock: null };
}

export async function recordThrottleFailure(targets: ThrottleTarget[]): Promise<ThrottleFailureResult> {
	const now = Date.now();
	const results = await Promise.all(targets.map((target) => recordTargetFailure(target, now)));
	const locks = results.flatMap((result) => result.lock ? [result.lock] : []);

	return {
		failures: Math.max(0, ...results.map((result) => result.failures)),
		retryAfterSeconds: Math.max(0, ...results.map((result) => result.retryAfterSeconds)),
		justLocked: locks.length > 0,
		locks,
	};
}

export async function clearThrottle(targets: ThrottleTarget[]): Promise<void> {
	const redis = redisService.getInstance();
	const keys = targets.flatMap((target) => {
		const base = subjectKey(target.bucket, target.kind, target.subject);
		return [`${base}:failures`, `${base}:blocked`];
	});

	if (keys.length > 0) await redis.del(...keys);
}

export function formatLockoutAlert(
	context: string,
	locks: ThrottleLock[],
	ip: string,
): { title: string; message: string } {
	const subjects = locks.map((lock) => `${lock.kind}=${lock.subject}`).join(", ");
	const seconds = Math.max(0, ...locks.map((lock) => lock.retryAfterSeconds));
	return {
		title: `Auth lockout: ${context}`,
		message: `Auth failures locked ${subjects} for ${seconds}s (ip=${ip}).`,
	};
}
