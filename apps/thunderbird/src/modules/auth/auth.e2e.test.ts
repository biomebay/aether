import { beforeEach, describe, expect, it, mock } from "bun:test";
import Elysia from "elysia";
import { clientIp } from "@repo/shared/utils";
import { dummyDb } from "../economy/__tests__/mocks";
import { installNatsMock } from "#/shared/nats/test-mock";
import { createFakeGeneral, MemoryRedis } from "./__tests__/fakes";

/**
 * End-to-end auth tests: the real routes, guards and session service run over
 * in-memory Postgres/Redis/NATS doubles, so a request goes through validation,
 * controllers and persistence the same way it does in the app.
 */

const fakeRedis = new MemoryRedis();
const breachedPasswords = new Set<string>();
const authAlerts: Array<{ title: string; message: string; severity?: string }> = [];
const { db: fakeGeneral, state } = createFakeGeneral();

const fakeEnv = {
	PORT: 3000,
	HOST: "127.0.0.1",
	PROD: false,
	CAP_URL: "https://cap.test",
	CAP_SITE_KEY: "site-key",
	CAP_SECRET: "secret",
	VOLUME_URL: "https://volume.test",
	NATS_HOST: "nats.test",
	NATS_USER: "user",
	NATS_PASSWORD: "pass",
	AUTH_TOTP_KEY: Buffer.alloc(32, 1).toString("base64"),
} as never;

mock.module("#/shared/env", () => ({
	getEnv: () => fakeEnv,
	isProduction: false,
	initEnv: () => {},
}));

mock.module("#/shared/database/general-db", () => ({
	general: fakeGeneral,
	generalPool: {},
}));
mock.module("#/shared/database/playerpoints-db", () => ({
	playerpoints: dummyDb(),
	playerPointsPool: {},
}));
mock.module("#/shared/database/bisquite-db", () => ({
	bisquite: dummyDb(),
	bisquitePool: {},
}));

