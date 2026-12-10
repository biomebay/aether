import { validatePermission } from "#/lib/validators";
import { general } from "#/shared/database/general-db";
import Elysia, { t } from "elysia";
import { rolesRolePermissionListSchema, type RolesRolePermissionListPayload } from "./roles-list.route";
import { withData } from "#/shared/schemas";
import { buildRouteSummary } from "#/lib/routes";
import { PERMISSION_META, type Permission } from "#/shared/constants/permissions";

export const rolesRolePermissionList = new Elysia()
  .use(validatePermission("roles.read"))
  .get("/:id/permission/list", async ({ params: { id } }) => {
    const query = await general
      .selectFrom("role_permissions")
      .innerJoin("permissions", "permissions.id", "role_permissions.permission_id")
      .select(["role_permissions.permission_id as permission_id", "permissions.name as permission_name"])
      .where("role_permissions.role_id", "=", id)
      .execute();

    const data: RolesRolePermissionListPayload = {
      role_id: id,
      permissions: query
        .filter((row) => row.permission_name in PERMISSION_META)
        .map((row) => ({
          id: row.permission_id,
          name: row.permission_name as Permission,
        })),
    };

    return { data };
  }, {
    params: t.Object({
      id: t.Number(),
    }),
    response: {
      200: withData(rolesRolePermissionListSchema),
    },
    detail: {
      summary: buildRouteSummary("List role permissions"),
    },
  });
