// SvelteKit's app-wide types (https://svelte.dev/docs/kit/types#app.d.ts)
declare global {
  namespace App {
    interface PageState {
      /** the ID of the mod whose details show in a dialog over the page: Back closes it (ModDetailDialog) */
      modDetails?: string;
    }
  }
}

export {};
