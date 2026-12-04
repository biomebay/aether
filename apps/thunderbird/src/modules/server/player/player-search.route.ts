import Elysia, { t } from "elysia"
import { sql } from "kysely"
import { donateSchema } from "@repo/shared/types/entities/donate"
import { general } from "#/shared/database/general-db"
import { luckperms } from "#/shared/database/luckperms-db"
import { withData } from "#/shared/schemas"
import { buildRouteSummary } from "#/lib/routes"
import { resolveDonateGroup } from "#/modules/user/player-donate"
import { skinsService } from "#/shared/services/skins"
import { searchPlayers, SEARCH_DEFAULT_LIMIT, type PlayerSearchCandidate } from "./player-search.model"

const DONATE_GROUPS = donateSchema.options as [string, ...string[]]

const searchSchema = t.Object({
  q: t.String({ minLength: 1, maxLength: 32 }),
  // `UnionEnum` injects a default of its first value; an absent group must stay
  // absent instead of filtering by "arkhont".
  group: t.Optional(t.UnionEnum(DONATE_GROUPS, { default: undefined })),
  limit: t.Optional(t.String({ maxLength: 3 })),
  /** Lowercase nickname the previous page stopped at. */
  cursor: t.Optional(t.String({ maxLength: 32 })),
})

async function findCandidates(
  pattern: string,
  cursor: string,
  limit: number,
): Promise<PlayerSearchCandidate[]> {
  return await general
    .selectFrom("players")
    .select(["nickname", "lower_case_nickname", "uuid"])
    .where(sql<boolean>`lower_case_nickname like ${pattern}`)
    .where("lower_case_nickname", ">", cursor)
    .orderBy("lower_case_nickname", "asc")
    .limit(limit)
    .execute()
}

async function resolveGroups(nicknames: string[]): Promise<Record<string, string>> {
  if (nicknames.length === 0) return {}

  const rows = await luckperms
    .selectFrom("luckperms_players")
    .select(["username", "primary_group"])
    .where("username", "in", nicknames)
    .execute()

  const groups: Record<string, string> = {}

  for (const row of rows) {
    groups[row.username] = resolveDonateGroup(row.primary_group)
  }

  return groups
}

/** Player search: prefix on the nickname, optional donate group, cursor pages. */
export const playerSearch = new Elysia()
  .get("/players/search", async ({ query }) => {
    const page = await searchPlayers(
      { findCandidates, resolveGroups },
      {
        term: query.q,
        group: query.group,
        limit: Number(query.limit ?? SEARCH_DEFAULT_LIMIT),
        cursor: query.cursor,
      },
    )

    const avatars = await skinsService.players.getAvatar(page.data.map((row) => row.nickname))

    return {
      data: {
        data: page.data.map((row) => ({
          nickname: row.nickname,
          uuid: row.uuid,
          group: row.group,
          avatar: avatars[row.nickname] ?? null,
        })),
        meta: page.meta,
      },
    }
  }, {
    query: searchSchema,
    response: {
      200: withData(t.Object({
        data: t.Array(t.Object({
          nickname: t.String(),
          uuid: t.String(),
          group: t.String(),
          avatar: t.Nullable(t.String()),
        })),
        meta: t.Object({
          hasNextPage: t.Boolean(),
          nextCursor: t.Nullable(t.String()),
        }),
      })),
    },
    detail: {
      summary: buildRouteSummary("Search players by nickname"),
      description: "Prefix search with an optional donate group filter; paginated by nickname cursor.",
    },
  })
