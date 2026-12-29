import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	type CompiledQuery,
	type DatabaseConnection,
	type QueryResult,
} from "kysely";

/**
 * Test doubles for the auth end-to-end suite.
 *
 * Every external dependency (Postgres, Redis, NATS, MinIO) is replaced with an
 * in-memory implementation that keeps the real query/session/route code in the
 * test. The fake driver answers the SQL the auth module actually emits and,
 * like `pg`, reports the affected-row count as a `bigint`.
 */

export type FakeAccount = {
	id: number;
	nickname: string;
	uuid: string;
	lower_nickname: string;
	password_hash: string | null;
};

export type FakeTrustedDevice = {
	id: string;
	account_id: number;
	token_hash: string;
	client: string;
	ip: string | null;
	user_agent: string | null;
	expires_at: Date;
	revoked_at: Date | null;
	last_used_at: Date | null;
};

export type FakeTotp = {
	account_id: number;
	secret: string;
	confirmed_at: Date | null;
	last_used_step: number | null;
};

export type FakeBackupCode = {
	id: number;
	account_id: number;
	code_hash: string;
	used_at: Date | null;
	created_at: Date;
};

export type FakeRecovery = {
	account_id: number;
	phrase_hash: string;
	created_at: Date;
	updated_at: Date;
	used_at: Date | null;
};

export type FakeSecurityEvent = {
	id: number;
	account_id: number | null;
	nickname: string;
	event: string;
	result: string;
	ip: string | null;
	user_agent: string | null;
	metadata: unknown;
	created_at: Date;
	read_at: Date | null;
};

export type FakeLoginEvent = {
	id: number;
	nickname: string;
	ip: string;
	browser: string;
	os: string;
	platform: string;
	client: string;
	device_key: string;
	new_device: boolean;
	created_at: Date;
	read_at: Date | null;
};

export type FakeDatabaseState = {
	accounts: FakeAccount[];
	securityEvents: FakeSecurityEvent[];
	loginEvents: FakeLoginEvent[];
	players: { nickname: string; uuid: string; created_at: Date }[];
	findout: { nickname: string; value: string }[];
	referrals: { referrer: string; referral: string }[];
	trustedDevices: FakeTrustedDevice[];
	accountTotp: FakeTotp[];
	accountBackupCodes: FakeBackupCode[];
	accountRecovery: FakeRecovery[];
	options: Map<string, boolean>;
};

const INSERT = /^insert into "([a-z_]+)"/;

class FakeConnection implements DatabaseConnection {
	constructor(private readonly state: FakeDatabaseState) {}

	async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
		const sql = query.sql.toLowerCase();
		const params = query.parameters as unknown[];

		const inserted = this.insert(sql, params);
		if (inserted) return { rows: inserted as R[], numAffectedRows: 1n };

		const updated = this.update(sql, params);
		if (updated) return { rows: updated as R[], numAffectedRows: 1n };

		const deleted = this.delete(sql, params);
		if (deleted !== null) return { rows: deleted as R[], numAffectedRows: BigInt(deleted.length) };