mock.module("#/shared/redis/client", () => ({
	redisService: {
		getInstance: () => fakeRedis,
		getBridgeInstance: () => fakeRedis,
		start: async () => {},
		logger: { child: () => ({ info: () => {}, error: () => {} }) },
	},
}));
mock.module("#/shared/redis/lock", () => ({
	withRedisLock: async (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
}));
mock.module("#/utils/config/log-utils", () => ({ logErrorMsg: () => {} }));

installNatsMock();

mock.module("#/shared/services/auth-alert", () => ({
	sendAuthAlert: async (input: { title: string; message: string; severity?: string }) => {
		authAlerts.push(input);
		return true;
	},
}));

mock.module("#/shared/services/urls", () => ({
	urlsService: {
		getWhitelistIpList: () => [],
		getData: () => new Map(),
	},
}));

mock.module("#/shared/services/skins", () => ({
	skinsService: {
		skin: { initSkin: async () => true },
		player: { getAvatar: async (nickname: string) => `https://volume.test/avatars/${nickname}.png` },
	},
}));

mock.module("#/shared/services/minio", () => ({
	minioService: { getInstance: () => ({}) },
}));
mock.module("#/shared/minio/utils", () => ({
	textSets: { "unsafe_passwords.txt": new Set(["qwerty123", "password"]) },
	reloadInternalFiles: async () => {},
}));

mock.module("#/modules/yggdrasil/token.model", () => ({
	tokenService: { revokeSession: async () => {}, revokeAccount: async () => 1 },
}));
mock.module("#/modules/account/account.model", () => ({
	changePassword: async () => ({ ok: true }),
}));

mock.module("#/lib/plugins/index", () => ({
	ipPlugin: () => new Elysia({ name: "ipPlugin" })
		.derive(({ headers }: { headers: Record<string, string | undefined> }) => ({ ip: clientIp(headers) }))
		.as("global"),
}));

const { setBreachedPasswordFetchForTests } = await import("#/shared/services/breached-password");
const { auth } = await import("#/modules/auth");
const { accountSecurityNotifications } = await import("#/modules/account/security-notifications.route");
const { createRecoveryPhrase } = await import("#/modules/auth/recovery.model");
const { trustedDevice } = await import("#/modules/auth/trusted-device.model");
const { encryptSecret, generateSecret, totpCode, currentStep } = await import("#/modules/auth/totp");
const { invalidateOption, setOption } = await import("#/shared/constants/options");

/**
 * Mirrors the contract of the global `onError` in `src/app.ts`: a thrown
 * `status(code, "CODE")` becomes `{ error: "CODE" }` with that status. The real
 * handler is not exported, and loading the whole app would pull every module.
 */
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

const app = new Elysia()
	.onError(({ error, code, set }) => {
		const customStatus = (error as { code?: unknown }).code;
		if (typeof customStatus === "number") set.status = customStatus;

		let message = "INTERNAL_SERVER_ERROR";

		if (code === "NOT_FOUND") return { error: code };
		if (code === "PARSE") return { error: "BAD_REQUEST" };

		if ("response" in error) {
			const response = error.response as { error?: string } | number;
			if (typeof response === "object" && response !== null) {
				if (response.error) message = response.error;
			} else {
				message = String(response);
			}
		}

		if (error instanceof Error) {
			return { error: SAFE_ERROR_CODE.test(error.message) ? error.message : "INTERNAL_SERVER_ERROR" };
		}

		return { error: message };
	})
 	.use(auth)
 	.group("/account", app => app.use(accountSecurityNotifications));

type RequestInitWithHeaders = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

function call(path: string, init: RequestInitWithHeaders = {}): Promise<Response> {
	return app.handle(new Request(`http://localhost${path}`, {
		...init,
		headers: { "content-type": "application/json", ...init.headers },
	}));
}

function post(path: string, body: unknown, init: RequestInitWithHeaders = {}): Promise<Response> {
	return call(path, { method: "POST", body: JSON.stringify(body), ...init });
}

const sessionCookie = (response: Response): string | null => {
	const header = response.headers.get("set-cookie");
	const match = header?.match(/session=([^;]*)/);
	return match ? `session=${match[1]}` : null;
};

beforeEach(async () => {
	setBreachedPasswordFetchForTests(async (url) => {
		for (const password of breachedPasswords) {
			const hash = new Bun.CryptoHasher("sha1").update(password).digest("hex").toUpperCase();
			if (String(url).endsWith(hash.slice(0, 5))) {
				return new Response(`${hash.slice(5)}:5\n`, { status: 200 });
			}
		}
		return new Response("", { status: 200 });
	});
	fakeRedis.strings.clear();
	fakeRedis.zsets.clear();
	fakeRedis.hashes.clear();

	state.accounts.length = 0;
	state.players.length = 0;
	state.findout.length = 0;
	state.referrals.length = 0;
	state.trustedDevices.length = 0;
	state.accountTotp.length = 0;
	state.accountBackupCodes.length = 0;
 	state.accountRecovery.length = 0;
 	state.securityEvents.length = 0;
 	state.loginEvents.length = 0;
 	breachedPasswords.clear();
	authAlerts.length = 0;

	state.options.set("registrationEnabled", true);
	state.options.set("botCheckEnabled", false);
	await invalidateOption();
});

async function registerSteve(password = "hunter22") {
	return post("/auth/register", {
		nickname: "Steve",
		password,
		findout: "friend",
	});
}

describe("POST /auth/register", () => {
	it("creates the account, credentials and findout row", async () => {
		const response = await registerSteve();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: { nickname: "Steve" } });

		expect(state.accounts).toHaveLength(1);
		expect(state.accounts[0].lower_nickname).toBe("steve");
		expect(state.accounts[0].password_hash).not.toBe("hunter22");
		expect(state.players[0].nickname).toBe("Steve");
		expect(state.findout).toEqual([{ nickname: "Steve", value: "friend" }]);
	});

	it("never creates referrals from the register body", async () => {
		state.players.push({ nickname: "Alex", uuid: "uuid-alex", created_at: new Date() });

		// A nickname in `findout` is just an answer to "how did you hear about us";
		// referrals are link-only so the yearly limit cannot be claimed by others.
		const response = await post("/auth/register", {
			nickname: "Steve",
			password: "hunter22",
			findout: "Alex",
		});

		expect(response.status).toBe(200);
		expect(state.referrals).toHaveLength(0);
		expect(state.findout).toEqual([{ nickname: "Steve", value: "Alex" }]);
	});

	it("rejects a duplicate nickname", async () => {
		await registerSteve();

		const response = await registerSteve();

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "USER_EXISTS" });
	});

	it("rejects a password from the unsafe list", async () => {
		const response = await registerSteve("qwerty123");

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "PASSWORD_IS_UNSAFE" });
		expect(state.accounts).toHaveLength(0);
	});

	it("rejects a breached password from the HIBP check", async () => {
		breachedPasswords.add("correct-horse-battery");

		const response = await registerSteve("correct-horse-battery");

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "PASSWORD_IS_UNSAFE" });
		expect(state.accounts).toHaveLength(0);
	});

	it("is closed when registration is disabled", async () => {
		await setOption("registrationEnabled", false);

		const response = await registerSteve();

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "AUTHORIZATION_DISABLED" });
	});

	it("requires a CAP token when the bot check is on", async () => {
		await setOption("botCheckEnabled", true);

		const response = await registerSteve();

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "TOKEN_IS_NOT_PROVIDED" });
	});
});

