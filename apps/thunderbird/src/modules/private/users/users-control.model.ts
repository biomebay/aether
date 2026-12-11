import { randomUUID } from "node:crypto"
import { general } from "#/shared/database/general-db"
import { revokeGameSession } from "#/shared/services/game-session"
import { createError, withShared } from "#/helpers/error"
import { callServerCommand, PROXY_COMMAND_SERVER } from "#/shared/nats/command"
import { clearPermissionCache } from "#/shared/services/permission-cache";
import { invariant } from "#/utils";
import { type Static, t } from "elysia";

const USER_CONTROL_ERRORS = {
  ROLE_NOT_FOUND: { msg: "Role not found", code: 400 },
} as const

/** Shared registry for user-control failures; routes read it with `reader`. */
export const userControlError = createError(withShared(USER_CONTROL_ERRORS), "INTERNAL_UNKNOWN")

const userControlTypeSchemaT = t.UnionEnum(["unlogin"])
const userRestrictTypeSchemaT = t.UnionEnum(["ban", "unban", "unmute", "mute", "kick"])
const userPermissionTypeSchema = t.UnionEnum(["change_role", "reset"]);

const nicknamesSchema = t.Array(t.String())
/** One request is capped; the panel splits a large selection into these batches. */
const restrictNicknamesSchema = t.Array(t.String(), { maxItems: 16 })

export const controlPayloadSchema = t.Object({
  ok: t.Boolean(),
  type: t.Union([
    userControlTypeSchemaT,
    userRestrictTypeSchemaT,
    userPermissionTypeSchema,
  ]),
  /** Nicknames the proxy accepted. */
  payload: nicknamesSchema,
  /** Nicknames the proxy rejected; absent when the whole batch succeeded. */
  failed: t.Optional(nicknamesSchema),
})

export const userRestrictSchema = t.Object({
  type: userRestrictTypeSchemaT,
  nicknames: restrictNicknamesSchema
})
export const userControlSchemaT = t.Object({
  type: userControlTypeSchemaT,
  nicknames: nicknamesSchema
})
export const userRolesSchema = t.Object({
  type: userPermissionTypeSchema,
  nicknames: nicknamesSchema,
  targetRoleId: t.Number()
})

type Payload = Static<typeof controlPayloadSchema>

type UserControlSchema = Static<typeof userControlSchemaT>
type UserRolesSchema = Static<typeof userRolesSchema>
type UserRestrictSchema = Static<typeof userRestrictSchema>

type BanCmdArgs =
  | { type: "ban", time?: string, reason?: string }
  | { type: "unban", time: never, reason: never }

type MuteCmdArgs =
  | { type: "mute", time: string, reason?: string }
  | { type: "unmute", time: never, reason: never }

type KickCmdArgs = { reason?: string }

type ExecCmdArgs =
  | { type: "ban", args: BanCmdArgs }
  | { type: "mute", args: MuteCmdArgs }
  | { type: "kick", args: KickCmdArgs }
  | { type: "unban", args?: never }
  | { type: "unmute", args?: never }

type RestrictPayload = {
  type: string;
  nickname: string;
  time?: string | number;
  reason?: string;
};

/** LibertyBans arguments; `execCmd` passes the action as the command parent. */
const RESTRICT_COMMANDS: Record<UserRestrictSchema["type"], (payload: RestrictPayload) => string> = {
  ban: ({ nickname, time, reason }) => [nickname, time, reason].filter(Boolean).join(" "),
  unban: ({ nickname }) => nickname,
  mute: ({ nickname, time, reason }) => [nickname, time, reason].filter(Boolean).join(" "),
  unmute: ({ nickname }) => nickname,
  kick: ({ nickname, reason }) => [nickname, reason].filter(Boolean).join(" "),
}

type ExecResult = {
  applied: string[]
  failed: string[]
}

function buildPayload(type: UserRestrictSchema["type"], result: ExecResult): Payload {
  return {
    ok: result.failed.length === 0,
    type,
    payload: result.applied,
    ...(result.failed.length > 0 ? { failed: result.failed } : {}),
  }
}

