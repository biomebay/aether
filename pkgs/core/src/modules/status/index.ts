import type { DB } from "@gen/db/general";
import { t } from "elysia";
import type Redis from "ioredis";
import type { Selectable } from "kysely";
import { safeJsonParse } from "@repo/shared/utils";
import { getStaticUrl } from "../../utils/url";
import { buildRedisKey } from "../../utils/redis";
import { getAuthHeaderWithBtoa } from "../../utils";
import type { Kysely } from "kysely";
import { getPanelClient } from "../../lib/api/panel";

export const serverRuntimeSchema = t.Object({
  minecraft: t.String(),
  loader: t.String(),
  loaderVersion: t.Nullable(t.String()),
  javaMajor: t.Number(),
});

export const serverContentSchema = t.Object({
  pack: t.Nullable(t.String()),
});

export const serverSchema = t.Object({
  online: t.Number(),
  fullname: t.String(),
  /** English display name; absent in snapshots written before localization. */
  fullname_en: t.Optional(t.Nullable(t.String())),
  thumbnail: t.String(),
  max: t.Number(),
  players: t.Array(t.String()),
  status: t.String(),
  available: t.Boolean(),
  description: t.Optional(t.Nullable(t.String())),
  runtime: serverRuntimeSchema,
  content: serverContentSchema,
  default: t.Boolean(),
  clientMod: t.Union([t.Literal("required"), t.Literal("optional")]),
});

export const statusSchema = t.Object({
  /** When the snapshot was collected; absent in snapshots written before it was added. */
  updatedAt: t.Optional(t.String()),
  proxy: t.Object({
    status: t.String(),
    online: t.Number(),
    max: t.Number(),
    players: t.Array(t.String()),
  }),
  servers: t.Record(t.String(), serverSchema),
});

export const statusQuerySchema = t.Object({
  q: t.Optional(
    t.Union([t.Literal("excluded"), t.Literal("all")], { default: "all" })
  ),
});

export type StatusPayload = (typeof statusSchema)["static"];
export type StatusQuery = (typeof statusQuerySchema)["static"];

/** Keep the launcher contract stable even if the column holds an unknown value. */
export function normalizeClientMod(value: string | null | undefined): "required" | "optional" {
  return value === "optional" ? "optional" : "required";
}

type Player = {
  username: string;
  uuid: string;
  currentServer: string;
};

export type PlayerStatus = Player & {
  ping: number;
  sessionDurationSeconds: number;
};

const SERVER_STATUS_KEY = buildRedisKey({
  name: "server-status:data",
  target: "internal",
});

type WithPanelCredentials = { panelUser: string; panelPassword: string };

type CreateServerStatus = {
  config: {
    VOLUME_URL: string;
    /**
     * Real backend liveness, e.g. a NATS ping. The proxy reports every
     * registered server, so a stopped backend must not look online. `null`
     * means liveness cannot be checked (NATS down) and the proxy view wins.
     */
    isServerAlive?: (origin: string) => Promise<boolean | null>;
  },
  generalDb: Kysely<DB>
}

type SharedParams = {
  redis: () => Redis
}