describe("POST /auth/login/basic", () => {
	it("returns the account and sets an httpOnly session cookie", async () => {
		await registerSteve();

		const response = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const body = await response.json() as { data: { nickname: string; uuid: string } };

		expect(response.status).toBe(200);
		expect(body.data.nickname).toBe("Steve");
		expect(body.data.uuid).toMatch(/^[0-9a-f-]{36}$/);
		expect(response.headers.get("set-cookie")).toContain("HttpOnly");
		expect(sessionCookie(response)).toContain("session=");
	});

	it("answers the same code for a wrong password and an unknown account", async () => {
		await registerSteve();

		const wrongPassword = await post("/auth/login/basic", { nickname: "Steve", password: "hunter23" });
		const unknown = await post("/auth/login/basic", { nickname: "Nobody", password: "hunter22" });

		expect(wrongPassword.status).toBe(400);
		expect(await wrongPassword.json()).toEqual({ error: "PASSWORD_OR_LOGIN_INCORRECT" });
		expect(unknown.status).toBe(400);
		expect(await unknown.json()).toEqual({ error: "PASSWORD_OR_LOGIN_INCORRECT" });
	});
});

describe("two-factor trusted devices", () => {
	async function registerWithTotp() {
		await registerSteve();
		const account = state.accounts[0]!;
		state.accountTotp.push({
			account_id: account.id,
			secret: "not-used-in-this-test",
			confirmed_at: new Date(),
			last_used_step: null,
		});
		return account;
	}

	it("completes a 2FA login with remember_device and sets a trusted cookie", async () => {
		await registerSteve();
		const account = state.accounts[0]!;
		const secret = generateSecret();
		state.accountTotp.push({
			account_id: account.id,
			secret: encryptSecret(secret),
			confirmed_at: new Date(),
			last_used_step: null,
		});

		const basic = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const basicBody = await basic.json() as { data: { requires_2fa: boolean; challenge: string } };
		expect(basicBody.data.requires_2fa).toBe(true);

		const response = await post("/auth/login/2fa", {
			challenge: basicBody.data.challenge,
			code: totpCode(secret, currentStep()),
			remember_device: true,
		});
		expect(response.status).toBe(200);
		const trustedCookie = response.headers.get("set-cookie")?.match(/trusted_device=[^;]+/)?.[0];
		expect(trustedCookie).toBeTruthy();

		const nextLogin = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" }, {
			headers: { cookie: trustedCookie! },
		});
		const nextBody = await nextLogin.json() as { data: { nickname?: string; requires_2fa?: boolean } };
		expect(nextBody.data.nickname).toBe("Steve");
		expect(nextBody.data.requires_2fa).toBeUndefined();
	});

	it("supports a trusted launcher device", async () => {
		await registerWithTotp();

		const challenged = await post("/auth/client/login", { nickname: "Steve", password: "hunter22" });
		const challengedBody = await challenged.json() as { data: { requires_2fa?: boolean } };
		expect(challengedBody.data.requires_2fa).toBe(true);

		const device = await trustedDevice.create({ nickname: "Steve", client: "launcher" });
		expect(device).not.toBeNull();

		const trusted = await post("/auth/client/login", {
			nickname: "Steve",
			password: "hunter22",
			trusted_device: device!.token,
		});
		const trustedBody = await trusted.json() as { data: { token?: string; requires_2fa?: boolean } };
		expect(trusted.status).toBe(200);
		expect(trustedBody.data.token).toEqual(expect.any(String));
		expect(trustedBody.data.requires_2fa).toBeUndefined();

		const webDevice = await trustedDevice.create({ nickname: "Steve", client: "web" });
		const wrongClient = await post("/auth/client/login", {
			nickname: "Steve",
			password: "hunter22",
			trusted_device: webDevice!.token,
		});
		const wrongClientBody = await wrongClient.json() as { data: { requires_2fa?: boolean } };
		expect(wrongClientBody.data.requires_2fa).toBe(true);
	});

	it("requires 2FA without a trusted web device and skips it for a valid one", async () => {
		const account = await registerWithTotp();

		const challenged = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const challengedBody = await challenged.json() as { data: { requires_2fa: boolean } };
		expect(challenged.status).toBe(200);
		expect(challengedBody.data.requires_2fa).toBe(true);

		const device = await trustedDevice.create({ nickname: "Steve", client: "web" });
		expect(device).not.toBeNull();

		const trusted = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" }, {
			headers: { cookie: `trusted_device=${device!.token}` },
		});
		const trustedBody = await trusted.json() as { data: { nickname?: string; requires_2fa?: boolean } };
		expect(trusted.status).toBe(200);
		expect(trustedBody.data.nickname).toBe("Steve");
		expect(trustedBody.data.requires_2fa).toBeUndefined();
		expect(trusted.headers.get("set-cookie")).toContain("session=");

		const launcherDevice = await trustedDevice.create({ nickname: "Steve", client: "launcher" });
		const wrongClient = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" }, {
			headers: { cookie: `trusted_device=${launcherDevice!.token}` },
		});
		const wrongClientBody = await wrongClient.json() as { data: { requires_2fa?: boolean } };
		expect(wrongClientBody.data.requires_2fa).toBe(true);

		await trustedDevice.revokeAll(account.id);
		const afterRevoke = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" }, {
			headers: { cookie: `trusted_device=${device!.token}` },
		});
		const afterRevokeBody = await afterRevoke.json() as { data: { requires_2fa?: boolean } };
		expect(afterRevokeBody.data.requires_2fa).toBe(true);
	});
});