		return { rows: this.select(sql, params) as R[] };
	}

	// The auth module never streams; a query that does is a test bug.
	async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
		yield* [] as QueryResult<R>[];
		throw new Error("streaming is not supported by the fake driver");
	}

	private insert(sql: string, params: unknown[]): unknown[] | null {
		const table = INSERT.exec(sql)?.[1];
		if (!table) return null;

		switch (table) {
			case "account_totp": {
				const accountId = Number(params[0]);
				const secret = String(params[1]);
				const existing = this.state.accountTotp.find((row) => row.account_id === accountId);
				if (existing) {
					existing.secret = String(params[2] ?? secret);
					existing.confirmed_at = null;
					existing.last_used_step = null;
				} else {
					this.state.accountTotp.push({ account_id: accountId, secret, confirmed_at: null, last_used_step: null });
				}
				return [];
			}
			case "account_backup_codes": {
				for (let index = 0; index + 1 < params.length; index += 2) {
					this.state.accountBackupCodes.push({
						id: this.state.accountBackupCodes.length + 1,
						account_id: Number(params[index]),
						code_hash: String(params[index + 1]),
						used_at: null,
						created_at: new Date(),
					});
				}
				return [];
			}
			case "account_recovery": {
				const accountId = Number(params[0]);
				const phraseHash = String(params[1]);
				const existing = this.state.accountRecovery.find((row) => row.account_id === accountId);
				if (existing) {
					existing.phrase_hash = String(params[2] ?? phraseHash);
					existing.updated_at = new Date(params[3] as Date);
					existing.used_at = null;
				} else {
					this.state.accountRecovery.push({
						account_id: accountId,
						phrase_hash: phraseHash,
						created_at: new Date(),
						updated_at: new Date(),
						used_at: null,
					});
				}
				return [];
			}
			case "accounts": {
				const [uuid, nickname, lower] = params as string[];
				const account: FakeAccount = {
					id: this.state.accounts.length + 1,
					uuid,
					nickname,
					lower_nickname: lower,
					password_hash: null,
				};
				this.state.accounts.push(account);
				return [{ id: account.id }];
			}
			case "account_credentials": {
				const [accountId, hash] = params as [number, string];
				const account = this.state.accounts.find((row) => row.id === Number(accountId));
				if (account) account.password_hash = hash;
				return [];
			}
			case "players": {
				const [nickname, , uuid] = params as string[];
				const player = { nickname, uuid, created_at: new Date() };
				this.state.players.push(player);
				return [{ nickname: player.nickname, created_at: player.created_at }];
			}
			case "findout": {
				const [nickname, value] = params as string[];
				this.state.findout.push({ nickname, value });
				return [];
			}
			case "referrals": {
				const [referrer, referral] = params as string[];
				this.state.referrals.push({ referrer, referral });
				return [];
			}
			case "auth_login_events": {
				const columns = /^insert into "auth_login_events" \(([^)]+)\)/.exec(sql)?.[1]
					?.split(",")
					.map((column) => column.trim().replaceAll('"', "")) ?? [];
				const row: FakeLoginEvent = {
					id: this.state.loginEvents.length + 1,
					nickname: "",
					ip: "",
					browser: "",
					os: "",
					platform: "",
					client: "web",
					device_key: "",
					new_device: false,
					created_at: new Date(),
					read_at: null,
				};
				columns.forEach((column, index) => {
					(row as unknown as Record<string, unknown>)[column] = params[index];
				});
				this.state.loginEvents.push(row);
				return [];
			}
			case "auth_security_events": {
				const columns = /^insert into "auth_security_events" \(([^)]+)\)/.exec(sql)?.[1]
					?.split(",")
					.map((column) => column.trim().replaceAll('"', "")) ?? [];
				const row = {
					id: this.state.securityEvents.length + 1,
					account_id: null as number | null,
					nickname: "",
					event: "",
					result: "",
					ip: null as string | null,
					user_agent: null as string | null,
					metadata: {},
					created_at: new Date(),
					read_at: null as Date | null,
				} as FakeSecurityEvent;
				columns.forEach((column, index) => {
					(row as unknown as Record<string, unknown>)[column] = params[index];
				});
				this.state.securityEvents.push(row);
				return [];
			}
			case "auth_trusted_devices": {
				const columns = /^insert into "auth_trusted_devices" \(([^)]+)\)/.exec(sql)?.[1]
					?.split(",")
					.map((column) => column.trim().replaceAll('"', "")) ?? [];
				const row: FakeTrustedDevice = {
					id: String(this.state.trustedDevices.length + 1),
					account_id: 0,
					token_hash: "",
					client: "web",
					ip: null,
					user_agent: null,
					expires_at: new Date(),
					revoked_at: null,
					last_used_at: null,
				};
				columns.forEach((column, index) => {
					(row as Record<string, unknown>)[column] = params[index];
				});
				this.state.trustedDevices.push(row);
				return [];
			}
			default:
				return [];
		}
	}

	private select(sql: string, params: unknown[]): unknown[] {
		if (sql.includes('from "auth_security_events"')) {
			const nickname = typeof params[0] === "string" ? params[0] : "";
			const cutoff = params.find((value) => value instanceof Date) as Date | undefined;
			const events = sql.includes('"event" in')
				? params.filter((value): value is string => typeof value === "string" && value !== nickname)
				: null;
			return this.state.securityEvents
				.filter((row) => (
					row.nickname === nickname
					&& (!cutoff || row.created_at >= cutoff)
					&& (!events || events.includes(row.event))
				))
				.sort((left, right) => right.created_at.getTime() - left.created_at.getTime() || right.id - left.id)
				.map((row) => ({
					...row,
					created_at: row.created_at,
				}));
		}

		if (sql.includes('from "auth_login_events"')) {
			const nickname = typeof params[0] === "string" ? params[0] : "";
			const stringParams = params.filter((value): value is string => typeof value === "string");
			const deviceKey = sql.includes('"device_key" =')
				? stringParams.find((value) => value !== nickname)
				: undefined;
			const ip = sql.includes('"ip" =')
				? stringParams.find((value) => value !== nickname && value !== deviceKey)
				: undefined;
			const cutoff = params.find((value) => value instanceof Date) as Date | undefined;
			const newDevice = params.find((value) => typeof value === "boolean") as boolean | undefined;
			return this.state.loginEvents
				.filter((row) => (
					row.nickname === nickname
					&& (!deviceKey || row.device_key === deviceKey)
					&& (!ip || row.ip === ip)
					&& (!cutoff || row.created_at >= cutoff)
					&& (newDevice === undefined || row.new_device === newDevice)
				))
				.sort((left, right) => right.created_at.getTime() - left.created_at.getTime() || right.id - left.id)
				.map((row) => ({ ...row }));
		}

		if (sql.includes('from "options"')) {
			const value = this.state.options.get(String(params[0]));
			return value === undefined ? [] : [{ value }];
		}

		// Canonical account lookup joins credentials for the password hash.
		if (sql.includes('inner join "account_credentials"')) {
			const account = this.findByIdentifier(params[0]);
			if (!account?.password_hash) return [];

			return [{
				id: account.id,
				nickname: account.nickname,
				uuid: account.uuid,
				hash: account.password_hash,
			}];
		}

		if (sql.includes('from "accounts"')) {
			const account = this.findByIdentifier(params[0]);
			return account ? [{ id: account.id, nickname: account.nickname, uuid: account.uuid }] : [];
		}

		if (sql.includes('from "players"') && sql.includes('"nickname" =')) {
			return this.state.players.filter((row) => row.nickname === params[0]);
		}

		if (sql.includes('from "referrals"')) {
			return this.state.referrals.filter((row) => row.referrer === params[0]);
		}

		if (sql.includes('from "account_totp"')) {
			const accountId = Number(params[0]);
			return this.state.accountTotp
				.filter((row) => row.account_id === accountId)
				.map((row) => ({ ...row }));
		}

		if (sql.includes('from "account_backup_codes"')) {
			const accountId = Number(params[0]);
			if (sql.includes("count(*)")) {
				return [{ count: this.state.accountBackupCodes.filter((row) => row.account_id === accountId && row.used_at === null).length }];
			}
			const codeHash = typeof params[1] === "string" ? params[1] : "";
			return this.state.accountBackupCodes
				.filter((row) => row.account_id === accountId && row.code_hash === codeHash && row.used_at === null)
				.map((row) => ({ id: row.id }));
		}

		if (sql.includes('from "account_recovery"')) {
			const accountId = Number(params[0]);
			return this.state.accountRecovery
				.filter((row) => row.account_id === accountId)
				.map((row) => ({ ...row }));
		}

		if (sql.includes('from "auth_trusted_devices"')) {
			const [hash, accountId, client, now] = params as [string, number, string, Date];
			return this.state.trustedDevices
				.filter((row) =>
					row.token_hash === hash
					&& row.account_id === Number(accountId)
					&& row.client === client
					&& row.revoked_at === null
					&& row.expires_at > new Date(now)
				)
				.map((row) => ({ id: row.id }));
		}

		return [];
	}

	private update(sql: string, params: unknown[]): unknown[] | null {
		if (sql.startsWith('update "auth_security_events"') || sql.startsWith('update "auth_login_events"')) {
			const now = params[0] instanceof Date ? params[0] as Date : new Date();
			const nickname = typeof params[1] === "string" ? params[1] : "";
			const cutoff = params.slice(2).find((value) => value instanceof Date) as Date | undefined;
			const ids = sql.includes('"id" in')
				? params.slice(2).filter((value) => typeof value === "string" && /^\d+$/.test(value)).map(String)
				: null;
			const events = sql.includes('"event" in')
				? params.slice(2).filter((value): value is string => typeof value === "string" && !/^\d+$/.test(value))
				: null;
			const newDevice = params.slice(2).find((value) => typeof value === "boolean") as boolean | undefined;
			let updated = 0;

			if (sql.startsWith('update "auth_security_events"')) {
				for (const row of this.state.securityEvents) {
					if (
						row.nickname === nickname
						&& row.read_at === null
						&& (!cutoff || row.created_at >= cutoff)
						&& (!ids || ids.includes(String(row.id)))
						&& (!events || events.includes(row.event))
					) {
						row.read_at = now;
						updated += 1;
					}
				}
			} else {
				for (const row of this.state.loginEvents) {
					if (
						row.nickname === nickname
						&& row.read_at === null
						&& (!cutoff || row.created_at >= cutoff)
						&& (!ids || ids.includes(String(row.id)))
						&& (newDevice === undefined || row.new_device === newDevice)
					) {
						row.read_at = now;
						updated += 1;
					}
				}
			}

			return updated > 0 ? [{ read_at: now }] : [];
		}
		if (sql.startsWith('update "account_totp"')) {
			if (sql.includes('"confirmed_at" =')) {
				const accountId = Number(params[3]);
				const row = this.state.accountTotp.find((item) => item.account_id === accountId);
				if (!row) return [];
				row.confirmed_at = new Date(params[0] as Date);
				row.last_used_step = Number(params[1]);
				return [{ account_id: accountId }];
			}

			const step = Number(params[0]);
			const accountId = Number(params[2]);
			const row = this.state.accountTotp.find((item) => item.account_id === accountId);
			if (row && (row.last_used_step === null || row.last_used_step < step)) {
				row.last_used_step = step;
				return [{ account_id: accountId }];
			}
			return [];
		}

		if (sql.startsWith('update "account_backup_codes"')) {
			const [usedAt, id] = params as [Date, number];
			const row = this.state.accountBackupCodes.find((item) => item.id === Number(id));
			if (!row || row.used_at !== null) return [];
			row.used_at = new Date(usedAt);
			return [{ id: row.id }];
		}

		if (sql.startsWith('update "account_recovery"')) {
			const [usedAt, updatedAt, accountId] = params as [Date, Date, number];
			const row = this.state.accountRecovery.find((item) => item.account_id === Number(accountId));
			if (!row || row.used_at !== null) return [];
			row.used_at = new Date(usedAt);
			row.updated_at = new Date(updatedAt);
			return [{ account_id: row.account_id }];
		}

		if (sql.startsWith('update "account_credentials"')) {
			const [, , accountId] = params as [string, Date, number];
			const account = this.state.accounts.find((item) => item.id === Number(accountId));
			if (!account) return [];
			account.password_hash = String(params[0]);
			return [{ account_id: account.id }];
		}

		if (sql.startsWith('update "auth_trusted_devices"')) {
			if (sql.includes('"last_used_at"')) {
				const [lastUsedAt, id] = params as [Date, string];
				const row = this.state.trustedDevices.find((item) => item.id === String(id));
				if (row) row.last_used_at = lastUsedAt;
				return [{ id }];
			}

			const [revokedAt, accountId] = params as [Date, number];
			for (const row of this.state.trustedDevices) {
				if (row.account_id === Number(accountId) && row.revoked_at === null) row.revoked_at = revokedAt;
			}
			return [{ revoked_at: revokedAt }];
		}

		if (!sql.startsWith('update "options"')) return null;

		const [value, name] = params as [boolean, string];
		this.state.options.set(name, value);
		return [{ value }];
	}

	private delete(sql: string, params: unknown[]): unknown[] | null {
		if (sql.startsWith('delete from "account_totp"')) {
			const accountId = Number(params[0]);
			this.state.accountTotp = this.state.accountTotp.filter((row) => row.account_id !== accountId);
			return [{}];
		}

		if (sql.startsWith('delete from "account_backup_codes"')) {
			const accountId = Number(params[0]);
			this.state.accountBackupCodes = this.state.accountBackupCodes.filter((row) => row.account_id !== accountId);
			return [{}];
		}

		return null;
	}

	private findByIdentifier(value: unknown): FakeAccount | undefined {
		const nickname = String(value ?? "").toLowerCase();
		return this.state.accounts.find((row) => row.lower_nickname === nickname);
	}
}

