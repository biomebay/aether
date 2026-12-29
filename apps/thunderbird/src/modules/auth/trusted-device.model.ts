import { encodeBase32LowerCaseNoPadding } from "@oslojs/encoding";
import { general } from "#/shared/database/general-db";
import { auth } from "#/modules/auth/auth.model";

export const TRUSTED_DEVICE_CLIENTS = ["web", "launcher"] as const;
export type TrustedDeviceClient = (typeof TRUSTED_DEVICE_CLIENTS)[number];

export const TRUSTED_DEVICE_TTL_DAYS = 30;
const TRUSTED_DEVICE_TTL_MS = TRUSTED_DEVICE_TTL_DAYS * 24 * 60 * 60 * 1000;

function generateToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return encodeBase32LowerCaseNoPadding(bytes);
}

function hashToken(token: string): string {
	return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export const trustedDevice = {
	getExpiresAt: (now = Date.now()) => new Date(now + TRUSTED_DEVICE_TTL_MS),

	/** Creates a device token and returns it once; only its hash is stored. */
	async create(input: {
		nickname: string;
		client: TrustedDeviceClient;
		ip?: string;
		userAgent?: string;
	}): Promise<{ token: string; expiresAt: Date } | null> {
		const account = await auth.getAccount(input.nickname);
		if (!account) return null;

		const token = generateToken();
		const expiresAt = trustedDevice.getExpiresAt();

		await general
			.insertInto("auth_trusted_devices")
			.values({
				account_id: account.id,
				token_hash: hashToken(token),
				client: input.client,
				ip: input.ip ?? null,
				user_agent: input.userAgent ?? null,
				expires_at: expiresAt,
			})
			.execute();

		return { token, expiresAt };
	},

	async verify(input: {
		nickname: string;
		token: string | null | undefined;
		client: TrustedDeviceClient;
	}): Promise<boolean> {
		if (!input.token) return false;

		const account = await auth.getAccount(input.nickname);
		if (!account) return false;

		const row = await general
			.selectFrom("auth_trusted_devices")
			.select(["id"])
			.where("token_hash", "=", hashToken(input.token))
			.where("account_id", "=", account.id)
			.where("client", "=", input.client)
			.where("revoked_at", "is", null)
			.where("expires_at", ">", new Date())
			.executeTakeFirst();

		if (!row) return false;

		await general
			.updateTable("auth_trusted_devices")
			.set({ last_used_at: new Date() })
			.where("id", "=", row.id)
			.execute();

		return true;
	},

	/** Revokes every trusted device for an account (password/2FA reset etc.). */
	async revokeAll(accountId: number): Promise<void> {
		await general
			.updateTable("auth_trusted_devices")
			.set({ revoked_at: new Date() })
			.where("account_id", "=", accountId)
			.where("revoked_at", "is", null)
			.execute();
	},
};
