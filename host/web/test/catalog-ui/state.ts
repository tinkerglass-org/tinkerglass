// stands in for SvelteKit's $app/state in the catalog browser test: the page the installer is on
export const page = { url: new URL(location.href), route: { id: "/app/install" } };
