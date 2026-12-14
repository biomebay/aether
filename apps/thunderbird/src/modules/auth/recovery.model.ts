import { general } from "#/shared/database/general-db";
import { revokeGameSession } from "#/shared/services/game-session";
import { tokenService } from "#/modules/yggdrasil/token.model";
import { auth, authLogger } from "./auth.model";
import { session } from "./login.model";
import { generatePhraseWords, isValidPhrase, normalizePhrase } from "./recovery.phrase";

const PHRASE_WORDS = 12;
const DUMMY_HASH = "$2b$10$1Pk3Hp5dHx0B45pPvSlDyu9FNpFN2U84l8LYcdkcVr/oZRtRg/05K";

export type RecoveryStatus = {
  active: boolean;
  createdAt: string | null;
  usedAt: string | null;
};

export type RecoveryError = "RECOVERY_INVALID" | "PASSWORD_IS_UNSAFE";

/** Words are case-insensitive and extra whitespace does not matter. */
async function getAccountId(nickname: string): Promise<number | null> {
  const account = await auth.getAccount(nickname);
  return account?.id ?? null;
}

async function verifyPhraseHash(nickname: string, phrase: string): Promise<boolean> {
  const account = await auth.getAccount(nickname);
  const normalized = normalizePhrase(phrase);

  if (!account) {
    await Bun.password.verify(normalized, DUMMY_HASH).catch(() => false);
    return false;
  }

  const row = await general
    .selectFrom("account_recovery")
    .select(["phrase_hash", "used_at"])
    .where("account_id", "=", account.id)
    .executeTakeFirst();

  // A used, missing or malformed phrase answers exactly like a wrong one.
  if (!row || row.used_at || !isValidPhrase(normalized)) {
    await Bun.password.verify(normalized, row?.phrase_hash ?? DUMMY_HASH).catch(() => false);
    return false;
  }

  return Bun.password.verify(normalized, row.phrase_hash).catch(() => false);
}

export async function getRecoveryStatus(nickname: string): Promise<RecoveryStatus> {
  const accountId = await getAccountId(nickname);
  if (!accountId) return { active: false, createdAt: null, usedAt: null };

  const row = await general
    .selectFrom("account_recovery")
    .select(["created_at", "used_at"])
    .where("account_id", "=", accountId)
    .executeTakeFirst();

  return {
    active: Boolean(row && !row.used_at),
    createdAt: row?.created_at ? new Date(row.created_at).toISOString() : null,
    usedAt: row?.used_at ? new Date(row.used_at).toISOString() : null,
  };
}

/** Creates (or rotates) the phrase and returns the words exactly once. */
export async function createRecoveryPhrase(nickname: string): Promise<string[] | null> {
  const account = await auth.getAccount(nickname);
  if (!account) return null;

  const words = generatePhraseWords();
  const hash = await Bun.password.hash(normalizePhrase(words.join(" ")));

  await general
    .insertInto("account_recovery")
    .values({ account_id: account.id, phrase_hash: hash })
    .onConflict((oc) =>
      oc.column("account_id").doUpdateSet({
        phrase_hash: hash,
        updated_at: new Date(),
        used_at: null,
      })
    )
    .execute();

  return words;
}

/**
 * Resets the password with a phrase. The phrase is burned, every session and
 * game token is revoked, and 2FA is cleared (the phrase is the last-resort
 * factor; keeping 2FA would lock out a user who lost the authenticator).
 */
export async function recoverAccount(input: {
  nickname: string;
  phrase: string;
  newPass: string;
  ip: string;
}): Promise<{ ok: true } | { ok: false; error: RecoveryError }> {
  if (!auth.validatePasswordSafe(input.newPass)) return { ok: false, error: "PASSWORD_IS_UNSAFE" };

  const account = await auth.getAccount(input.nickname);
  const valid = await verifyPhraseHash(input.nickname, input.phrase);

  if (!account || !valid) return { ok: false, error: "RECOVERY_INVALID" };

  const passHash = await Bun.password.hash(input.newPass, {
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
      .updateTable("account_recovery")
      .set({ used_at: new Date(), updated_at: new Date() })
      .where("account_id", "=", account.id)
      .execute();

    await trx.deleteFrom("account_totp").where("account_id", "=", account.id).execute();
    await trx.deleteFrom("account_backup_codes").where("account_id", "=", account.id).execute();
  });

  await revokeGameSession(input.nickname).catch(() => undefined);
  const revokedTokens = await tokenService.revokeAccount(account.id);
  const revokedSessions = await session.deleteAll(input.nickname);

  authLogger.info(
    `Password recovered with a recovery phrase for ${account.nickname} (ip=${input.ip}); revoked ${revokedTokens} token(s), ${revokedSessions} session(s)`,
  );

  return { ok: true };
}