export const createServerStatusService = ({
  config, generalDb
}: CreateServerStatus) => {
  return {
    async getPlayerStatusGlobal({
      nickname, panelUser, panelPassword
    }: { nickname: string } & WithPanelCredentials) {
      const result = await getPanelClient({ generalDb })
        .get(`player/${nickname}`, {
          headers: getAuthHeaderWithBtoa(panelUser, panelPassword),
          timeout: 1000,
          retry: 1
        })
        .json<PlayerStatus>()
        .catch(() => null);

      return result;
    },
    async _getProxyStats({
      panelUser, panelPassword
    }: WithPanelCredentials) {
      async function getTarget<T>(path: string, fallback: T): Promise<T> {
        return getPanelClient({ generalDb })
          .get(path, {
            headers: getAuthHeaderWithBtoa(panelUser, panelPassword)
          })
          .then((res) => res.json() as Promise<T>)
          .then((data) => data ?? fallback)
          .catch(() => fallback);
      }

      const [online, servers, status, playersList] = await Promise.all([
        getTarget<{ count: number }>("count", { count: 0 }),
        getTarget<{ [key: string]: number }>("servers", {}),
        getTarget<{ status: string }>("health", { status: "offline" }),
        getTarget<{ count: number; players: Player[] }>("playerlist", { count: 0, players: [] }),
      ]);

      const result = {
        servers,
        playersList,
        online: online.count,
        status: status.status,
      };

      return result;
    },
    async _getRawData({
      panelUser, panelPassword
    }: WithPanelCredentials) {
      try {
        const [proxyStats, serversStats] = await Promise.all([
          this._getProxyStats({ panelUser, panelPassword }),
          generalDb.selectFrom("servers").selectAll().execute(),
        ]);

        // A failed health check must not wipe the snapshot: an empty list makes
        // every launcher think there are no servers at all.
        if (proxyStats.status !== "ok") {
          return null;
        }

        function mapServerData(
          server: string, online: number, allPlayers: Player[], servers: Selectable<DB["servers"]>[],
          running: boolean,
        ) {
          const rawData = servers.find((d) => d.origin === server.toLowerCase());

          const result = [
            server.toLowerCase(),
            {
              online,
              players: allPlayers.filter((p) => p.currentServer === server).map((p) => p.username),
              fullname: rawData?.fullname ?? "unknown",
              fullname_en: rawData?.fullname_en ?? null,
              thumbnail: getStaticUrl(rawData?.thumbnail ?? "", config.VOLUME_URL),
              status: running ? "online" : "offline",
              max: 200,
              description: rawData?.description,
              available: running && (rawData?.available ?? true),
              excluded: rawData?.excluded ?? false,
              runtime: {
                minecraft: rawData?.client_version ?? "1.20.4",
                loader: rawData?.loader ?? "fabric",
                loaderVersion: rawData?.loader_version ?? null,
                javaMajor: rawData?.java_major ?? 21,
              },
              content: { pack: rawData?.resource_pack ?? null },
              default: rawData?.is_default ?? false,
              clientMod: normalizeClientMod(rawData?.client_mod),
            },
          ] as const;

          return result
        }

        // Only catalog servers are user-facing. The proxy also reports internal
        // backends (limbo) and those must not surface as "unknown" entries.
        const liveServers = new Map(
          Object.entries(proxyStats.servers).map(([server, online]) => [server.toLowerCase(), { server, online }]),
        );
        const serverKeys = new Set(serversStats.map((server) => server.origin.toLowerCase()));

        const serverEntries = await Promise.all([...serverKeys].map(async (key) => {
          const live = liveServers.get(key);

          // Registered in the proxy is not the same as running: Velocity keeps
          // Lobby/Bisquite/Limbo listed after the backend stops. Ping the
          // backend, and treat players still connected as a fallback.
          const alive = live && config.isServerAlive
            ? await config.isServerAlive(live.server).catch(() => null)
            : null;
          const running = Boolean(live) && (alive === null ? true : alive || (live?.online ?? 0) > 0);

          return mapServerData(
            live?.server ?? key,
            live?.online ?? 0,
            proxyStats.playersList.players,
            serversStats,
            running,
          );
        }));

        return {
          updatedAt: new Date().toISOString(),
          proxy: {
            status: "online",
            online: proxyStats.playersList.count,
            max: 200,
            players: proxyStats.playersList.players.map((d) => d.username),
          },
          servers: Object.fromEntries(serverEntries),
        };
      } catch (e) {
        console.error("Failed to update server status", e);
        return null;
      }
    },
    async updateServerStatus({
      redis, panelUser, panelPassword
    }: WithPanelCredentials & Pick<SharedParams, "redis">) {
      const data = await this._getRawData({
        panelUser, panelPassword
      });

      // Keep the last good snapshot while the panel is unreachable.
      if (!data) return;

      await redis().set(SERVER_STATUS_KEY, JSON.stringify(data));
    },
    async getData({
      query, redis
    }: {
      query?: StatusQuery,
      redis: SharedParams["redis"]
    }) {
      const dataStr = await redis().get(SERVER_STATUS_KEY);
      if (!dataStr) return null;

      const result = safeJsonParse<StatusPayload>(dataStr);
      if (!result.ok) return null;

      const data = result.value;

      if (query?.q === "excluded") {
        return {
          ...data,
          servers: Object.fromEntries(
            // @ts-expect-error
            Object.entries(data.servers).filter(([_, s]) => !s.excluded),
          ),
        };
      }

      return data;
    }
  }
}
