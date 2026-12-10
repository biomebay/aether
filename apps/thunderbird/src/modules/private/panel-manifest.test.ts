import { describe, expect, it } from "bun:test"
import { PERMISSION_META } from "#/shared/constants/permission-catalog"
import { PANEL_MANIFEST } from "./panel-manifest"

const flattenPermissions = () => [
	...PANEL_MANIFEST.groups.flatMap((group) => group.links.flatMap((link) => link.permissions)),
	...Object.values(PANEL_MANIFEST.tabs).flatMap((tabs) => tabs.flatMap((tab) => tab.permissions)),
	...PANEL_MANIFEST.sections.flatMap((section) => section.permissions),
	...Object.values(PANEL_MANIFEST.guards).flat(),
]

describe("panel manifest", () => {
	it("uses only permissions from the server catalog", () => {
		for (const permission of flattenPermissions()) {
			expect(PERMISSION_META[permission]).toBeDefined()
		}
	})

	it("has unique group keys and paths", () => {
		const groupKeys = PANEL_MANIFEST.groups.map((group) => group.key)
		const paths = PANEL_MANIFEST.groups.flatMap((group) => group.links.map((link) => link.path))

		expect(new Set(groupKeys).size).toBe(groupKeys.length)
		expect(new Set(paths).size).toBe(paths.length)
	})

	it("has unique tab values per page", () => {
		for (const tabs of Object.values(PANEL_MANIFEST.tabs)) {
			const values = tabs.map((tab) => tab.value)

			expect(new Set(values).size).toBe(values.length)
		}
	})

	it("has unique section keys and parents", () => {
		const keys = PANEL_MANIFEST.sections.map((section) => section.key)
		const parents = PANEL_MANIFEST.sections.map((section) => section.parent)

		expect(new Set(keys).size).toBe(keys.length)
		expect(new Set(parents).size).toBe(parents.length)
	})

	it("gives every section an action key and a guarded path", () => {
		for (const section of PANEL_MANIFEST.sections) {
			expect(section.actionKey.length).toBeGreaterThan(0)
			expect(PANEL_MANIFEST.guards[section.path]).toBeDefined()
		}
	})

	it("guards every sidebar link with the same permissions", () => {
		const normalize = (path: string) => path.length > 1 ? path.replace(/\/$/, "") : path

		for (const link of PANEL_MANIFEST.groups.flatMap((group) => group.links)) {
			expect(PANEL_MANIFEST.guards[normalize(link.path)]).toEqual(link.permissions)
		}
	})
})
