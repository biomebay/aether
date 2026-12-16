import { redisService } from "#/shared/redis/client";
import { sessionId } from "./login.model";

/** Header carrying the short-lived step-up token for launcher mutations. */
export const REAUTH_HEADER = "x-biomebay-reauth";
export const REAUTH_TTL_S = 5 * 60;

type ReauthPayload = {
	nickname: string;
	session: string;
	expiresAt: number;
};

const reauthKey = (token: string) => `auth:reauth:${token}`;

/** Issues a token bound to the acting launcher session and nickname. */
export async function createReauthToken({
	nickname,
	sessionToken,
}: {
	nickname: string;
	sessionToken: string;
}): Promise<{ token: string; expiresAt: number }> {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const token = Buffer.from(bytes).toString("hex");
	const expiresAt = Date.now() + REAUTH_TTL_S * 1000;
	const payload: ReauthPayload = {
		nickname: nickname.toLowerCase(),
		session: sessionId(sessionToken),
		expiresAt,
	};

	await redisService
		.getInstance()
		.set(reauthKey(token), JSON.stringify(payload), "EX", REAUTH_TTL_S);

	return { token, expiresAt };
}

/** Validates a step-up token against the acting session and account. */
export async function isReauthValid({
	token,
	nickname,
	sessionToken,
}: {
	token: string | undefined;
	nickname: string;
	sessionToken: string;
}): Promise<boolean> {
	if (!token || token.length > 128) return false;

	const raw = await redisService.getInstance().get(reauthKey(token));
	if (!raw) return false;

	try {
		const payload = JSON.parse(raw) as ReauthPayload;

		if (payload.expiresAt < Date.now()) return false;
		if (payload.session !== sessionId(sessionToken)) return false;
		if (payload.nickname !== nickname.toLowerCase()) return false;

		return true;
	} catch {
		return false;
	}
}
