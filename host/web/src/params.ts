import { defineParams } from "@sveltejs/kit/params";
import { isAppPath } from "#web/app-tabs.ts";

export const params = defineParams({
  apppath: (path) => isAppPath(path) ? path : undefined,
});
