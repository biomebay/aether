import Elysia from "elysia";
import { options } from "./options";
import { permissions } from "./permissions";
import { storePrivate } from "./store";
import { users } from "./users";
import { roles } from "./roles";
import { news } from "./news";
import { banners } from "./banners";
import { events } from "./events";
import { history } from "./history";
import { dictionaries } from "./dictionaries";
import { socials } from "./socials";
import { volume } from "./volume";
import { lands } from "./lands";
import { api } from "./api";
import { releases } from "./releases";
import { economy } from "./economy";
import { legalPrivate } from "./legal";
import { servers } from "./servers";
import { metrics } from "./metrics";
import { skinsPrivate } from "./skins";
import { tasksPanel } from "./tasks";
import { content } from "./content";
import { resourcePack } from "./resourcepack";
import { rules } from "./rules";
import { faqPrivate } from "./faq";
import { anticheat } from "./anticheat";
import { panelManifestRoute } from "./panel-manifest.route";

const infra = new Elysia()
  .group("", app => app
    .use(api)
    .use(permissions)
    .use(options)
    .use(volume)
    .use(metrics)
    .use(panelManifestRoute)
  );

const entities = new Elysia()
  .group("", app => app
    .use(storePrivate)
    .use(users)
    .use(roles)
    .use(news)
    .use(banners)
    .use(events)
    .use(history)
    .use(dictionaries)
    .use(socials)
    .use(lands)
    .use(releases)
    .use(economy)
    .use(legalPrivate)
    .use(servers)
    .use(skinsPrivate)
    .use(content)
    .use(resourcePack)
    .use(rules)
    .use(faqPrivate)
    .use(anticheat)
    .use(tasksPanel)
  );

export const privated = new Elysia()
  .group("/privated", app => app
    .use(entities)
    .use(infra)
  );
