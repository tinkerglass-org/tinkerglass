// Plain code, no SvelteKit imports: src/params.ts runs in Node during the build, outside Vite.

/** the tabs of My goggles next to the mods' own */
export const APP_TABS = ["info", "logs", "system", "network", "developer"] as const;
export type AppTab = (typeof APP_TABS)[number];

/** whether a path under /app names a page of the app route: `/app` itself, a tab or a mod (the rest parameter may end in a slash) */
export const isAppPath = (path: string): boolean => {
  const name = path.replace(/\/$/, "");
  return name === "" || (APP_TABS as readonly string[]).includes(name) || /^mod\/[^/]+$/.test(name);
};

/** what the path of the app route names: a tab, a mod or neither */
export function appView(path: string | undefined): { tab?: AppTab; mod?: string } {
  const name = (path ?? "").replace(/\/$/, "");
  if ((APP_TABS as readonly string[]).includes(name)) return { tab: name as AppTab };
  const mod = /^mod\/([^/]+)$/.exec(name)?.[1];
  return mod ? { mod: decodeURIComponent(mod) } : {};
}