describe("panel two-factor enrollment", () => {
	it("enrolls TOTP, consumes backup codes once, and disables with password and code", async () => {
		await registerSteve();

		const login = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(login);
		expect(cookie).toBeTruthy();

		const setup = await post("/auth/2fa/setup", { password: "hunter22" }, { headers: { cookie: cookie! } });
		expect(setup.status).toBe(200);
		const setupBody = await setup.json() as { data: { secret: string; otpauth: string } };
		expect(setupBody.data.secret).toHaveLength(32);
		expect(setupBody.data.otpauth).toContain("otpauth://totp/");

		const confirm = await post("/auth/2fa/confirm", {
			code: totpCode(setupBody.data.secret, currentStep()),
		}, { headers: { cookie: cookie! } });
		expect(confirm.status).toBe(200);
		const confirmBody = await confirm.json() as { data: { backupCodes: string[] } };
		expect(confirmBody.data.backupCodes).toHaveLength(10);

		const status = await call("/auth/2fa/status", { headers: { cookie: cookie! } });
		expect(await status.json()).toEqual({ data: { enabled: true, backupCodesRemaining: 10 } });

		// A backup code works once.
		const firstChallenge = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const firstChallengeBody = await firstChallenge.json() as { data: { challenge: string; requires_2fa: boolean } };
		expect(firstChallengeBody.data.requires_2fa).toBe(true);

		const backupLogin = await post("/auth/login/2fa", {
			challenge: firstChallengeBody.data.challenge,
			code: confirmBody.data.backupCodes[0],
			remember_device: false,
		});
		expect(backupLogin.status).toBe(200);
		const backupCookie = sessionCookie(backupLogin);
		expect(backupCookie).toBeTruthy();

		const reusedChallenge = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const reusedChallengeBody = await reusedChallenge.json() as { data: { challenge: string } };
		const reused = await post("/auth/login/2fa", {
			challenge: reusedChallengeBody.data.challenge,
			code: confirmBody.data.backupCodes[0],
			remember_device: false,
		});
		expect(reused.status).toBe(400);
		expect(await reused.json()).toEqual({ error: "TWO_FACTOR_INVALID" });

		// The next TOTP step is accepted and exercises the replay guard.
		const totpChallenge = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const totpChallengeBody = await totpChallenge.json() as { data: { challenge: string } };
		const totpLogin = await post("/auth/login/2fa", {
			challenge: totpChallengeBody.data.challenge,
			code: totpCode(setupBody.data.secret, currentStep() + 1),
			remember_device: false,
		});
		expect(totpLogin.status).toBe(200);

		const disabled = await post("/auth/2fa/disable", {
			password: "hunter22",
			code: confirmBody.data.backupCodes[1],
		}, { headers: { cookie: backupCookie! } });
		expect(disabled.status).toBe(200);

		const disabledStatus = await call("/auth/2fa/status", { headers: { cookie: backupCookie! } });
		expect(await disabledStatus.json()).toEqual({ data: { enabled: false, backupCodesRemaining: 0 } });
		expect(state.securityEvents.some((event) => event.event === "two_factor_enabled" && event.result === "success")).toBe(true);
		expect(state.securityEvents.some((event) => event.event === "two_factor_disabled" && event.result === "success")).toBe(true);
	});
});

describe("recovery phrase flow", () => {
	it("recovers once, clears 2FA and trusted devices, and revokes sessions", async () => {
		await registerSteve();
		const account = state.accounts[0]!;

		const login = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(login);
		expect(cookie).toBeTruthy();

		const setup = await post("/auth/2fa/setup", { password: "hunter22" }, { headers: { cookie: cookie! } });
		const setupBody = await setup.json() as { data: { secret: string } };
		const confirm = await post("/auth/2fa/confirm", {
			code: totpCode(setupBody.data.secret, currentStep()),
		}, { headers: { cookie: cookie! } });
		expect(confirm.status).toBe(200);
		expect(state.accountTotp.some((row) => row.account_id === account.id && row.confirmed_at)).toBe(true);

		const device = await trustedDevice.create({ nickname: "Steve", client: "web" });
		expect(device).not.toBeNull();

		const words = await createRecoveryPhrase("Steve");
		expect(words).toHaveLength(12);
		const phrase = words!.join(" ");

		const wrong = await post("/auth/recover", {
			nickname: "Steve",
			phrase: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
			newPass: "newhunter22",
		});
		expect(wrong.status).toBe(400);
		expect(await wrong.json()).toEqual({ error: "RECOVERY_INVALID" });
		expect(state.securityEvents.some((event) => event.event === "recovery_failed" && event.result === "failure")).toBe(true);

		const recovered = await post("/auth/recover", {
			nickname: "Steve",
			phrase,
			newPass: "newhunter22",
		});
		expect(recovered.status).toBe(200);
		expect(state.accountTotp).toHaveLength(0);
		expect(state.accountBackupCodes).toHaveLength(0);
		expect(state.trustedDevices.filter((row) => row.account_id === account.id).every((row) => row.revoked_at !== null)).toBe(true);
		expect(state.accountRecovery[0]?.used_at).toBeTruthy();
		expect(state.securityEvents.some((event) => event.event === "password_reset" && event.result === "success")).toBe(true);

		const oldSession = await call("/auth/validate-session", { headers: { cookie: cookie! } });
		expect(await oldSession.json()).toEqual({ data: false });

		const replay = await post("/auth/recover", {
			nickname: "Steve",
			phrase,
			newPass: "anotherpass22",
		});
		expect(replay.status).toBe(400);
		expect(await replay.json()).toEqual({ error: "RECOVERY_INVALID" });

		const oldLogin = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		expect(oldLogin.status).toBe(400);
		const newLogin = await post("/auth/login/basic", { nickname: "Steve", password: "newhunter22" });
		expect(newLogin.status).toBe(200);
		const newLoginBody = await newLogin.json() as { data: { nickname?: string; requires_2fa?: boolean } };
		expect(newLoginBody.data.nickname).toBe("Steve");
		expect(newLoginBody.data.requires_2fa).toBeUndefined();
	});
});

