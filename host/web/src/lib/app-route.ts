import { resolve } from "$app/paths";
import type { AppTab } from "#web/app-tabs.ts";

export { APP_TABS, appView } from "#web/app-tabs.ts";

/** the route of /app and its tabs (routes/app/[...path=apppath]): one page, so moving between its tabs keeps what is unsaved */
export const APP_ROUTE = "/app/[...path=apppath]";

/** `/app`, a tab (`/app/info`) or a mod (`/app/mod/<id>`) */
export const appHref = (path: "" | AppTab | `mod/${string}` = "") => resolve(APP_ROUTE, { path });
