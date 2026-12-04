import { resolveDonateGroup } from "#/modules/user/player-donate"

export const SEARCH_SCAN_BATCH = 50
/** A rare group filter must not scan the whole table in one request. */
export const SEARCH_MAX_BATCHES = 10
export const SEARCH_DEFAULT_LIMIT = 20
export const SEARCH_MAX_LIMIT = 50

export type PlayerSearchCandidate = {
  nickname: string
  lower_case_nickname: string
  uuid: string
}

export type PlayerSearchMatch = PlayerSearchCandidate & { group: string }

export type PlayerSearchPage = {
  data: PlayerSearchMatch[]
  meta: {
    hasNextPage: boolean
    nextCursor: string | null
  }
}

export type PlayerSearchDeps = {
  /** Prefix match on the lowercase nickname, strictly after `cursor`. */
  findCandidates: (pattern: string, cursor: string, limit: number) => Promise<PlayerSearchCandidate[]>
  /** Donate group per nickname; the group filter runs on the resolved value. */
  resolveGroups: (nicknames: string[]) => Promise<Record<string, string>>
}

export type PlayerSearchParams = {
  term: string
  group?: string
  limit?: number
  cursor?: string
}

/** `%` and `_` are LIKE wildcards; a hand-crafted query must not turn into "match everything". */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`)

const emptyPage = (): PlayerSearchPage => ({
  data: [],
  meta: { hasNextPage: false, nextCursor: null },
})

/**
 * Prefix search over the player table with an optional donate-group filter.
 *
 * The group lives in another database, so the filter runs after each read
 * batch: the cursor is the last **scanned** nickname (not the last returned
 * one) and the scan continues until `limit` matches or the table ends.
 */
export async function searchPlayers(
  { findCandidates, resolveGroups }: PlayerSearchDeps,
  { term, group, limit: requestedLimit, cursor: requestedCursor }: PlayerSearchParams,
): Promise<PlayerSearchPage> {
  const needle = term.trim().toLowerCase()
  if (!needle) return emptyPage()

  const limit = Math.min(
    Math.max(Math.trunc(Number(requestedLimit) || SEARCH_DEFAULT_LIMIT), 1),
    SEARCH_MAX_LIMIT,
  )
  const pattern = `${escapeLike(needle)}%`

  const matches: PlayerSearchMatch[] = []
  let cursor = requestedCursor ?? ""
  let nextCursor: string | null = null
  let exhausted = false
  let batches = 0

  while (matches.length < limit && !exhausted && batches < SEARCH_MAX_BATCHES) {
    batches += 1

    const rows = await findCandidates(pattern, cursor, SEARCH_SCAN_BATCH)
    if (rows.length < SEARCH_SCAN_BATCH) exhausted = true
    if (rows.length === 0) break

    const groups = await resolveGroups(rows.map((row) => row.nickname))

    for (const [index, row] of rows.entries()) {
      cursor = row.lower_case_nickname

      if (group && groups[row.nickname] !== group) continue

      matches.push({
        ...row,
        group: groups[row.nickname] ?? resolveDonateGroup(null),
      })

      if (matches.length === limit) {
        const hasMore = !exhausted || index < rows.length - 1
        nextCursor = hasMore ? row.lower_case_nickname : null
        break
      }
    }
  }

  // Hit the batch cap while the table may still have matches: the next page
  // continues the scan from the last scanned nickname.
  if (!nextCursor && !exhausted && cursor) nextCursor = cursor

  return {
    data: matches,
    meta: {
      hasNextPage: Boolean(nextCursor),
      nextCursor,
    },
  }
}
