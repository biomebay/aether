import type { Permission } from "#/shared/constants/permission-catalog"

export type PanelLink = {
	titleKey: string
	path: string
	iconKey: string
	permissions: Permission[]
	hasTabs?: boolean
}

export type PanelGroup = {
	key: string
	titleKey: string
	links: PanelLink[]
}

export type PanelTab = {
	value: string
	titleKey: string
	permissions: Permission[]
}

/** A form section inside a page tab; `parent` is the URL action key. */
export type PanelSection = {
	key: string
	parent: string
	path: string
	titleKey: string
	subtitleKey?: string
	permissions: Permission[]
	actionKey: string
}

export type PanelManifest = {
	groups: PanelGroup[]
	tabs: {
		config: PanelTab[]
		analytics: PanelTab[]
		content: PanelTab[]
		economy: PanelTab[]
		legal: PanelTab[]
	}
	sections: PanelSection[]
	/** Any-of permissions per guarded page path. */
	guards: Record<string, Permission[]>
}

const groups: PanelGroup[] = [
	{
		key: "system",
		titleKey: "panel.groups.system",
		links: [
			{
				titleKey: "panel.configuration",
				path: "/private/",
				iconKey: "settings",
				permissions: ["config.panel.read"],
				hasTabs: true,
			},
			{
				titleKey: "panel.analytics",
				path: "/private/analytics",
				iconKey: "aspect-ratio",
				permissions: ["metrics.read"],
				hasTabs: true,
			},
			{
				titleKey: "panel.api-keys",
				path: "/private/api-keys",
				iconKey: "lock",
				permissions: ["api.keys.list"],
			},
		],
	},
	{
		key: "players",
		titleKey: "panel.groups.players",
		links: [
			{
				titleKey: "panel.player",
				path: "/private/users",
				iconKey: "user-circle",
				permissions: ["players.read"],
			},
			{
				titleKey: "panel.moderation",
				path: "/private/moderation",
				iconKey: "shield-half",
				permissions: ["history.read"],
			},
			{
				titleKey: "panel.anticheat",
				path: "/private/anticheat",
				iconKey: "shield-half",
				permissions: ["anticheat.read"],
			},
		],
	},
	{
		key: "content",
		titleKey: "panel.groups.content",
		links: [
			{
				titleKey: "panel.content",
				path: "/private/content",
				iconKey: "category",
				permissions: [
					"news.create", "news.update", "news.delete",
					"banners.create", "banners.delete",
					"events.create", "events.delete",
					"tasks.create", "tasks.update", "tasks.delete",
					"lands.read", "rules.read", "content.read",
				],
				hasTabs: true,
			},
			{
				titleKey: "panel.releases",
				path: "/private/releases",
				iconKey: "download",
				permissions: ["releases.read"],
			},
			{
				titleKey: "panel.resourcepacks",
				path: "/private/resourcepack",
				iconKey: "category",
				permissions: ["resourcepack.read"],
			},
		],
	},
	{
		key: "economy",
		titleKey: "panel.groups.economy",
		links: [
			{
				titleKey: "panel.store",
				path: "/private/store",
				iconKey: "building-store",
				permissions: ["store.item.read"],
			},
			{
				titleKey: "panel.economy",
				path: "/private/economy",
				iconKey: "credit-card-pay",
				permissions: ["economy.read"],
				hasTabs: true,
			},
			{
				titleKey: "payments.admin.nav",
				path: "/private/legal",
				iconKey: "shield-half",
				permissions: ["economy.write"],
				hasTabs: true,
			},
		],
	},
]

const tabs: PanelManifest["tabs"] = {
	config: [
		{ value: "general", titleKey: "panel.main", permissions: [] },
		{ value: "socials", titleKey: "panel.socials", permissions: ["options.read"] },
		{ value: "roles", titleKey: "panel.roles", permissions: ["roles.read"] },
		{ value: "dictionaries", titleKey: "panel.dictionary", permissions: ["dictionaries.read"] },
		{ value: "servers", titleKey: "panel.servers", permissions: ["servers.read"] },
	],
	analytics: [
		{ value: "players", titleKey: "panel.players", permissions: [] },
		{ value: "builds", titleKey: "panel.infrastructure", permissions: [] },
	],
	content: [
		{ value: "news", titleKey: "panel.news", permissions: ["news.create", "news.update", "news.delete"] },
		{ value: "banner", titleKey: "panel.banners", permissions: ["banners.create", "banners.delete"] },
		{ value: "event", titleKey: "panel.events", permissions: ["events.create", "events.delete"] },
		{ value: "lands", titleKey: "panel.lands", permissions: ["lands.read"] },
		{ value: "task", titleKey: "panel.tasks", permissions: ["tasks.create", "tasks.update", "tasks.delete"] },
		{ value: "rules", titleKey: "panel.rules", permissions: ["rules.read"] },
		{ value: "faq", titleKey: "panel.faq", permissions: ["content.read"] },
	],
	economy: [
		{ value: "player", titleKey: "panel.player", permissions: [] },
		{ value: "rates", titleKey: "panel.rates", permissions: [] },
		{ value: "reconciliation", titleKey: "panel.reconciliation", permissions: [] },
	],
	legal: [
		{ value: "orders", titleKey: "payments.admin.tabs.orders", permissions: [] },
		{ value: "player", titleKey: "payments.admin.tabs.player", permissions: [] },
		{ value: "offers", titleKey: "payments.admin.tabs.offers", permissions: [] },
		{ value: "providers", titleKey: "payments.admin.tabs.providers", permissions: [] },
	],
}

const sections: PanelSection[] = [
	{
		key: "news",
		parent: "news",
		path: "/private/content",
		titleKey: "panel.news",
		subtitleKey: "panel.subtitles.news",
		permissions: ["news.create", "news.update", "news.delete"],
		actionKey: "news",
	},
	{
		key: "banner",
		parent: "banner",
		path: "/private/content",
		titleKey: "panel.banners",
		subtitleKey: "panel.subtitles.banners",
		permissions: ["banners.create", "banners.delete"],
		actionKey: "banner",
	},
	{
		key: "event",
		parent: "event",
		path: "/private/content",
		titleKey: "panel.events",
		subtitleKey: "panel.subtitles.events",
		permissions: ["events.create", "events.delete"],
		actionKey: "event",
	},
	{
		key: "lands",
		parent: "lands",
		path: "/private/content",
		titleKey: "panel.lands",
		subtitleKey: "panel.subtitles.lands",
		permissions: ["lands.read"],
		actionKey: "lands",
	},
	{
		key: "task",
		parent: "task",
		path: "/private/content",
		titleKey: "panel.tasks",
		subtitleKey: "panel.subtitles.tasks",
		permissions: ["tasks.create", "tasks.update", "tasks.delete"],
		actionKey: "task",
	},
	{
		key: "dictionaries",
		parent: "dictionaries",
		path: "/private",
		titleKey: "panel.dictionary",
		subtitleKey: "panel.subtitles.dictionaries",
		permissions: ["dictionaries.read"],
		actionKey: "dictionaries",
	},
	{
		key: "api",
		parent: "api",
		path: "/private/api-keys",
		titleKey: "panel.api-keys",
		permissions: ["api.keys.list"],
		actionKey: "api",
	},
]

const normalizePath = (path: string) => path.length > 1 ? path.replace(/\/$/, "") : path

const guards: Record<string, Permission[]> = Object.fromEntries(
	groups
		.flatMap((group) => group.links)
		.map((link) => [normalizePath(link.path), link.permissions]),
)

export const PANEL_MANIFEST: PanelManifest = {
	groups,
	tabs,
	sections,
	guards,
}