class FakeDriver extends DummyDriver {
	constructor(private readonly state: FakeDatabaseState) {
		super();
	}

	async acquireConnection(): Promise<DatabaseConnection> {
		return new FakeConnection(this.state);
	}
}

export function createFakeGeneral() {
	const state: FakeDatabaseState = {
		accounts: [],
		securityEvents: [],
		loginEvents: [],
		players: [],
		findout: [],
		referrals: [],
		trustedDevices: [],
		accountTotp: [],
		accountBackupCodes: [],
		accountRecovery: [],
		options: new Map([
			["registrationEnabled", true],
			["botCheckEnabled", false],
			["eventsLogging", false],
		]),
	};

	const db = new Kysely<Record<string, never>>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new FakeDriver(state),
			createIntrospector: (instance) => new PostgresIntrospector(instance),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	});

	return { db, state };
}

type MultiResult = [Error | null, unknown];

/** The subset of ioredis the auth module uses. */
export class MemoryRedis {
	readonly strings = new Map<string, string>();
	readonly zsets = new Map<string, Map<string, number>>();
	readonly hashes = new Map<string, Map<string, string>>();

	async get(key: string): Promise<string | null> {
		return this.strings.get(key) ?? null;
	}

	async exists(key: string): Promise<number> {
		return this.strings.has(key) || this.zsets.has(key) || this.hashes.has(key) ? 1 : 0;
	}

