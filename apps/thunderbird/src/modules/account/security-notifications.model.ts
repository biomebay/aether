import { general } from "#/shared/database/general-db";

export const SECURITY_NOTIFICATION_TYPES = [
	"new_login",
	"lockout",
	"password_changed",
	"password_reset",
	"two_factor_enabled",
	"two_factor_disabled",
	"recovery_phrase_created",
	"session_revoked",
] as const;

export type SecurityNotificationType = (typeof SECURITY_NOTIFICATION_TYPES)[number];

const SECURITY_EVENT_TYPES: Record<string, SecurityNotificationType> = {
	lockout: "lockout",
	password_changed: "password_changed",
	password_reset: "password_reset",
	// Forward-compatible alias if a dedicated recovery-phrase use event is recorded later.
	recovery_phrase_used: "password_reset",
	two_factor_enabled: "two_factor_enabled",
	two_factor_disabled: "two_factor_disabled",
	recovery_phrase_created: "recovery_phrase_created",
	session_revoked: "session_revoked",
	sessions_revoked: "session_revoked",
};

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const QUERY_LIMIT = 100;
const DEFAULT_LIMIT = 50;

export type SecurityNotification = {
	id: string;
	type: SecurityNotificationType;
	createdAt: string;
	read: boolean;
	ip: string | null;
	client: string | null;
	browser: string | null;
	os: string | null;
	platform: string | null;
	context: string | null;
	revoked: number | null;
};

export type SecurityNotificationsPayload = {
	unreadCount: number;
	notifications: SecurityNotification[];
};

export type MarkSecurityNotificationsInput = {
	ids?: string[];
	all?: boolean;
};

function toIso(value: Date | string): string {
	return (value instanceof Date ? value : new Date(value)).toISOString();
}

function metadataRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: {};
}

function safeString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

function safeClient(value: unknown): "web" | "launcher" | null {
	return value === "web" || value === "launcher" ? value : null;
}

function safeCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value)
		? Math.max(0, Math.floor(value))
		: null;
}

type SecurityEventRow = {
	id: number | string;
	event: string;
	result: string;
	ip: string | null;
	metadata: unknown;
	created_at: Date | string;
	read_at: Date | string | null;
};

type LoginEventRow = {
	id: number | string;
	ip: string;
	browser: string;
	os: string;
	platform: string;
	client: string;
	created_at: Date | string;
	read_at: Date | string | null;
};

/** Maps persisted events to owner-safe notifications; raw metadata is never returned. */
export function mapSecurityEvent(row: SecurityEventRow): SecurityNotification | null {
	const type = SECURITY_EVENT_TYPES[row.event];
	if (!type) return null;

	// Failed ordinary attempts are not notifications; a lockout itself is.
	if (row.result !== "success" && row.event !== "lockout") return null;

	const metadata = metadataRecord(row.metadata);
	const revoked = safeCount(metadata.revoked) ?? safeCount(metadata.revokedSessions);

	return {
		id: `security:${String(row.id)}`,
		type,
		createdAt: toIso(row.created_at),
		read: row.read_at !== null,
		ip: row.ip ?? null,
		client: safeClient(metadata.client),
		browser: null,
		os: null,
		platform: null,
		context: row.event === "lockout" ? safeString(metadata.context) : null,
		revoked,
	};
}

export function mapLoginEvent(row: LoginEventRow): SecurityNotification {
	return {
		id: `login:${String(row.id)}`,
		type: "new_login",
		createdAt: toIso(row.created_at),
		read: row.read_at !== null,
		ip: row.ip ?? null,
		client: safeClient(row.client),
		browser: safeString(row.browser),
		os: safeString(row.os),
		platform: safeString(row.platform),
		context: null,
		revoked: null,
	};
}

function clampLimit(limit: number): number {
	return Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT, 1), 100);
}

