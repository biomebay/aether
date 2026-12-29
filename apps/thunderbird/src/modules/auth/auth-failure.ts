import { sendAuthAlert } from "#/shared/services/auth-alert";
import {
	formatLockoutAlert,
	recordThrottleFailure,
	type ThrottleFailureResult,
	type ThrottleLock,
	type ThrottleTarget,
} from "#/shared/services/auth-throttle";
import { recordAuthEvent, type AuthEventResult } from "./auth-events.model";

export async function reportAuthLockout(input: {
	nickname: string;
	accountId?: number | null;
	ip: string;
	userAgent?: string | null;
	context: string;
	locks: ThrottleLock[];
	failures: number;
	metadata?: Record<string, unknown>;
}): Promise<void> {
	const alert = formatLockoutAlert(input.context, input.locks, input.ip);

	await Promise.all([
		recordAuthEvent({
			nickname: input.nickname,
			accountId: input.accountId,
			event: "lockout",
			result: "blocked",
			ip: input.ip,
			userAgent: input.userAgent,
			metadata: {
				context: input.context,
				failures: input.failures,
				locks: input.locks.map((lock) => ({
					kind: lock.kind,
					retryAfterSeconds: lock.retryAfterSeconds,
					failures: lock.failures,
				})),
				...input.metadata,
			},
		}),
		sendAuthAlert({
			title: alert.title,
			message: alert.message,
			severity: "warning",
		}),
	]);
}

export async function recordAuthFailure(input: {
	event: string;
	nickname: string;
	accountId?: number | null;
	ip: string;
	userAgent?: string | null;
	metadata?: Record<string, unknown>;
	targets: ThrottleTarget[];
	lockoutContext: string;
}): Promise<ThrottleFailureResult> {
	const outcome = await recordThrottleFailure(input.targets);

	await recordAuthEvent({
		nickname: input.nickname,
		accountId: input.accountId,
		event: input.event,
		result: "failure" satisfies AuthEventResult,
		ip: input.ip,
		userAgent: input.userAgent,
		metadata: input.metadata,
	});

	if (outcome.justLocked) {
		await reportAuthLockout({
			nickname: input.nickname,
			accountId: input.accountId,
			ip: input.ip,
			userAgent: input.userAgent,
			context: input.lockoutContext,
			locks: outcome.locks,
			failures: outcome.failures,
			metadata: input.metadata,
		});
	}

	return outcome;
}