const RESTRICT_EVENTS: Record<UserRestrictSchema["type"], (t: Nicknames, a: unknown) => Promise<Payload>> = {
  ban: async (nicknames, args) => {
    const type = "ban"
    const result = await execCmd({ type, nicknames, args: { ...args as Omit<BanCmdArgs, "type">, type } })
    // The 24h game session must not outlive the ban.
    await Promise.all(result.applied.map((nickname) => revokeGameSession(nickname).catch(() => undefined)))
    return buildPayload(type, result)
  },
  unban: async (nicknames) => {
    const type = "unban"
    return buildPayload(type, await execCmd({ type, nicknames }))
  },
  mute: async (nicknames, args) => {
    const type = "mute"
    const result = await execCmd({ type, nicknames, args: { ...args as Omit<MuteCmdArgs, "type">, type } })
    return buildPayload(type, result)
  },
  unmute: async (nicknames) => {
    const type = "unmute"
    return buildPayload(type, await execCmd({ type, nicknames }))
  },
  kick: async (nicknames, args) => {
    const type = "kick"
    return buildPayload(type, await execCmd({ type, nicknames, args: args as KickCmdArgs }))
  },
}

const CONTROL_EVENTS: Record<UserControlSchema["type"], (t: Nicknames) => Promise<Payload>> = {
  unlogin: (t) => unloginUsers(t),
}

/**
 * Runs the LibertyBans command on the proxy through the NATS order stream.
 * Backend CMI commands cannot kick globally (Velocity reconnects the player)
 * and do not write the punishment tables the site reads.
 */
async function execCmd({
  type, nicknames, args: rawArgs
}: ExecCmdArgs & { nicknames: UserControlSchema["nicknames"] }): Promise<ExecResult> {
  const build = RESTRICT_COMMANDS[type]
  invariant(build, "Restrict command is not defined")

  const args = Object.fromEntries(
    Object.entries((rawArgs ?? {}) as Record<string, unknown>)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
  )

  const settled = await Promise.allSettled(
    nicknames.map(async (nickname) => {
      await callServerCommand({
        parent: type,
        value: build({ ...args, nickname } as RestrictPayload),
        meta: {
          server: PROXY_COMMAND_SERVER,
          commandId: randomUUID(),
        },
      })
      return nickname
    })
  )

  const applied: string[] = []
  const failed: string[] = []

  settled.forEach((item, index) => {
    if (item.status === "fulfilled") applied.push(item.value)
    else failed.push(nicknames[index])
  })

  return { applied, failed }
}

type Nicknames = Static<typeof nicknamesSchema>

export async function changeRoleUsers(
  nicknames: UserControlSchema["nicknames"],
  { type, targetRoleId }: Omit<UserRolesSchema, "nicknames">
) {
  if (type === 'change_role') {
    // `luckperms_group` comes from migration `0034`.
    const role = await general
      .selectFrom("roles")
      .select(["id", "luckperms_group"])
      .where("id", "=", targetRoleId)
      .executeTakeFirst();

    if (!role) throw userControlError.raise("ROLE_NOT_FOUND");

    await general
      .updateTable("players")
      .set({ role_id: targetRoleId })
      .where("nickname", "in", nicknames)
      .execute()

    clearPermissionCache();

    // The panel role and the LuckPerms group are two sources of truth; keep the
    // game side in sync through the same command bus the store uses.
    if (role.luckperms_group) {
      await Promise.all(
        nicknames.map((nickname) =>
          callServerCommand({
            parent: "lp",
            value: `user ${nickname} parent set ${role.luckperms_group}`,
            meta: { recipient: nickname, fallbackServer: "bisquite" },
          })
        )
      )
    }

    return { ok: true, type, payload: nicknames }
  }

  if (type === 'reset') {
    return { ok: true, type, payload: nicknames }
  }

  throw new Error(`Change role type is not defined "${type}"`)
}

async function unloginUsers(nicknames: Nicknames): Promise<Payload> {
  return { ok: true, type: "unlogin", payload: nicknames }
}

export async function restrictUser({ nicknames, args, type }: UserRestrictSchema & { args: unknown }) {
  const event = RESTRICT_EVENTS[type];
  invariant(event, "Event is not defined");

  return await event(nicknames, args)
}

export async function controlUser({ nicknames, type }: UserControlSchema) {
  const event = CONTROL_EVENTS[type];
  invariant(event, "Event is not defined");

  return await event(nicknames);
}
