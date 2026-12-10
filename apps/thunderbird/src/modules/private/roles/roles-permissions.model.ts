import { PERMISSION_META, type Permission } from "#/shared/constants/permission-catalog"

export type PermissionRef = {
	id: number
	name: Permission
}

const byOrder = (a: PermissionRef, b: PermissionRef) =>
	PERMISSION_META[a.name].order - PERMISSION_META[b.name].order

export function splitRolePermissions(all: PermissionRef[], roleIds: Set<number>) {
	const sorted = [...all].sort(byOrder)

	return {
		all: sorted,
		accessed: sorted.filter((permission) => roleIds.has(permission.id)),
		restricted: sorted.filter((permission) => !roleIds.has(permission.id)),
	}
}
