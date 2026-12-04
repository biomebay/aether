import { describe, expect, it } from "bun:test"
import {
  escapeLike,
  searchPlayers,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_BATCHES,
  SEARCH_SCAN_BATCH,
  type PlayerSearchCandidate,
} from "./player-search.model"

const candidate = (nickname: string): PlayerSearchCandidate => ({
  nickname,
  lower_case_nickname: nickname.toLowerCase(),
  uuid: `uuid-${nickname.toLowerCase()}`,
})

type FindCall = { pattern: string, cursor: string, limit: number }

function fixture(names: string[], groups: Record<string, string> = {}) {
  const rows = names
    .map(candidate)
    .sort((left, right) => left.lower_case_nickname.localeCompare(right.lower_case_nickname))

  const calls: FindCall[] = []

  const deps = {
    findCandidates: async (pattern: string, cursor: string, limit: number) => {
      calls.push({ pattern, cursor, limit })

      const prefix = pattern.replace(/\\(.)/g, "$1").replace(/%$/, "")

      return rows
        .filter((row) => row.lower_case_nickname.startsWith(prefix) && row.lower_case_nickname > cursor)
        .slice(0, limit)
    },
    resolveGroups: async (nicknames: string[]) =>
      Object.fromEntries(nicknames.map((nickname) => [nickname, groups[nickname] ?? "default"])),
  }

  return { deps, calls }
}

describe("escapeLike", () => {
  it("escapes every LIKE wildcard and the escape character", () => {
    expect(escapeLike("a%b_c\\d")).toBe("a\\%b\\_c\\\\d")
    expect(escapeLike("steve")).toBe("steve")
  })
})

describe("searchPlayers", () => {
  it("returns an empty page without querying for a blank term", async () => {
    const { deps, calls } = fixture(["Steve"])

    await expect(searchPlayers(deps, { term: "   " })).resolves.toEqual({
      data: [],
      meta: { hasNextPage: false, nextCursor: null },
    })
    expect(calls).toHaveLength(0)
  })

  it("matches by prefix, keeps the canonical nickname and defaults the group", async () => {
    const { deps, calls } = fixture(["Steve", "Stefan", "Alex"], { Steve: "arkhont" })

    const page = await searchPlayers(deps, { term: " STE " })

    expect(page.data).toEqual([
      { ...candidate("Stefan"), group: "default" },
      { ...candidate("Steve"), group: "arkhont" },
    ])
    expect(page.meta).toEqual({ hasNextPage: false, nextCursor: null })
    expect(calls[0]).toEqual({ pattern: "ste%", cursor: "", limit: SEARCH_SCAN_BATCH })
  })

  it("filters by the resolved group", async () => {
    const { deps } = fixture(["Steve", "Stefan", "Stella"], { Stefan: "loyal" })

    const page = await searchPlayers(deps, { term: "st", group: "loyal" })

    expect(page.data.map((row) => row.nickname)).toEqual(["Stefan"])
  })

  it("continues the scan until the group filter finds enough rows", async () => {
    const names = Array.from({ length: SEARCH_SCAN_BATCH + 5 }, (_, index) => `Player${index}`)
    const { deps, calls } = fixture(names, { [`Player${SEARCH_SCAN_BATCH + 2}`]: "moder" })

    const page = await searchPlayers(deps, {
      term: "player",
      group: "moder",
      cursor: "",
      limit: 5,
    })

    expect(page.data.map((row) => row.nickname)).toEqual([`Player${SEARCH_SCAN_BATCH + 2}`])
    expect(calls.length).toBeGreaterThan(1)
  })

  it("paginates by the last returned nickname", async () => {
    const { deps } = fixture(["Steve", "Stefan", "Stella", "Stone"])

    const first = await searchPlayers(deps, { term: "st", limit: 2 })
    expect(first.data.map((row) => row.nickname)).toEqual(["Stefan", "Stella"])
    expect(first.meta).toEqual({ hasNextPage: true, nextCursor: "stella" })

    const second = await searchPlayers(deps, { term: "st", limit: 2, cursor: first.meta.nextCursor ?? undefined })
    expect(second.data.map((row) => row.nickname)).toEqual(["Steve", "Stone"].sort())
    expect(second.meta).toEqual({ hasNextPage: false, nextCursor: null })
  })

  it("stops after the batch cap and gives a cursor for the rest of the scan", async () => {
    const names = Array.from({ length: SEARCH_SCAN_BATCH * SEARCH_MAX_BATCHES + 10 }, (_, index) => `User${index}`)
    const { deps, calls } = fixture(names)

    const page = await searchPlayers(deps, { term: "user", group: "arkhont" })

    const scanned = [...names]
      .map((name) => name.toLowerCase())
      .sort()
      .slice(0, SEARCH_SCAN_BATCH * SEARCH_MAX_BATCHES)

    expect(calls).toHaveLength(SEARCH_MAX_BATCHES)
    expect(page.meta.hasNextPage).toBe(true)
    expect(page.meta.nextCursor).toBe(scanned[scanned.length - 1])
    expect(page.data).toEqual([])
  })

  it("clamps the limit", async () => {
    const names = Array.from({ length: 60 }, (_, index) => `User${index}`)
    const { deps } = fixture(names)

    const clamped = await searchPlayers(deps, { term: "user", limit: 1000 })
    expect(clamped.data).toHaveLength(50)

    const single = await searchPlayers(deps, { term: "user", limit: -5 })
    expect(single.data).toHaveLength(1)
  })
})