describe("GET /auth/validate-session", () => {
	it("reports false without a cookie and true after login", async () => {
		const anonymous = await call("/auth/validate-session");
		expect(await anonymous.json()).toEqual({ data: false });

		await registerSteve();
		const login = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(login);

		const response = await call("/auth/validate-session", { headers: { cookie: cookie ?? "" } });
		expect(await response.json()).toEqual({ data: true });
	});
});

describe("POST /auth/invalidate-session", () => {
	it("requires a session", async () => {
		const response = await call("/auth/invalidate-session", { method: "POST" });

		expect(response.status).toBe(401);
	});

	it("drops the session and clears the cookie", async () => {
		await registerSteve();
		const login = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(login) ?? "";

		const response = await call("/auth/invalidate-session", { method: "POST", headers: { cookie } });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: "OK" });
		expect(response.headers.get("set-cookie")).toContain("session=");

		const after = await call("/auth/validate-session", { headers: { cookie } });
		expect(await after.json()).toEqual({ data: false });
	});
});

describe("auth session management", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	async function loginWeb() {
		const response = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(response);
		if (!cookie) throw new Error("expected session cookie");
		return cookie;
	}

	function sessionIdOf(cookie: string) {
		const token = cookie.slice("session=".length);
		return new Bun.CryptoHasher("sha256").update(token).digest("hex");
	}

	function ageSession(cookie: string, ageMs: number) {
		const token = cookie.slice("session=".length);
		const userSessions = fakeRedis.zsets.get("user_sessions:Steve");
		if (!userSessions) throw new Error("expected user sessions");
		userSessions.set(token, Date.now() - ageMs);
	}

	it("rejects revoking another session from a fresh session", async () => {
		await registerSteve();
		const actor = await loginWeb();
		const victim = await loginWeb();

		const response = await call(`/auth/session/${sessionIdOf(victim)}`, {
			method: "DELETE",
			headers: { cookie: actor },
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "INSUFFICIENT_PERMISSION_BY_TIME" });

		const list = await call("/auth/session/list", { headers: { cookie: actor } });
		expect((await list.json() as { data: unknown[] }).data).toHaveLength(2);
	});

	it("rejects revoking all sessions from a fresh session", async () => {
		await registerSteve();
		const actor = await loginWeb();
		await loginWeb();

		const response = await call("/auth/session/all", {
			method: "DELETE",
			headers: { cookie: actor },
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "INSUFFICIENT_PERMISSION_BY_TIME" });
	});

	it("allows revoking another session once the acting session is old enough", async () => {
		await registerSteve();
		const actor = await loginWeb();
		const victim = await loginWeb();
		ageSession(actor, 4 * DAY_MS);

		const response = await call(`/auth/session/${sessionIdOf(victim)}`, {
			method: "DELETE",
			headers: { cookie: actor },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: "OK" });

		const list = await call("/auth/session/list", { headers: { cookie: actor } });
		expect((await list.json() as { data: unknown[] }).data).toHaveLength(1);
	});

	it("allows revoking all other sessions once the acting session is old enough", async () => {
		await registerSteve();
		const actor = await loginWeb();
		await loginWeb();
		ageSession(actor, 4 * DAY_MS);

		const response = await call("/auth/session/all", {
			method: "DELETE",
			headers: { cookie: actor },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: "OK" });

		const list = await call("/auth/session/list", { headers: { cookie: actor } });
		const body = await list.json() as { data: Array<{ id: string }> };
		expect(body.data).toHaveLength(1);
		expect(body.data[0]?.id).toBe(sessionIdOf(actor));
	});
});

