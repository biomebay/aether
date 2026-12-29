import { beforeEach, describe, expect, it, mock } from "bun:test";
import { beforeAll } from "bun:test";
import Elysia from "elysia";

const fakeEnv: { SERVER_BRIDGE_SECRET?: string } = {
	SERVER_BRIDGE_SECRET: "test-bridge-secret-123456",
};

let currentHash = "";
let allow = true;
const setupCalls: string[] = [];
const confirmCalls: Array<{ nickname: string; code: string }> = [];
let confirmResult: string[] | null = ["BACKUP-1", "BACKUP-2"];
let confirmError: Error | null = null;

mock.module("#/shared/env", () => ({
	getEnv: () => fakeEnv,
	isProduction: false,
	initEnv: () => {},
}));

mock.module("#/shared/services/rate-limit", () => ({
	allowRequest: async () => allow,
}));

mock.module("#/modules/auth/auth.model", () => ({
	auth: {
		getAccount: async (nickname: string) => (
			nickname.toLowerCase() === "steve"
				? { id: 1, nickname: "Steve", hash: currentHash }
				: null
		),
	},
}));

mock.module("#/modules/auth/two-factor.model", () => ({
	startTwoFactorSetup: async (nickname: string) => {
		setupCalls.push(nickname);
		return { secret: "SECRET", otpauth: "otpauth://totp/Biomebay:Steve?secret=SECRET" };
	},
	confirmTwoFactorSetup: async (nickname: string, code: string) => {
		confirmCalls.push({ nickname, code });
		if (confirmError) throw confirmError;
		return confirmResult;
	},
}));

// Dynamic import is required here: mock.module must run before the route module
// captures its dependencies.
const { serverTwoFactor } = await import("./server-two-factor.route");

function statusCode(value: unknown): number | undefined {
	if (typeof value !== "object" || value === null || !("code" in value)) return undefined;
	return typeof value.code === "number" ? value.code : undefined;
}

function responseError(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("response" in value)) return undefined;
	const response = value.response;
	if (typeof response !== "object" || response === null || !("error" in response)) return undefined;
	return typeof response.error === "string" ? response.error : undefined;
}

const app = new Elysia()
	.onError(({ error, code, set }) => {
		const customStatus = statusCode(error);
		if (customStatus !== undefined) set.status = customStatus;
		if (code === "PARSE") return { error: "BAD_REQUEST" };
		const responseErrorText = responseError(error);
		if (responseErrorText) return { error: responseErrorText };
		if (error instanceof Error) return { error: error.message };
		return { error: "INTERNAL_SERVER_ERROR" };
	})
	.group("/server", (server) => server.use(serverTwoFactor));

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
	return app.handle(new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	}));
}

const validHeaders = () => ({
	"x-server-bridge": "test-bridge-secret-123456",
	"x-server-id": "bisquite",
});

beforeAll(async () => {
	currentHash = await Bun.password.hash("hunter22");
});

beforeEach(() => {
	fakeEnv.SERVER_BRIDGE_SECRET = "test-bridge-secret-123456";
	allow = true;
	setupCalls.length = 0;
	confirmCalls.length = 0;
	confirmResult = ["BACKUP-1", "BACKUP-2"];
	confirmError = null;
});

describe("server 2FA HTTP bridge", () => {
	it("rejects a missing bridge secret without touching the account", async () => {
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "hunter22",
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "FORBIDDEN" });
		expect(setupCalls).toHaveLength(0);
	});

	it("returns disabled when the API has no bridge secret", async () => {
		fakeEnv.SERVER_BRIDGE_SECRET = undefined;
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "hunter22",
		}, validHeaders());

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "BRIDGE_DISABLED" });
	});

	it("requires a valid server id header", async () => {
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "hunter22",
		}, { "x-server-bridge": "test-bridge-secret-123456" });

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
	});

	it("rejects a wrong password for a known account", async () => {
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "wrong-password",
		}, validHeaders());

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "PASSWORD_OR_LOGIN_INCORRECT" });
		expect(setupCalls).toHaveLength(0);
	});

	it("starts setup and returns the secret and otpauth URL", async () => {
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "hunter22",
		}, validHeaders());

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			secret: "SECRET",
			otpauth: "otpauth://totp/Biomebay:Steve?secret=SECRET",
		});
		expect(setupCalls).toEqual(["Steve"]);
	});

	it("confirms setup and returns backup codes", async () => {
		const response = await post("/server/2fa/confirm", {
			nickname: "Steve",
			code: "123456",
		}, validHeaders());

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ backupCodes: ["BACKUP-1", "BACKUP-2"] });
		expect(confirmCalls).toEqual([{ nickname: "Steve", code: "123456" }]);
	});

	it("maps pending and invalid confirm states for the plugin", async () => {
		confirmResult = null;
		const invalid = await post("/server/2fa/confirm", {
			nickname: "Steve",
			code: "123456",
		}, validHeaders());
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "INVALID_CODE" });

		confirmError = new Error("TWO_FACTOR_NOT_PENDING");
		const pending = await post("/server/2fa/confirm", {
			nickname: "Steve",
			code: "123456",
		}, validHeaders());
		expect(pending.status).toBe(400);
		expect(await pending.json()).toEqual({ error: "TWO_FACTOR_NOT_PENDING" });
	});

	it("rate limits bridge attempts per server and player", async () => {
		allow = false;
		const response = await post("/server/2fa/setup", {
			nickname: "Steve",
			password: "hunter22",
		}, validHeaders());

		expect(response.status).toBe(429);
		expect(await response.json()).toEqual({ error: "TOO_MANY_REQUESTS" });
	});
});
