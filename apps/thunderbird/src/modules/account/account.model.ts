import { bisquite } from "#/shared/database/bisquite-db";
import { general } from "#/shared/database/general-db";
import { lobby } from "#/shared/database/lobby-db";
import { luckperms } from "#/shared/database/luckperms-db";
import { playerpoints } from "#/shared/database/playerpoints-db";
import { reputation } from "#/shared/database/reputation-db";
import { getPlayerUUIDCacheRedisKey } from "@repo/core/modules/player";
import { auth, authLogger } from "#/modules/auth/auth.model";
import { session } from "#/modules/auth/login.model";
import { tokenService } from "#/modules/yggdrasil/token.model";
import { redisService } from "#/shared/redis/client";
import { revokeGameSession } from "#/shared/services/game-session";
import { type Static, t } from "elysia";
import { recordAuthEvent } from "#/modules/auth/auth-events.model";
import { sendAuthAlert } from "#/shared/services/auth-alert";

type Base = {
	nickname: string;
};

// Deletes the canonical account and everything keyed to it. External stores are
// best effort: a missing row in one of them must not block the deletion.
export async function deleteAccount({
	nickname,
	ip,
}: { ip: string } & Base): Promise<{ ok: true } | { ok: false; error: "NOT_FOUND" }> {
	const account = await auth.getAccount(nickname);

	if (!account) return { ok: false, error: "NOT_FOUND" };

	const { uuid } = account;

	await Promise.allSettled([
		bisquite.deleteFrom("cmi_users").where("username", "=", nickname).execute(),
		lobby.deleteFrom("ajparkour_players").where("name", "=", nickname).execute(),
		reputation.deleteFrom("reputation").where("uuid", "=", uuid).execute(),
		playerpoints.deleteFrom("playerpoints_username_cache").where("username", "=", nickname).execute(),
		luckperms.deleteFrom("luckperms_players").where("uuid", "=", uuid).execute(),
	]);

	await general.transaction().execute(async (trx) => {
		await trx.deleteFrom("account_credentials").where("account_id", "=", account.id).execute();
		await trx.deleteFrom("accounts").where("id", "=", account.id).execute();
		await trx.deleteFrom("players").where("lower_case_nickname", "=", nickname.toLowerCase()).execute();
	});

	const revokedTokens = await tokenService.revokeAccount(account.id);
	const revokedSessions = await session.deleteAll(account.nickname);

	await redisService.getInstance().del(getPlayerUUIDCacheRedisKey(nickname)).catch(() => undefined);
	await revokeGameSession(nickname).catch(() => undefined);

	authLogger.info(
		`Account deleted: ${account.nickname} (uuid=${uuid}, ip=${ip}); ${revokedTokens} game token(s), ${revokedSessions} session(s) revoked`,
	);

	return { ok: true };
}

export const changePasswordSchema = t.Object({
	currentPass: t.String({ minLength: 1 }),
	newPass: t.String({ minLength: 8, maxLength: 32 }),
});

export type ChangePasswordError = "NOT_FOUND" | "PASSWORD_OR_LOGIN_INCORRECT" | "PASSWORD_IS_UNSAFE";

/**
 * Changes the password of an account. Only `account_credentials` is written:
 * the legacy `AUTH` table (LimboAuth) is no longer part of the login path.
 */
export async function changePassword({
	nickname,
	currentPass,
	newPass,
	ip,
	userAgent,
}: Static<typeof changePasswordSchema> & { ip: string; userAgent?: string | null } & Base): Promise<{ ok: true } | { ok: false; error: ChangePasswordError }> {
	if (!(await auth.validatePassword(newPass))) return { ok: false, error: "PASSWORD_IS_UNSAFE" };

	const account = await auth.getAccount(nickname);
	if (!account) return { ok: false, error: "NOT_FOUND" };

	if (!(await Bun.password.verify(currentPass, account.hash))) {
		return { ok: false, error: "PASSWORD_OR_LOGIN_INCORRECT" };
	}

	const passHash = await Bun.password.hash(newPass, {
		algorithm: "bcrypt",
		cost: 10,
	});

	await general.transaction().execute(async (trx) => {
		await trx
			.updateTable("account_credentials")
			.set({ password_hash: passHash, password_updated_at: new Date() })
			.where("account_id", "=", account.id)
			.execute();

		await trx
			.updateTable("auth_trusted_devices")
			.set({ revoked_at: new Date() })
			.where("account_id", "=", account.id)
			.where("revoked_at", "is", null)
			.execute();
	});

	// A password change ends every existing credential: launcher/web sessions,
	// the 24h game session and game tokens issued before it.
	await revokeGameSession(nickname).catch(() => undefined);
	const revokedTokens = await tokenService.revokeAccount(account.id);
	const revokedSessions = await session.deleteAll(account.nickname);

	authLogger.info(
		`Password changed for ${account.nickname} (ip=${ip}); revoked ${revokedTokens} game token(s), ${revokedSessions} session(s)`,
	);

	await Promise.all([
		recordAuthEvent({
			nickname: account.nickname,
			accountId: account.id,
			event: "password_changed",
			result: "success",
			ip,
			userAgent: userAgent ?? null,
			metadata: { revokedSessions, revokedTokens },
		}),
		sendAuthAlert({
			title: `Password changed: ${account.nickname}`,
			message: `Password changed from ${ip}; ${revokedSessions} session(s) and ${revokedTokens} game token(s) revoked.`,
			severity: "warning",
		}),
	]);

	return { ok: true };
}