describe("launcher auth", () => {
	async function launcherLogin() {
		await registerSteve();
		return post("/auth/client/login", { nickname: "Steve", password: "hunter22" });
	}

	it("logs in with a bearer token and a public avatar url", async () => {
		const response = await launcherLogin();
		const body = await response.json() as { data: { token: string; avatar: string; expires_at: string } };

		expect(response.status).toBe(200);
		expect(body.data.token).toEqual(expect.any(String));
		expect(body.data.avatar).toBe("http://localhost/avatars/Steve.png");
		expect(new Date(body.data.expires_at).getTime()).toBeGreaterThan(Date.now());
	});

	it("validates and then logs out the bearer session", async () => {
		const login = await launcherLogin();
		const { data } = await login.json() as { data: { token: string } };
		const headers = { authorization: `Bearer ${data.token}` };

		const valid = await call("/auth/client/validate", { headers });
		const identity = await valid.json() as { data: { nickname: string; expires_at: unknown } };
		expect(valid.status).toBe(200);
		expect(identity.data.nickname).toBe("Steve");
		expect(identity.data.expires_at).toBeNull();

		const logout = await call("/auth/client/logout", { method: "POST", headers });
		expect(await logout.json()).toEqual({ data: true });

		const after = await call("/auth/client/validate", { headers });
		expect(after.status).toBe(401);
	});

	it("rejects an unknown token", async () => {
		const response = await call("/auth/client/validate", { headers: { authorization: "Bearer nope" } });

		expect(response.status).toBe(401);
	});

	it("logs in via launcher QR after web confirmation", async () => {
		await registerSteve();
		const webLogin = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		const cookie = sessionCookie(webLogin);
		expect(cookie).toBeTruthy();

		const generated = await post("/auth/client/qr/generate", { visitorId: "launcher-test" });
		expect(generated.status).toBe(200);
		const { data: qr } = await generated.json() as { data: { token: string; url: string; expiresIn: number } };
		expect(qr.url).toBe(`https://app.biomebay.gg/qr?token=${qr.token}`);
		expect(qr.expiresIn).toBeGreaterThan(0);

		const status = async () => {
			const response = await call(`/auth/client/qr/status?token=${qr.token}`);
			return (await response.json() as { data: { status: string } }).data.status;
		};

		expect(await status()).toBe("pending");

		const early = await call(`/auth/client/qr/claim?token=${qr.token}`, { method: "POST" });
		expect(early.status).toBe(400);
		expect(await early.json()).toEqual({ error: "LOGIN_NOT_VERIFIED" });

		const validation = await call(`/auth/login/qr/validate?token=${qr.token}`);
		expect((await validation.json() as { data: { browser: string } }).data.browser).toBe("Biomebay Launcher");

		const confirm = await call(`/auth/login/qr/confirm?token=${qr.token}`, {
			method: "POST",
			headers: { cookie: cookie! },
		});
		expect(confirm.status).toBe(200);
		expect(await status()).toBe("verified");

		const claimed = await call(`/auth/client/qr/claim?token=${qr.token}`, { method: "POST" });
		expect(claimed.status).toBe(200);
		const { data: session } = await claimed.json() as {
			data: { token: string; nickname: string; avatar: string; expires_at: string };
		};
		expect(session.nickname).toBe("Steve");
		expect(session.avatar).toBe("http://localhost/avatars/Steve.png");
		expect(new Date(session.expires_at).getTime()).toBeGreaterThan(Date.now());

		const valid = await call("/auth/client/validate", {
			headers: { authorization: `Bearer ${session.token}` },
		});
		expect(valid.status).toBe(200);

		const second = await call(`/auth/client/qr/claim?token=${qr.token}`, { method: "POST" });
		expect(second.status).toBe(400);

		const webCreate = await call(`/auth/login/qr/create?token=${qr.token}`, { method: "POST" });
		expect(webCreate.status).toBe(400);
	});

	it("can cancel a pending launcher QR", async () => {
		const generated = await post("/auth/client/qr/generate", { visitorId: "launcher-test" });
		const { data: qr } = await generated.json() as { data: { token: string } };

		const cancel = await call(`/auth/client/qr/cancel?token=${qr.token}`, { method: "POST" });
		expect(cancel.status).toBe(200);

		const status = await call(`/auth/client/qr/status?token=${qr.token}`);
		expect((await status.json() as { data: { status: string } }).data.status).toBe("expired");
	});

	it("lists and revokes sessions after launcher re-auth", async () => {
		await registerSteve();
		const webLogin = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		expect(sessionCookie(webLogin)).toBeTruthy();

		const launcher = await post("/auth/client/login", { nickname: "Steve", password: "hunter22" });
		const { data: launcherData } = await launcher.json() as { data: { token: string } };
		const headers = { authorization: `Bearer ${launcherData.token}` };

		const listed = await call("/auth/client/sessions", { headers });
		expect(listed.status).toBe(200);
		const listBody = await listed.json() as {
			data: { current: string; sessions: Array<{ id: string; client?: string }> };
		};
		expect(listBody.data.sessions).toHaveLength(2);
		const victim = listBody.data.sessions.find((item) => item.id !== listBody.data.current);
		expect(victim).toBeTruthy();

		const denied = await call(`/auth/client/sessions/${victim!.id}`, { method: "DELETE", headers });
		expect(denied.status).toBe(403);
		expect(await denied.json()).toEqual({ error: "REAUTH_REQUIRED" });

		const wrong = await post("/auth/client/reauth", { password: "wrong-pass" }, { headers });
		expect(wrong.status).toBe(400);
		expect(await wrong.json()).toEqual({ error: "PASSWORD_OR_LOGIN_INCORRECT" });

		const reauth = await post("/auth/client/reauth", { password: "hunter22" }, { headers });
		expect(reauth.status).toBe(200);
		const { data: stepUp } = await reauth.json() as { data: { token: string; expiresAt: number } };
		expect(stepUp.token).toHaveLength(64);
		expect(stepUp.expiresAt).toBeGreaterThan(Date.now());

		const authedHeaders = { ...headers, "x-biomebay-reauth": stepUp.token };
		const revoked = await call(`/auth/client/sessions/${victim!.id}`, {
			method: "DELETE",
			headers: authedHeaders,
		});
		expect(revoked.status).toBe(200);

		const after = await call("/auth/client/sessions", { headers });
		const afterBody = await after.json() as { data: { current: string; sessions: Array<{ id: string }> } };
		expect(afterBody.data.sessions).toHaveLength(1);
		expect(afterBody.data.sessions[0]?.id).toBe(listBody.data.current);
	});

	it("throttles repeated launcher logins per nickname", async () => {
		await registerSteve();

		const statuses: number[] = [];
		for (let attempt = 0; attempt < 7; attempt += 1) {
			const response = await post("/auth/client/login", { nickname: "Steve", password: "wrong-pass" });
			statuses.push(response.status);
		}

		expect(statuses.slice(0, 5).every((status) => status === 400)).toBe(true);
		expect(statuses.at(-1)).toBe(429);

		const failures = state.securityEvents.filter((event) => event.event === "login_failed");
		expect(failures.length).toBeGreaterThanOrEqual(5);
		expect(failures.every((event) => event.result === "failure")).toBe(true);
		expect(state.securityEvents.some((event) => event.event === "lockout" && event.result === "blocked")).toBe(true);
		expect(authAlerts.some((alert) => alert.title.startsWith("Auth lockout:"))).toBe(true);
	});

	it("requires a CAP token for recovery when bot checks are on", async () => {
		await setOption("botCheckEnabled", true);

		const response = await post("/auth/recover", {
			nickname: "Steve",
			phrase: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
			newPass: "hunter22",
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "TOKEN_IS_NOT_PROVIDED" });
	});
});

