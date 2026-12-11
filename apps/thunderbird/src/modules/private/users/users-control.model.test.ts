import { beforeEach, describe, expect, it, mock } from "bun:test";

type Command = { parent: string; value: string; meta?: unknown };

const commands: Command[] = [];
let failNicknames = new Set<string>();

mock.module("#/shared/nats/command", () => ({
	PROXY_COMMAND_SERVER: "velocity-1",
	callServerCommand: async (command: Command) => {
		commands.push(command);
		if (failNicknames.has(command.value.split(" ")[0])) throw new Error("proxy rejected");
		return { result: "success" };
	},
}));
mock.module("#/shared/database/general-db", () => ({ general: {} }));
mock.module("#/shared/services/permission-cache", () => ({ clearPermissionCache: () => {} }));
mock.module("#/shared/services/game-session", () => ({ revokeGameSession: async () => {} }));

const { restrictUser } = await import("./users-control.model");

beforeEach(() => {
	commands.length = 0;
	failNicknames = new Set();
});

describe("restrictUser", () => {
	it("sends a LibertyBans ban command to the proxy", async () => {
		const result = await restrictUser({
			type: "ban",
			nicknames: ["Steve"],
			args: { time: "7d", reason: "spam" },
		});

		expect(result).toEqual({ ok: true, type: "ban", payload: ["Steve"] });
		expect(commands).toEqual([
			{
				parent: "ban",
				value: "Steve 7d spam",
				meta: { server: "velocity-1", commandId: expect.any(String) },
			},
		]);
	});

	it("omits missing arguments", async () => {
		await restrictUser({ type: "kick", nicknames: ["Alex"], args: {} });

		expect(commands[0]?.parent).toBe("kick");
		expect(commands[0]?.value).toBe("Alex");
	});

	it("does not append undefined to unban", async () => {
		await restrictUser({ type: "unban", nicknames: ["Steve"], args: {} });

		expect(commands[0]?.parent).toBe("unban");
		expect(commands[0]?.value).toBe("Steve");
	});

	it("runs the command for every nickname", async () => {
		await restrictUser({ type: "mute", nicknames: ["Steve", "Alex"], args: { time: "1h" } });

		expect(commands.map((command) => command.parent)).toEqual(["mute", "mute"]);
		expect(commands.map((command) => command.value)).toEqual(["Steve 1h", "Alex 1h"]);
	});

	it("returns only applied nicknames when one command fails", async () => {
		failNicknames = new Set(["Alex"]);

		const result = await restrictUser({ type: "kick", nicknames: ["Steve", "Alex"], args: {} });

		expect(result).toEqual({ ok: false, type: "kick", payload: ["Steve"], failed: ["Alex"] });
	});
});