	async hset(key: string, values: Record<string, string | undefined> | string, value?: string): Promise<number> {
		const map = this.hashes.get(key) ?? new Map<string, string>();

		if (typeof values === "string") {
			map.set(values, String(value));
		} else {
			for (const [field, fieldValue] of Object.entries(values)) {
				if (fieldValue !== undefined) map.set(field, String(fieldValue));
			}
		}

		this.hashes.set(key, map);
		return typeof values === "string" ? 1 : Object.keys(values).length;
	}

	async hget(key: string, field: string): Promise<string | null> {
		return this.hashes.get(key)?.get(field) ?? null;
	}

	async hgetall(key: string): Promise<Record<string, string>> {
		return Object.fromEntries(this.hashes.get(key) ?? []);
	}

	async set(key: string, value: string): Promise<"OK"> {
		this.strings.set(key, String(value));
		return "OK";
	}

	async del(...keys: string[]): Promise<number> {
		let removed = 0;
		for (const key of keys.flat()) {
			if (this.strings.delete(key)) removed += 1;
			if (this.zsets.delete(key)) removed += 1;
			if (this.hashes.delete(key)) removed += 1;
		}
		return removed;
	}

	async mget(keys: string[]): Promise<(string | null)[]> {
		return keys.map((key) => this.strings.get(key) ?? null);
	}

