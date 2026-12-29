import type pg from "pg";
import type { DB, Generated, Json } from "@gen/db/general";
import { getEnv } from "../env";
import { createDatabase } from "@repo/core/utils/database";
import { DB_CONNECT_TIMEOUT_MS, DB_QUERY_TIMEOUT_MS } from "./timeouts";

// New auth tables are introduced by migrations before the generated DB types
// are refreshed. Keep the extra table typed here until the next codegen run.
declare module "@gen/db/general" {
 	interface AuthLoginEvents {
		read_at: Generated<Date | null>;
	}

	interface AuthTrustedDevices {
		account_id: number;
		client: Generated<string>;
		created_at: Generated<Date>;
		expires_at: Date;
		id: Generated<string>;
		ip: string | null;
		last_used_at: Date | null;
		revoked_at: Date | null;
		token_hash: string;
		user_agent: string | null;
	}

 	interface AuthSecurityEvents {
		account_id: number | null;
		created_at: Generated<Date>;
		event: string;
		id: Generated<string>;
		ip: string | null;
		metadata: Generated<Json>;
		nickname: string;
		read_at: Generated<Date | null>;
		result: string;
		user_agent: string | null;
	}

	interface DB {
		auth_security_events: AuthSecurityEvents;
		auth_trusted_devices: AuthTrustedDevices;
	}
}

const config: pg.PoolConfig = {
  connectionString: getEnv().GENERAL_POSTGRES_URI,
  max: 10,
  connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
  statement_timeout: DB_QUERY_TIMEOUT_MS,
  query_timeout: DB_QUERY_TIMEOUT_MS,
};
const database = createDatabase<DB>()({
  name: "General", dialect: "postgresql", config,
})
export const general = database.connection
export const generalPool = database.pool
