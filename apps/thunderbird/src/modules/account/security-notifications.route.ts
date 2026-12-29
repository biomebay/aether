import Elysia, { t } from "elysia";
import { defineRequiredUser } from "#/lib/define";
import { buildRouteSummary } from "#/lib/routes";
import { withData, withError } from "#/shared/schemas";
import { wrapError } from "@repo/shared/lib/helpers";
import {
	getSecurityNotifications,
	markSecurityNotificationsRead,
	SECURITY_NOTIFICATION_TYPES,
} from "./security-notifications.model";

const notificationSchema = t.Object({
	id: t.String(),
	type: t.UnionEnum([...SECURITY_NOTIFICATION_TYPES]),
	createdAt: t.String(),
	read: t.Boolean(),
	ip: t.Nullable(t.String()),
	client: t.Nullable(t.String()),
	browser: t.Nullable(t.String()),
	os: t.Nullable(t.String()),
	platform: t.Nullable(t.String()),
	context: t.Nullable(t.String()),
	revoked: t.Nullable(t.Number()),
});

const notificationsSchema = t.Object({
	unreadCount: t.Number(),
	notifications: t.Array(notificationSchema),
});

export const accountSecurityNotifications = new Elysia()
	.use(defineRequiredUser())
	.group("/security/notifications", (app) => app
		.get("/", async ({ nickname }) => {
			return { data: await getSecurityNotifications(nickname) };
		}, {
			response: {
				200: withData(notificationsSchema),
			},
			detail: {
				summary: buildRouteSummary("Get owner security notifications"),
			},
		})
		.post("/read", async ({ nickname, body, status }) => {
			if (!body.all && (!body.ids || body.ids.length === 0)) {
				return status(400, wrapError("INVALID_NOTIFICATION_IDS"));
			}

			try {
				return { data: await markSecurityNotificationsRead(nickname, body) };
			} catch (error) {
				if (error instanceof Error && error.message === "INVALID_NOTIFICATION_IDS") {
					return status(400, wrapError("INVALID_NOTIFICATION_IDS"));
				}
				throw error;
			}
		}, {
			body: t.Object({
				ids: t.Optional(t.Array(
					t.String({ minLength: 7, maxLength: 64 }),
					{ maxItems: 100 },
				)),
				all: t.Optional(t.Boolean()),
			}),
			response: {
				200: withData(t.Object({ unreadCount: t.Number() })),
				400: withError(t.UnionEnum(["INVALID_NOTIFICATION_IDS"])),
			},
			detail: {
				summary: buildRouteSummary("Mark owner security notifications as read"),
			},
		}),
	);
