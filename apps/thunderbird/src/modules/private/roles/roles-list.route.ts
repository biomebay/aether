import { validatePermission } from "#/lib/validators";
import { general } from "#/shared/database/general-db";
import { withData } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import Elysia, { type Static, t } from "elysia";
import { permissionNameSchema } from "#/shared/schemas/permissions";

const rolePermissionSchema = t.Object({
	id: t.Number(),
	name: permissionNameSchema,
});

export const rolesRolePermissionListSchema = t.Object({
	role_id: t.Number(),
	permissions: t.Array(rolePermissionSchema),
});

export type RolePermission = Static<typeof rolePermissionSchema>;
export type RolesRolePermissionListPayload = Static<typeof rolesRolePermissionListSchema>;

const rolesListPayloadSchema = t.Array(
	t.Object({
		id: t.Number(),
		name: t.String(),
	}),
);

async function getRolesList(): Promise<Static<typeof rolesListPayloadSchema>> {
  const query = await general
    .selectFrom("roles")
    .select(["id", "name"])
    .orderBy("id", "asc")
    .execute();

	return query;
}

export const rolesList = new Elysia()
  .use(validatePermission("roles.read"))
  .get("/list", async () => {
    const data = await getRolesList();
    return { data };
  }, {
    response: {
      200: withData(rolesListPayloadSchema),
    },
    detail: {
      summary: buildRouteSummary("List roles"),
    },
  });
