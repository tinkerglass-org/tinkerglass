// stands in for SvelteKit's $app/navigation in the catalog browser test; `snapshot` keeps what SvelteKit keeps for a
// history entry (a replaced entry drops it), and window.leaveAndComeBack captures it, unmounts the page and mounts
// it again (see main.ts)
import { onMount } from "svelte";

type Registration = { id: string; capture: () => unknown; restore: (value: never) => void };
const saved = new Map<string, string>();
const mounted = new Set<Registration>();

export const goto = async (_url: unknown, options?: { replace?: boolean }) => {
  if (options?.replace) saved.clear();
};
export function snapshot(options: Registration) {
  onMount(() => {
    if (saved.has(options.id)) options.restore(JSON.parse(saved.get(options.id)!) as never);
    mounted.add(options);
    return () => mounted.delete(options);
  });
}
export function captureSnapshots() {
  for (const { id, capture } of mounted) saved.set(id, JSON.stringify(capture()));
}