describe("account security notifications", () => {
	async function loginSteve() {
		const response = await post("/auth/login/basic", { nickname: "Steve", password: "hunter22" });
		expect(response.status).toBe(200);
		const cookie = sessionCookie(response);
		expect(cookie).toBeTruthy();
		return cookie!;
	}

	type EventSeed = {
		nickname?: string;
		event: string;
		result?: string;
		metadata?: unknown;
		created_at?: Date;
	};

	function addSecurityEvent(seed: EventSeed) {
		const row = {
			id: state.securityEvents.length + 1,
			account_id: 1,
			nickname: seed.nickname ?? "Steve",
			event: seed.event,
			result: seed.result ?? "success",
			ip: "10.0.0.1",
			user_agent: "test-agent",
			metadata: seed.metadata ?? {},
			created_at: seed.created_at ?? new Date(),
			read_at: null as Date | null,
		};
		state.securityEvents.push(row);
		return row.id;
	}

	function addLoginEvent(overrides: Partial<(typeof state.loginEvents)[number]> = {}) {
		const row = {
			id: state.loginEvents.length + 1,
			nickname: "Steve",
			ip: "10.0.0.2",
			browser: "Chrome 131",
			os: "macOS 14",
			platform: "desktop",
			client: "web",
			device_key: "device-key",
			new_device: true,
			created_at: new Date(),
			read_at: null as Date | null,
			...overrides,
		};
		state.loginEvents.push(row);
		return row.id;
	}

	it("maps auth events to owner notifications and hides unrelated or expired rows", async () => {
		await registerSteve();
		const cookie = await loginSteve();
		state.securityEvents.length = 0;
		state.loginEvents.length = 0;

		addSecurityEvent({ event: "lockout", result: "blocked", metadata: { context: "web login", failures: 5 } });
		addSecurityEvent({ event: "password_changed", metadata: { revokedSessions: 2, revokedTokens: 1 } });
		addSecurityEvent({ event: "password_reset", metadata: { method: "recovery_phrase", revokedSessions: 1 } });
		addSecurityEvent({ event: "two_factor_enabled", metadata: { backupCodes: 10 } });
		addSecurityEvent({ event: "two_factor_disabled" });
		addSecurityEvent({ event: "recovery_phrase_created", metadata: { rotated: true } });
		addSecurityEvent({ event: "session_revoked", metadata: { scope: "current" } });
		addSecurityEvent({ event: "sessions_revoked", metadata: { scope: "others", revoked: 3 } });
		addSecurityEvent({ event: "login_failed", result: "failure", metadata: { reason: "invalid_password" } });
		addSecurityEvent({ event: "register" });
		addSecurityEvent({
			event: "password_changed",
			created_at: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000),
		});
		addLoginEvent();
		addLoginEvent({ new_device: false });

		const response = await call("/account/security/notifications", { headers: { cookie } });
		expect(response.status).toBe(200);
		const body = await response.json() as {
			data: { unreadCount: number; notifications: Array<Record<string, unknown>> };
		};
		const types = body.data.notifications.map((item) => item.type);

		expect(body.data.unreadCount).toBe(9);
		expect(body.data.notifications).toHaveLength(9);
		expect(types).toEqual(expect.arrayContaining([
			"new_login",
			"lockout",
			"password_changed",
			"password_reset",
			"two_factor_enabled",
			"two_factor_disabled",
			"recovery_phrase_created",
			"session_revoked",
		]));
		expect(types).not.toContain("login_failed");
		expect(JSON.stringify(body)).not.toContain("method");
		expect(JSON.stringify(body)).not.toContain("failure");

		const lockout = body.data.notifications.find((item) => item.type === "lockout");
		expect(lockout?.context).toBe("web login");
		expect(lockout).not.toHaveProperty("metadata");
		const login = body.data.notifications.find((item) => item.type === "new_login");
		expect(login).toMatchObject({
			client: "web",
			browser: "Chrome 131",
			os: "macOS 14",
			platform: "desktop",
			ip: "10.0.0.2",
		});
	});

	it("keeps notification ownership and read state isolated per account", async () => {
		await registerSteve();
		const cookie = await loginSteve();
		state.securityEvents.length = 0;
		state.loginEvents.length = 0;

		const ownId = addSecurityEvent({ event: "password_changed" });
		const foreignId = addSecurityEvent({ nickname: "Bob", event: "two_factor_disabled" });
		const loginId = addLoginEvent({ new_device: true });
		const foreignLoginId = addLoginEvent({ nickname: "Bob", new_device: true });

		const initial = await call("/account/security/notifications", { headers: { cookie } });
		const initialBody = await initial.json() as {
			data: { unreadCount: number; notifications: Array<{ id: string }> };
		};
		expect(initialBody.data.unreadCount).toBe(2);
		expect(initialBody.data.notifications.map((item) => item.id).sort()).toEqual([
			`login:${loginId}`,
			`security:${ownId}`,
		].sort());

		const foreignRead = await post("/account/security/notifications/read", {
			ids: [`security:${foreignId}`, `login:${foreignLoginId}`],
		}, { headers: { cookie } });
		expect(foreignRead.status).toBe(200);
		expect(state.securityEvents.find((row) => row.id === foreignId)?.read_at).toBeNull();
		expect(state.loginEvents.find((row) => row.id === foreignLoginId)?.read_at).toBeNull();

		const ownRead = await post("/account/security/notifications/read", {
			ids: [`security:${ownId}`],
		}, { headers: { cookie } });
		expect(ownRead.status).toBe(200);
		expect(await ownRead.json()).toEqual({ data: { unreadCount: 1 } });
		expect(state.securityEvents.find((row) => row.id === ownId)?.read_at).toBeInstanceOf(Date);
		expect(state.loginEvents.find((row) => row.id === loginId)?.read_at).toBeNull();

		const allRead = await post("/account/security/notifications/read", { all: true }, { headers: { cookie } });
		expect(allRead.status).toBe(200);
		expect(await allRead.json()).toEqual({ data: { unreadCount: 0 } });
		expect(state.loginEvents.find((row) => row.id === loginId)?.read_at).toBeInstanceOf(Date);
		expect(state.securityEvents.find((row) => row.id === foreignId)?.read_at).toBeNull();

		const after = await call("/account/security/notifications", { headers: { cookie } });
		const afterBody = await after.json() as {
			data: { unreadCount: number; notifications: Array<{ read: boolean }> };
		};
		expect(afterBody.data.unreadCount).toBe(0);
		expect(afterBody.data.notifications.every((item) => item.read)).toBe(true);
	});

	it("requires an authenticated owner and rejects empty read requests", async () => {
		const anonymous = await call("/account/security/notifications");
		expect(anonymous.status).toBe(401);

		await registerSteve();
		const cookie = await loginSteve();
		const empty = await post("/account/security/notifications/read", {}, { headers: { cookie } });
		expect(empty.status).toBe(400);
		expect(await empty.json()).toEqual({ error: "INVALID_NOTIFICATION_IDS" });
	});
});
