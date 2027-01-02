// stands in for SvelteKit's $app/navigation in the catalog browser test: a shallow goto with state adds or
// replaces a history entry with that address and leaves page.url, as SvelteKit's does
import { page, shallow } from "./state.svelte.ts";

export const goto = async (url?: string, options?: { shallow?: boolean; replace?: boolean; state?: { modDetails?: string } }) => {
  if (!options?.shallow || !options.state) return;
  if (options.replace) history.replaceState(options.state, "", url);
  else {
    history.pushState(options.state, "", url);
    shallow.entries++;
  }
  page.state = options.state;
};