	async incr(key: string): Promise<number> {
		const next = Number(this.strings.get(key) ?? 0) + 1;
		this.strings.set(key, String(next));
		return next;
	}

	async expire(): Promise<number> {
		return 1;
	}

	async pexpireat(): Promise<number> {
		return 1;
	}

	async pttl(key: string): Promise<number> {
		// A negative value means "no session" for `updateSession`.
		const exists = this.strings.has(key) || this.zsets.has(key);
		return exists ? 30 * 24 * 60 * 60 * 1000 : -2;
	}

	async rpush(key: string, ...values: string[]): Promise<number> {
		this.strings.set(key, [...(this.strings.get(key) ?? ""), ...values].join(""));
		return values.length;
	}

	async zadd(key: string, score: number, member: string): Promise<number> {
		const set = this.zsets.get(key) ?? new Map<string, number>();
		const added = set.has(member) ? 0 : 1;
		set.set(member, Number(score));
		this.zsets.set(key, set);
		return added;
	}

	async zrem(key: string, ...members: string[]): Promise<number> {
		const set = this.zsets.get(key);
		if (!set) return 0;

		let removed = 0;
		for (const member of members.flat()) {
			if (set.delete(member)) removed += 1;
		}
		return removed;
	}

	async zcard(key: string): Promise<number> {
		return this.zsets.get(key)?.size ?? 0;
	}

