// stands in for SvelteKit's $app/state in the catalog browser test: a shallow entry's state (goto in
// navigation.ts) until history Back leaves it, and again after Forward
export const page = $state({ url: new URL(location.href), state: {} as { modDetails?: string } });
/** shallow entries above the page's own, for the test to check none is left behind */
export const shallow = { entries: 0 };
(globalThis as unknown as { shallow: typeof shallow }).shallow = shallow;
addEventListener("popstate", ({ state }) => { page.state = state ?? {}; shallow.entries += state ? 1 : -1; });
