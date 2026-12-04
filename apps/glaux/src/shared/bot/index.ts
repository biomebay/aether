import { Bot } from "gramio";
import { getEnv } from "../env";
import { invariant } from "@repo/shared/utils";
import { GUARD_COMMANDS } from "./cmds";
import { logger } from "../logger";
import { chats } from "./chats";

let instance: Bot | null = null;

export const bot = {
  logger: logger.child({ name: "bot" }),
  getOptionalInstance(): Bot | null {
    return instance;
  },
	getInstance(): Bot {
		invariant(instance, "Bot is not defined");
		return instance;
	},
	async start(): Promise<void> {
		const token = getEnv().PROD ? getEnv().BOT_GUARD_TOKEN : getEnv().BOT_GUARD_TOKEN_DEV;
		if (!token) throw new Error("BOT_GUARD_TOKEN is not defined");

		const apiBase = getEnv().TG_API_BASE;

		const conn = new Bot(token, apiBase ? { api: { baseURL: apiBase } } : undefined)
			.onStart(async ({ updatesFrom, plugins, info }) => {
				this.logger.debug({ updatesFrom, plugins, info })
			})
			.onError((ctx) => {
				this.logger.error("Update Error:", ctx.error);
			});

		// Handlers must be registered before polling starts, and the instance must
		// be visible to the command handlers even if `start()` is slow: the boot
		// pipe has a timeout and would otherwise leave the bot dead.
		instance = conn;

		// Telegram is an external dependency: an outage of the API relay must
		// degrade alerts, not take the whole panel API down at boot.
		try {
			await this._init(conn);
			await conn.start();
		} catch (error) {
			this.logger.error({
				message: "Telegram bot failed to start; continuing without polling",
				error,
			});
		}
	},
	async _init(instance: Bot) {
		try {
			instance.api
				.setMyCommands({
					commands: [{ command: "start", description: "Начать" }],
				})
				.catch((e) => this.logger.error(e));

			const initCommands = () => {
				// Only direct messages are handled: the bot is a private admin
				// tool now, groups and channels are ignored entirely.
				const isAllowedUser = (ctx: { chat: { id: number } }) =>
					chats.getData().has(String(ctx.chat.id));

				try {
					for (const { name, handlers } of GUARD_COMMANDS) {
						instance.command(name, async (ctx) => {
							if (ctx.chat.type !== "private") return;

							if (!isAllowedUser(ctx)) {
								if (handlers?.public) {
									return handlers.public(ctx);
								}
								return;
							}

							if (handlers?.private) {
								return handlers.private(ctx);
							}
							return;
						});

						this.logger.info(`Command "${name}" inited`);
					}
				} catch (e) {
					this.logger.error(`Init commands error`, e);
				}
			};

			initCommands();
		} catch (e) {
			this.logger.error("Bot initialization failed:", e);
		}
	},
};
