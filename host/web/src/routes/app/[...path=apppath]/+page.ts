import { APP_TABS } from "#web/app-tabs.ts";

export const ssr = false;
// /app and its tabs are prerendered; /app/mod/<id> is served by the fallback page (vite.config.ts)
export const entries = () => [{ path: "" }, ...APP_TABS.map((path) => ({ path }))];
