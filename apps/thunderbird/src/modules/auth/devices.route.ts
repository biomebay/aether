import Elysia, { t } from "elysia"
import { wrapError } from "@repo/shared/lib/helpers"
import { auth } from "./auth.model"
import { defineRequiredClientUser } from "#/lib/define"
import { ipPlugin } from "#/lib/plugins"
import { buildRouteSummary } from "#/lib/routes"
import { withData, withError } from "#/shared/schemas"
import {
  approveDevice,
  enrollDevice,
  listDevices,
  revokeDevice,
  type DeviceDto,
  type DeviceResult,
} from "./devices.model"
import { isReauthValid, REAUTH_HEADER } from "./reauth.model"

const deviceSchema = t.Object({
  id: t.String(),
  deviceId: t.String(),
  name: t.String(),
  platform: t.String(),
  osVersion: t.Nullable(t.String()),
  launcherVersion: t.Nullable(t.String()),
  status: t.UnionEnum(["pending", "active", "revoked"]),
  createdAt: t.String(),
  lastSeenAt: t.Nullable(t.String()),
  lastIp: t.Nullable(t.String()),
  approvedAt: t.Nullable(t.String()),
  revokedAt: t.Nullable(t.String()),
})

const deviceEnrollSchema = t.Object({
  deviceId: t.String({ format: "uuid" }),
  publicKey: t.String({ minLength: 1, maxLength: 1024 }),
  name: t.String({ minLength: 1, maxLength: 64 }),
  platform: t.Optional(t.String({ maxLength: 32 })),
  osVersion: t.Optional(t.String({ maxLength: 128 })),
  launcherVersion: t.Optional(t.String({ maxLength: 64 })),
})

const deviceParams = t.Object({ id: t.String({ maxLength: 32 }) })

function failure(status: any, result: Extract<DeviceResult, { ok: false }>) {
  const code = result.error === "PUBLIC_KEY_INVALID" ? 400
    : result.error === "DEVICE_KEY_MISMATCH" || result.error === "DEVICE_REVOKED" ? 409
    : 404

  return status(code, wrapError(result.error))
}

function ok(device: DeviceDto) {
  return { data: device }
}

const listRoute = new Elysia()
  .use(defineRequiredClientUser())
  .get("/", async ({ nickname, status }) => {
    const devices = await listDevices(nickname)
    if (!devices) return status(404, wrapError("ACCOUNT_NOT_FOUND"))

    return { data: devices }
  }, {
    response: {
      200: withData(t.Array(deviceSchema)),
      404: withError(t.String()),
    },
    detail: { summary: buildRouteSummary("List launcher devices") },
  })

const enrollRoute = new Elysia()
  .use(ipPlugin())
  .use(defineRequiredClientUser())
  .post("/enroll", async ({ session, nickname, ip, body, status }) => {
    const payload = await auth.getSessionPayload(session)
    if (!payload || payload.client !== "launcher") {
      return status(401, wrapError("LAUNCHER_SESSION_REQUIRED"))
    }

    const result = await enrollDevice({ nickname, ip, ...body })
    if (!result.ok) return failure(status, result)

    return ok(result.device)
  }, {
    body: deviceEnrollSchema,
    response: {
      200: withData(deviceSchema),
      400: withError(t.String()),
      401: withError(t.String()),
      404: withError(t.String()),
      409: withError(t.String()),
    },
    detail: { summary: buildRouteSummary("Enroll a launcher device") },
  })

const approveRoute = new Elysia()
  .use(defineRequiredClientUser())
  .post("/:id/approve", async ({ session, nickname, params: { id }, headers, status }) => {
    const payload = await auth.getSessionPayload(session)
    if (!payload) return status(403, wrapError("WEB_SESSION_REQUIRED"))

    if (payload.client === "launcher") {
      const valid = await isReauthValid({
        token: headers[REAUTH_HEADER],
        nickname,
        sessionToken: session,
      })

      if (!valid) return status(403, wrapError("REAUTH_REQUIRED"))
    }

    const result = await approveDevice(nickname, id)
    if (!result.ok) return failure(status, result)

    return ok(result.device)
  }, {
    params: deviceParams,
    response: {
      200: withData(deviceSchema),
      403: withError(t.String()),
      404: withError(t.String()),
      409: withError(t.String()),
    },
    detail: { summary: buildRouteSummary("Approve a pending launcher device") },
  })

const revokeRoute = new Elysia()
  .use(defineRequiredClientUser())
  .delete("/:id", async ({ session, nickname, params: { id }, headers, status }) => {
    const payload = await auth.getSessionPayload(session)
    if (!payload) return status(403, wrapError("WEB_SESSION_REQUIRED"))

    if (payload.client === "launcher") {
      const valid = await isReauthValid({
        token: headers[REAUTH_HEADER],
        nickname,
        sessionToken: session,
      })

      if (!valid) return status(403, wrapError("REAUTH_REQUIRED"))
    }

    const result = await revokeDevice(nickname, id)
    if (!result.ok) return failure(status, result)

    return ok(result.device)
  }, {
    params: deviceParams,
    response: {
      200: withData(deviceSchema),
      403: withError(t.String()),
      404: withError(t.String()),
      409: withError(t.String()),
    },
    detail: { summary: buildRouteSummary("Revoke a launcher device") },
  })

export const devices = new Elysia()
  .group("/devices", (app) => app
    .use(listRoute)
    .use(enrollRoute)
    .use(approveRoute)
    .use(revokeRoute),
  )
