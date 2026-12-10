import { t } from "elysia"
import { PERMISSION_NAMES, type Permission } from "../constants/permissions"

export const permissionNameSchema = t.Union(
  PERMISSION_NAMES.map((name) => t.Literal(name)) as [
    ReturnType<typeof t.Literal<Permission>>,
    ...ReturnType<typeof t.Literal<Permission>>[],
  ],
)
