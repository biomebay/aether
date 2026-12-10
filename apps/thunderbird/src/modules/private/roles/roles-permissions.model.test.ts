import { describe, expect, it } from "bun:test"
import { splitRolePermissions, type PermissionRef } from "./roles-permissions.model"

const permissions: PermissionRef[] = [
	{ id: 2, name: "economy.read" },
	{ id: 1, name: "anticheat.read" },
	{ id: 3, name: "players.read" },
]

describe("splitRolePermissions", () => {
	it("sorts by catalog order and splits accessed from restricted", () => {
		const result = splitRolePermissions(permissions, new Set([1, 3]))

		expect(result.all.map((permission) => permission.name)).toEqual([
			"anticheat.read",
			"economy.read",
			"players.read",
		])
		expect(result.accessed.map((permission) => permission.name)).toEqual([
			"anticheat.read",
			"players.read",
		])
		expect(result.restricted.map((permission) => permission.name)).toEqual([
			"economy.read",
		])
	})
})
