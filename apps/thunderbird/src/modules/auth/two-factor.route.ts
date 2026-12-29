import Elysia, { t } from "elysia";
import { defineRequiredSession } from "#/lib/define";
import { withData, withError } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { cookie } from "#/lib/cookies";
import { getClientDomain, TRUSTED_DEVICE_COOKIE } from "./cookie";
import { auth } from "./auth.model";
import { allowRequest } from "#/shared/services/rate-limit";
import { ipPlugin } from "#/lib/plugins";
import {
	confirmTwoFactorSetup,
	disableTwoFactor,
	getTwoFactorStatus,
	startTwoFactorSetup,
} from "./two-factor.model";

const codeSchema = t.String({ minLength: 6, maxLength: 20 });

export const twoFactor = new Elysia()
	.use(ipPlugin())
	.use(defineRequiredSession())
	.group("/2fa", (app) => app
		.get("/status", async ({ nickname }) => {
			return { data: await getTwoFactorStatus(nickname) };
		}, {
			response: {
				200: withData(t.Object({
					enabled: t.Boolean(),
					backupCodesRemaining: t.Number(),
				})),
			},
			detail: { summary: buildRouteSummary("Get two-factor status") },
		})
		.post("/setup", async ({ nickname, body: { password }, status }) => {
			if (!(await allowRequest("2fa:setup", nickname.toLowerCase(), 5, 15 * 60))) {
				return status(429, wrapError("TOO_MANY_REQUESTS"));
			}

			const account = await auth.getAccount(nickname);
			if (!account || !(await Bun.password.verify(password, account.hash))) {
				return status(400, wrapError("PASSWORD_OR_LOGIN_INCORRECT"));
			}

			try {
				const data = await startTwoFactorSetup(nickname);
				if (!data) return status(404, wrapError("NOT_FOUND"));

				return { data };
			} catch (error) {
				if (error instanceof Error && error.message === "TWO_FACTOR_ALREADY_ENABLED") {
					return status(409, wrapError("TWO_FACTOR_ALREADY_ENABLED"));
				}

				throw error;
			}
		}, {
			response: {
				200: withData(t.Object({ secret: t.String(), otpauth: t.String() })),
				404: withError(t.String()),
				400: withError(t.UnionEnum(["PASSWORD_OR_LOGIN_INCORRECT"])),
				409: withError(t.UnionEnum(["TWO_FACTOR_ALREADY_ENABLED"])),
				429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
			},
			body: t.Object({
				password: t.String({ minLength: 1, maxLength: 72 }),
			}),
			detail: { summary: buildRouteSummary("Start two-factor setup") },
		})
		.post("/confirm", async ({ nickname, session: sessionToken, body: { code }, status, ip, headers }) => {
			if (!(await allowRequest("2fa:confirm", nickname.toLowerCase(), 5, 15 * 60))) {
				return status(429, wrapError("TOO_MANY_REQUESTS"));
			}

			try {
				const backupCodes = await confirmTwoFactorSetup(nickname, code, {
					keepSessionToken: sessionToken,
					ip,
					userAgent: headers["user-agent"] ?? null,
				});
				if (!backupCodes) return status(400, wrapError("TWO_FACTOR_INVALID"));

				return { data: { backupCodes } };
			} catch (error) {
				if (error instanceof Error && error.message === "TWO_FACTOR_NOT_PENDING") {
					return status(400, wrapError("TWO_FACTOR_INVALID"));
				}

				throw error;
			}
		}, {
			body: t.Object({ code: codeSchema }),
			response: {
				200: withData(t.Object({ backupCodes: t.Array(t.String()) })),
				400: withError(t.UnionEnum(["TWO_FACTOR_INVALID"])),
				429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
			},
			detail: { summary: buildRouteSummary("Confirm two-factor setup") },
		})
		.post("/disable", async ({ nickname, body: { password, code }, status, ip, headers, ...ctx }) => {
			if (!(await allowRequest("2fa:disable", nickname.toLowerCase(), 5, 15 * 60))) {
				return status(429, wrapError("TOO_MANY_REQUESTS"));
			}

			const result = await disableTwoFactor(nickname, password, code, {
				ip,
				userAgent: headers["user-agent"] ?? null,
			});
			if (!result) return status(400, wrapError("TWO_FACTOR_INVALID"));

			if (ctx.cookie[TRUSTED_DEVICE_COOKIE]?.value) {
				cookie.unset({
					cookies: ctx.cookie,
					key: TRUSTED_DEVICE_COOKIE,
					domain: getClientDomain(),
				});
			}

			return { data: "OK" as const };
		}, {
			body: t.Object({
				password: t.String({ minLength: 1, maxLength: 72 }),
				code: codeSchema,
			}),
			response: {
				200: withData(t.Literal("OK")),
				400: withError(t.UnionEnum(["TWO_FACTOR_INVALID"])),
				429: withError(t.UnionEnum(["TOO_MANY_REQUESTS"])),
			},
			detail: { summary: buildRouteSummary("Disable two-factor") },
		}),
	);
