import { createPublicKey } from "node:crypto"
import { general } from "#/shared/database/general-db"

export type DeviceStatus = "pending" | "active" | "revoked"

export type DeviceDto = {
  id: string
  deviceId: string
  name: string
  platform: string
  osVersion: string | null
  launcherVersion: string | null
  status: DeviceStatus
  createdAt: string
  lastSeenAt: string | null
  lastIp: string | null
  approvedAt: string | null
  revokedAt: string | null
}

export type DeviceResult =
  | { ok: true, device: DeviceDto }
  | { ok: false, error: string }

export type EnrollDeviceInput = {
  nickname: string
  ip: string
  deviceId: string
  publicKey: string
  name: string
  platform?: string
  osVersion?: string
  launcherVersion?: string
}

type DeviceRow = Awaited<ReturnType<typeof getDeviceRow>>

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null

  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function toDto(row: NonNullable<DeviceRow>): DeviceDto {
  return {
    id: String(row.id),
    deviceId: row.device_id,
    name: row.name,
    platform: row.platform,
    osVersion: row.os_version,
    launcherVersion: row.launcher_version,
    status: row.status as DeviceStatus,
    createdAt: iso(row.created_at)!,
    lastSeenAt: iso(row.last_seen_at),
    lastIp: row.last_ip,
    approvedAt: iso(row.approved_at),
    revokedAt: iso(row.revoked_at),
  }
}

async function getAccountId(nickname: string): Promise<number | null> {
  const row = await general
    .selectFrom("accounts")
    .select("id")
    .where("lower_nickname", "=", nickname.toLowerCase())
    .executeTakeFirst()

  return row?.id ?? null
}

async function getDeviceRow(accountId: number, id: string) {
  return await general
    .selectFrom("device_keys")
    .selectAll()
    .where("account_id", "=", accountId)
    .where("id", "=", id)
    .executeTakeFirst()
}

function validPublicKey(publicKey: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    })

    return key.asymmetricKeyType === "ed25519"
  } catch {
    return false
  }
}

export async function listDevices(nickname: string): Promise<DeviceDto[] | null> {
  const accountId = await getAccountId(nickname)
  if (!accountId) return null

  const rows = await general
    .selectFrom("device_keys")
    .selectAll()
    .where("account_id", "=", accountId)
    .orderBy("created_at", "desc")
    .execute()

  return rows.map(toDto)
}

export async function enrollDevice(input: EnrollDeviceInput): Promise<DeviceResult> {
  const accountId = await getAccountId(input.nickname)
  if (!accountId) return { ok: false, error: "ACCOUNT_NOT_FOUND" }

  if (!validPublicKey(input.publicKey)) {
    return { ok: false, error: "PUBLIC_KEY_INVALID" }
  }

  const now = new Date()

  // Everything happens under the account row lock: two enrollments of the same
  // device id cannot race into a unique violation, and two enrollments of a
  // fresh account cannot both become the automatically approved device.
  return general.transaction().execute(async (trx): Promise<DeviceResult> => {
    await trx
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .forUpdate()
      .executeTakeFirst()

    const existing = await trx
      .selectFrom("device_keys")
      .selectAll()
      .where("account_id", "=", accountId)
      .where("device_id", "=", input.deviceId)
      .executeTakeFirst()

    if (existing) {
      if (existing.status === "revoked") {
        return { ok: false, error: "DEVICE_REVOKED" }
      }

      // A new key means a reinstall: the launcher must use a new device id, so a
      // silent key swap through a stolen launcher session is not possible.
      if (existing.public_key !== input.publicKey) {
        return { ok: false, error: "DEVICE_KEY_MISMATCH" }
      }

      const updated = await trx
        .updateTable("device_keys")
        .set({
          name: input.name,
          platform: input.platform ?? "windows",
          os_version: input.osVersion ?? null,
          launcher_version: input.launcherVersion ?? null,
          last_seen_at: now,
          last_ip: input.ip,
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow()

      return { ok: true, device: toDto(updated) }
    }

    // Only the very first device of an account is approved automatically. A
    // revoked device must not re-open that door, so the check counts every row,
    // not just the active ones.
    const devices = await trx
      .selectFrom("device_keys")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("account_id", "=", accountId)
      .executeTakeFirst()

    const firstDevice = Number(devices?.count ?? 0) === 0

    const inserted = await trx
      .insertInto("device_keys")
      .values({
        account_id: accountId,
        device_id: input.deviceId,
        public_key: input.publicKey,
        algorithm: "ed25519",
        name: input.name,
        platform: input.platform ?? "windows",
        os_version: input.osVersion ?? null,
        launcher_version: input.launcherVersion ?? null,
        status: firstDevice ? "active" : "pending",
        last_seen_at: now,
        last_ip: input.ip,
        approved_at: firstDevice ? now : null,
        approved_by: firstDevice ? accountId : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return { ok: true, device: toDto(inserted) }
  })
}

export async function approveDevice(nickname: string, id: string): Promise<DeviceResult> {
  const accountId = await getAccountId(nickname)
  if (!accountId) return { ok: false, error: "ACCOUNT_NOT_FOUND" }

  const row = await getDeviceRow(accountId, id)
  if (!row) return { ok: false, error: "DEVICE_NOT_FOUND" }
  if (row.status === "revoked") return { ok: false, error: "DEVICE_REVOKED" }

  if (row.status === "pending") {
    await general
      .updateTable("device_keys")
      .set({
        status: "active",
        approved_at: new Date(),
        approved_by: accountId,
      })
      .where("id", "=", row.id)
      .execute()
  }

  const updated = await getDeviceRow(accountId, id)
  if (!updated) return { ok: false, error: "DEVICE_NOT_FOUND" }

  return { ok: true, device: toDto(updated) }
}

export async function revokeDevice(nickname: string, id: string): Promise<DeviceResult> {
  const accountId = await getAccountId(nickname)
  if (!accountId) return { ok: false, error: "ACCOUNT_NOT_FOUND" }

  const row = await getDeviceRow(accountId, id)
  if (!row) return { ok: false, error: "DEVICE_NOT_FOUND" }

  if (row.status !== "revoked") {
    await general
      .updateTable("device_keys")
      .set({ status: "revoked", revoked_at: new Date() })
      .where("id", "=", row.id)
      .execute()
  }

  const updated = await getDeviceRow(accountId, id)
  if (!updated) return { ok: false, error: "DEVICE_NOT_FOUND" }

  return { ok: true, device: toDto(updated) }
}
