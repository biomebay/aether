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
	tokenService: { revokeSession: async () => {} },
}));
mock.module("#/modules/account/account.model", () => ({
	changePassword: async () => ({ ok: true }),
}));

mock.module("#/lib/plugins/index", () => ({
	ipPlugin: () => new Elysia({ name: "ipPlugin" })
		.derive(({ headers }: { headers: Record<string, string | undefined> }) => ({ ip: clientIp(headers) }))
		.as("global"),
}));

const { auth } = await import("#/modules/auth");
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
	.use(auth);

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
	fakeRedis.strings.clear();
	fakeRedis.zsets.clear();
	fakeRedis.hashes.clear();

	state.accounts.length = 0;
	state.players.length = 0;
	state.findout.length = 0;
	state.referrals.length = 0;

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
		expect(qr.url).toBe(`https://app.fasberry.fun/qr?token=${qr.token}`);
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
	});
});
