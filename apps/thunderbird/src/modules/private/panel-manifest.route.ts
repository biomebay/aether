import Elysia, { t } from "elysia"
import { validatePermission } from "#/lib/validators"
import { withData } from "#/shared/schemas"
import { permissionNameSchema } from "#/shared/schemas/permissions"
import { buildRouteSummary } from "#/lib/routes"
import { PANEL_MANIFEST } from "./panel-manifest"

const panelTabSchema = t.Object({
	value: t.String(),
	titleKey: t.String(),
	permissions: t.Array(permissionNameSchema),
})

const panelLinkSchema = t.Object({
	titleKey: t.String(),
	path: t.String(),
	iconKey: t.String(),
	permissions: t.Array(permissionNameSchema),
	hasTabs: t.Optional(t.Boolean()),
})

const panelGroupSchema = t.Object({
	key: t.String(),
	titleKey: t.String(),
	links: t.Array(panelLinkSchema),
})

const panelSectionSchema = t.Object({
	key: t.String(),
	parent: t.String(),
	path: t.String(),
	titleKey: t.String(),
	subtitleKey: t.Optional(t.String()),
	permissions: t.Array(permissionNameSchema),
	actionKey: t.String(),
})

const panelManifestSchema = t.Object({
	groups: t.Array(panelGroupSchema),
	tabs: t.Object({
		config: t.Array(panelTabSchema),
		analytics: t.Array(panelTabSchema),
		content: t.Array(panelTabSchema),
		economy: t.Array(panelTabSchema),
		legal: t.Array(panelTabSchema),
	}),
	sections: t.Array(panelSectionSchema),
	guards: t.Record(t.String(), t.Array(permissionNameSchema)),
})

export const panelManifestRoute = new Elysia()
	.use(validatePermission("config.panel.read"))
	.get("/panel/manifest", async () => ({ data: PANEL_MANIFEST }), {
		response: {
			200: withData(panelManifestSchema),
		},
		detail: {
			summary: buildRouteSummary("Get panel manifest"),
		},
	})