/**
 * Lists owner-facing notifications from the two existing Auth event tables.
 * Every query is scoped to the authenticated nickname; no caller-supplied
 * account identifier is accepted.
 */
export async function getSecurityNotifications(
	nickname: string,
	limit = DEFAULT_LIMIT,
): Promise<SecurityNotificationsPayload> {
	const cutoff = new Date(Date.now() - RETENTION_MS);

	const [securityRows, loginRows] = await Promise.all([
		general
			.selectFrom("auth_security_events")
			.select(["id", "event", "result", "ip", "metadata", "created_at", "read_at"])
			.where("nickname", "=", nickname)
			.where("created_at", ">=", cutoff)
			.where("event", "in", Object.keys(SECURITY_EVENT_TYPES))
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(QUERY_LIMIT)
			.execute(),
		general
			.selectFrom("auth_login_events")
			.select(["id", "ip", "browser", "os", "platform", "client", "created_at", "read_at"])
			.where("nickname", "=", nickname)
			.where("new_device", "=", true)
			.where("created_at", ">=", cutoff)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(QUERY_LIMIT)
			.execute(),
	]);

	const notifications = [
		...securityRows.map((row) => mapSecurityEvent(row as SecurityEventRow)),
		...loginRows.map((row) => mapLoginEvent(row as LoginEventRow)),
	].filter((notification): notification is SecurityNotification => notification !== null);

	notifications.sort((left, right) => (
		right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
	));

	return {
		unreadCount: notifications.filter((notification) => !notification.read).length,
		notifications: notifications.slice(0, clampLimit(limit)),
	};
}

/**
 * Marks selected notification ids (or all owner notifications) as read.
 * Unknown or foreign ids are ignored because updates always include nickname.
 */
export async function markSecurityNotificationsRead(
	nickname: string,
	input: MarkSecurityNotificationsInput,
): Promise<{ unreadCount: number }> {
	if (!input.all && (!input.ids || input.ids.length === 0)) {
		throw new Error("INVALID_NOTIFICATION_IDS");
	}

	const now = new Date();
	const cutoff = new Date(Date.now() - RETENTION_MS);

	if (input.all) {
		await Promise.all([
			general
				.updateTable("auth_security_events")
				.set({ read_at: now })
				.where("nickname", "=", nickname)
				.where("read_at", "is", null)
				.where("created_at", ">=", cutoff)
				.where("event", "in", Object.keys(SECURITY_EVENT_TYPES))
				.execute(),
			general
				.updateTable("auth_login_events")
				.set({ read_at: now })
				.where("nickname", "=", nickname)
				.where("read_at", "is", null)
				.where("new_device", "=", true)
				.where("created_at", ">=", cutoff)
				.execute(),
		]);
	} else {
		const securityIds: string[] = [];
		const loginIds: string[] = [];

		for (const raw of input.ids ?? []) {
			const match = /^(security|login):(\d+)$/.exec(raw);
			if (!match) continue;
			(match[1] === "security" ? securityIds : loginIds).push(match[2]);
		}

		if (securityIds.length === 0 && loginIds.length === 0) {
			throw new Error("INVALID_NOTIFICATION_IDS");
		}

		await Promise.all([
			securityIds.length > 0
				? general
					.updateTable("auth_security_events")
					.set({ read_at: now })
					.where("nickname", "=", nickname)
					.where("id", "in", securityIds)
					.where("read_at", "is", null)
					.where("created_at", ">=", cutoff)
					.execute()
				: Promise.resolve(),
			loginIds.length > 0
				? general
					.updateTable("auth_login_events")
					.set({ read_at: now })
					.where("nickname", "=", nickname)
					.where("id", "in", loginIds)
					.where("read_at", "is", null)
					.where("created_at", ">=", cutoff)
					.execute()
				: Promise.resolve(),
		]);
	}

	const { unreadCount } = await getSecurityNotifications(nickname, 1);
	return { unreadCount };
}
