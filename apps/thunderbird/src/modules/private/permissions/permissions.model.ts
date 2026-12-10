import { general } from "#/shared/database/general-db";
import { type Static, t } from "elysia";
import * as z from "zod";
import { PERMISSION_META, type Permission } from "#/shared/constants/permissions";
import { permissionNameSchema } from "#/shared/schemas/permissions";

export const permissionsPayloadSchema = t.Array(
	t.Object({
		id: t.Number(),
		name: permissionNameSchema,
		namespace: t.String(),
		titleKey: t.String(),
		dangerous: t.Boolean(),
		order: t.Number(),
	}),
);

export async function getPermissions(): Promise<Static<typeof permissionsPayloadSchema>> {
	const query = await general.selectFrom("permissions").selectAll().execute();

	return query
		.filter((row) => row.name in PERMISSION_META)
		.map((row) => {
			const name = row.name as Permission;

			return { id: row.id, name, ...PERMISSION_META[name] };
		});
}

export const permissionsSchema = z.object({
	type: z.enum(["accessed", "restricted", "all"]).optional().default("all"),
});

export const permissionsByRolePayloadSchema = t.Array(
	t.Object({
		permission_id: t.Number(),
		id: t.Number(),
		name: permissionNameSchema,
		role_id: t.Number(),
	}),
);

export async function getPermissionsByRole(
	roleId: number,
	{ type }: z.infer<typeof permissionsSchema>,
): Promise<Static<typeof permissionsByRolePayloadSchema>> {
	let base = general
		.selectFrom("permissions")
		.innerJoin("role_permissions", "role_permissions.permission_id", "permissions.id")
		.select(["permissions.id", "permissions.name", "role_permissions.permission_id", "role_permissions.role_id"])
		.orderBy("permissions.id", "asc");

	switch (type) {
		case "accessed":
			base = base.where("role_permissions.role_id", "=", roleId);
			break;
		case "restricted":
			base = base.where("role_permissions.role_id", "!=", roleId);
			break;
		case "all":
		default:
			break;
	}

	const rows = await base.execute();

	return rows
		.filter((row) => row.name in PERMISSION_META)
		.map((row) => ({ ...row, name: row.name as Permission }));
}
