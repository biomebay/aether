import Elysia from "elysia";
import { rating } from "#/modules/server/rating";
import { catalog } from "#/modules/server/catalog";
import { status } from "#/modules/server/status";
import { events } from "#/modules/server/events";
import { lands } from "#/modules/server/lands";
import { playerGroup } from "./player";
import { tasks } from "./tasks";
import { validateBannedStatus } from "#/lib/validators";
import { skinGroup } from "./skin";
import { referrals } from "./referals";
import { resourcePack } from "#/modules/server/resourcepack";
import { ranks } from "./ranks";
import { serverTwoFactor } from "#/modules/auth/server-two-factor.route";

export const serverGroup = new Elysia()
	.group("/server", (app) => app
		.group("", (app) => app
			.use(rating)
			.use(lands)
			.use(catalog)
			.use(resourcePack)
			.use(status)
			.use(events)
			.use(tasks)
			.use(skinGroup)
			.use(referrals)
			.use(ranks)
			.use(serverTwoFactor)
		)
		.group("", app => app
			.use(validateBannedStatus())
			.use(playerGroup)
		)
	);