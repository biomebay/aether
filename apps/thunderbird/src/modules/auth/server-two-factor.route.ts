import Elysia, { t } from "elysia";
import { timingSafeEqual } from "node:crypto";
import { wrapError } from "@repo/shared/lib/helpers";
import { auth } from "#/modules/auth/auth.model";
import { allowRequest } from "#/shared/services/rate-limit";
import { getEnv } from "#/shared/env";
import { withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { confirmTwoFactorSetup, startTwoFactorSetup } from "./two-factor.model";

const BRIDGE_HEADER = "x-server-bridge";
const SERVER_ID_HEADER = "x-server-id";
const SERVER_ID_PATTERN = /^[a-z0-9_-]{1,32}$/;

export function bridgeSecretMatches(received: string | undefined): boolean {
	const expected = getEnv().SERVER_BRIDGE_SECRET;
	if (!expected || !received) return false;

	const a = Buffer.from(received);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

const requireServerBridge = () => new Elysia({ name: "requireServerBridge" })
	.derive(({ headers, status }) => {
		// A missing secret must not turn the bridge into an open endpoint.
		if (!getEnv().SERVER_BRIDGE_SECRET) throw status(503, wrapError("BRIDGE_DISABLED"));
		if (!bridgeSecretMatches(headers[BRIDGE_HEADER])) throw status(403, wrapError("FORBIDDEN"));

		const serverId = headers[SERVER_ID_HEADER];
		if (!serverId || !SERVER_ID_PATTERN.test(serverId)) {
			throw status(400, wrapError("INVALID_REQUEST"));
		}

		return { bridgeServerId: serverId };
	})
	.as("scoped");

/**
 * In-game `/2fa` transport for game servers. The server proves its identity
 * with the bridge secret and server id; the player's password and TOTP secret
 * stay on HTTPS and never enter NATS.
 */
export const serverTwoFactor = new Elysia()
	.use(requireServerBridge())
	.post("/2fa/setup", async ({ body, status }) => {
		if (!(await allowRequest("2fa:bridge:setup", body.nickname.toLowerCase(), 5, 15 * 60))) {
			return status(429, wrapError("TOO_MANY_REQUESTS"));
		}

		const account = await auth.getAccount(body.nickname);
		if (!account || !(await Bun.password.verify(body.password, account.hash))) {
			return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
		}

		try {
			const data = await startTwoFactorSetup(body.nickname);
			if (!data) return status(404, wrapError("NOT_FOUND"));
			return { secret: data.secret, otpauth: data.otpauth };
		} catch (error) {
			if (error instanceof Error && error.message === "TWO_FACTOR_ALREADY_ENABLED") {
				return status(409, wrapError("TWO_FACTOR_ALREADY_ENABLED"));
			}
			if (error instanceof Error && (error.message === "TOTP_KEY_MISSING" || error.message === "TOTP_KEY_INVALID")) {
				return status(503, wrapError(error.message));
			}
			throw error;
		}
	}, {
		body: t.Object({
			nickname: t.String({ minLength: 1, maxLength: 32 }),
			password: t.String({ minLength: 1, maxLength: 72 }),
		}),
		response: {
			200: t.Object({ secret: t.String(), otpauth: t.String() }),
			400: withError(t.String()),
			403: withError(t.String()),
			404: withError(t.String()),
			409: withError(t.String()),
			429: withError(t.String()),
			503: withError(t.String()),
		},
		detail: { summary: buildRouteSummary("Start in-game two-factor setup") },
	})
	.post("/2fa/confirm", async ({ body, status }) => {
		if (!(await allowRequest("2fa:bridge:confirm", body.nickname.toLowerCase(), 5, 15 * 60))) {
			return status(429, wrapError("TOO_MANY_REQUESTS"));
		}

		try {
			const backupCodes = await confirmTwoFactorSetup(body.nickname, body.code);
			if (!backupCodes) return status(400, wrapError("INVALID_CODE"));
			return { backupCodes };
		} catch (error) {
			if (error instanceof Error && error.message === "TWO_FACTOR_NOT_PENDING") {
				return status(400, wrapError("TWO_FACTOR_NOT_PENDING"));
			}
			throw error;
		}
	}, {
		body: t.Object({
			nickname: t.String({ minLength: 1, maxLength: 32 }),
			code: t.String({ minLength: 6, maxLength: 20 }),
		}),
		response: {
			200: t.Object({ backupCodes: t.Array(t.String()) }),
			400: withError(t.UnionEnum(["INVALID_CODE", "TWO_FACTOR_NOT_PENDING"])),
			403: withError(t.String()),
			429: withError(t.String()),
			503: withError(t.String()),
		},
		detail: { summary: buildRouteSummary("Confirm in-game two-factor setup") },
	});
