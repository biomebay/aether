import Elysia, { t } from "elysia"
import { validatePermission } from "#/lib/validators"
import { general } from "#/shared/database/general-db"
import { PERMISSION_META, type Permission } from "#/shared/constants/permission-catalog"
import { permissionNameSchema } from "#/shared/schemas/permissions"
import { withData, withError } from "#/shared/schemas"
import { buildRouteSummary } from "#/lib/routes"
import { clearPermissionCache } from "#/shared/services/permission-cache"
import { getPermissions } from "../../user/me.model"
import { createAdminActivityLog } from "../private.model"
import { splitRolePermissions, type PermissionRef } from "./roles-permissions.model"

const permissionRefSchema = t.Object({
	id: t.Number(),
	name: permissionNameSchema,
})

const rolePermissionsSchema = t.Object({
	role_id: t.Number(),
	all: t.Array(permissionRefSchema),
	accessed: t.Array(permissionRefSchema),
	restricted: t.Array(permissionRefSchema),
})

const updateRolePermissionsSchema = t.Object({
	add: t.Optional(t.Array(t.Number())),
	remove: t.Optional(t.Array(t.Number())),
})

const updateResultSchema = t.Object({
	added: t.Number(),
	removed: t.Number(),
})

export const rolePermissionsRoute = new Elysia()
	.use(validatePermission("roles.read"))
	.get("/:id/permissions", async ({ params: { id } }) => {
		const [allRows, roleRows] = await Promise.all([
			general.selectFrom("permissions").select(["id", "name"]).execute(),
			general
				.selectFrom("role_permissions")
				.select("permission_id")
				.where("role_id", "=", id)
				.execute(),
		])

		const roleIds = new Set(roleRows.map((row) => row.permission_id))
		const all = allRows
			.filter((row) => row.name in PERMISSION_META)
			.map((row) => ({ id: row.id, name: row.name as Permission })) as PermissionRef[]

		return { data: { role_id: id, ...splitRolePermissions(all, roleIds) } }
	}, {
		params: t.Object({ id: t.Number() }),
		response: {
			200: withData(rolePermissionsSchema),
		},
		detail: {
			summary: buildRouteSummary("Get role permissions"),
		},
	})
	.use(validatePermission("roles.update"))
	.put("/:id/permissions", async ({ params: { id }, body, nickname, role, status }) => {
		const add = [...new Set(body.add ?? [])]
		const remove = [...new Set(body.remove ?? [])]

		if (add.some((permissionId) => remove.includes(permissionId))) {
			throw status(400, "PERMISSION_CONFLICT")
		}

		if (role.id === id) {
			throw status(400, "CANNOT_EDIT_OWN_ROLE")
		}

		const target = await general
			.selectFrom("roles")
			.select("id")
			.where("id", "=", id)
			.executeTakeFirst()

		if (!target) throw status(404, "ROLE_NOT_FOUND")

		const ids = [...new Set([...add, ...remove])]
		const permissionRows = ids.length > 0
			? await general
				.selectFrom("permissions")
				.select(["id", "name"])
				.where("id", "in", ids)
				.execute()
			: []

		if (permissionRows.length !== ids.length) {
			throw status(400, "UNKNOWN_PERMISSION")
		}

		const actorPermissions = await getPermissions(nickname, role.id)
		const addedPermissions = permissionRows.filter((row) => add.includes(row.id))

		if (addedPermissions.some((row) => !actorPermissions.has(row.name))) {
			throw status(400, "PERMISSION_ESCALATION")
		}

		const removesRolesUpdate = permissionRows.some((row) => (
			row.name === "roles.update" && remove.includes(row.id)
		))

		if (removesRolesUpdate) {
			const otherRole = await general
				.selectFrom("role_permissions")
				.innerJoin("permissions", "permissions.id", "role_permissions.permission_id")
				.select("role_permissions.role_id")
				.where("permissions.name", "=", "roles.update")
				.where("role_permissions.role_id", "!=", id)
				.executeTakeFirst()

			if (!otherRole) throw status(400, "LAST_ROLES_UPDATE")
		}

		await general.transaction().execute(async (trx) => {
			if (remove.length > 0) {
				await trx
					.deleteFrom("role_permissions")
					.where("role_id", "=", id)
					.where("permission_id", "in", remove)
					.execute()
			}

			if (add.length > 0) {
				await trx
					.insertInto("role_permissions")
					.values(add.map((permission_id) => ({ role_id: id, permission_id })))
					.onConflict((oc) => oc.columns(["role_id", "permission_id"]).doNothing())
					.execute()
			}
		})

		clearPermissionCache()
		await createAdminActivityLog({
			initiator: nickname,
			event: "roles.permissions.update",
			metadata: { role_id: id, add, remove },
		})

		return { data: { added: add.length, removed: remove.length } }
	}, {
		params: t.Object({ id: t.Number() }),
		body: updateRolePermissionsSchema,
		response: {
			200: withData(updateResultSchema),
			400: withError(t.UnionEnum([
				"PERMISSION_CONFLICT",
				"CANNOT_EDIT_OWN_ROLE",
				"UNKNOWN_PERMISSION",
				"PERMISSION_ESCALATION",
				"LAST_ROLES_UPDATE",
			])),
			404: withError(t.UnionEnum(["ROLE_NOT_FOUND"])),
		},
		detail: {
			summary: buildRouteSummary("Update role permissions"),
		},
	})