	async zscore(key: string, member: string): Promise<string | null> {
		const score = this.zsets.get(key)?.get(member);
		return score === undefined ? null : String(score);
	}

	async zrange(key: string, start: number, stop: number): Promise<string[]> {
		const members = [...(this.zsets.get(key) ?? new Map<string, number>())]
			.sort(([, left], [, right]) => left - right)
			.map(([member]) => member);

		const end = stop < 0 ? members.length + stop + 1 : stop + 1;
		return members.slice(start, end);
	}

	multi(): MemoryMulti {
		return new MemoryMulti(this);
	}

	pipeline(): MemoryMulti {
		return new MemoryMulti(this);
	}
}

/** Chainable stand-in for `ioredis`'s pipeline: every command runs at `exec`. */
class MemoryMulti {
	private readonly results: MultiResult[] = [];

	constructor(private readonly redis: MemoryRedis) {}

	hset(key: string, values: Record<string, string | undefined> | string, value?: string): this {
		const map = this.redis.hashes.get(key) ?? new Map<string, string>();

		if (typeof values === "string") {
			map.set(values, String(value));
		} else {
			for (const [field, fieldValue] of Object.entries(values)) {
				if (fieldValue !== undefined) map.set(field, String(fieldValue));
			}
		}

		this.redis.hashes.set(key, map);
		this.results.push([null, typeof values === "string" ? 1 : Object.keys(values).length]);
		return this;
	}

	set(key: string, value: string): this {
		this.redis.strings.set(key, String(value));
		this.results.push([null, "OK"]);
		return this;
	}

	del(...keys: string[]): this {
		let removed = 0;
		for (const key of keys.flat()) {
			if (this.redis.strings.delete(key)) removed += 1;
			if (this.redis.zsets.delete(key)) removed += 1;
			if (this.redis.hashes.delete(key)) removed += 1;
		}
		this.results.push([null, removed]);
		return this;
	}

	pexpireat(): this {
		this.results.push([null, 1]);
		return this;
	}

	expire(): this {
		this.results.push([null, 1]);
		return this;
	}

	zadd(key: string, score: number, member: string): this {
		const set = this.redis.zsets.get(key) ?? new Map<string, number>();
		set.set(member, Number(score));
		this.redis.zsets.set(key, set);
		this.results.push([null, 1]);
		return this;
	}

	zrem(key: string, ...members: string[]): this {
		const set = this.redis.zsets.get(key);
		let removed = 0;
		for (const member of members.flat()) {
			if (set?.delete(member)) removed += 1;
		}
		this.results.push([null, removed]);
		return this;
	}

	get(key: string): this {
		this.results.push([null, this.redis.strings.get(key) ?? null]);
		return this;
	}

	pttl(): this {
		this.results.push([null, 1_000]);
		return this;
	}

	async exec(): Promise<MultiResult[]> {
		return this.results;
	}
}
