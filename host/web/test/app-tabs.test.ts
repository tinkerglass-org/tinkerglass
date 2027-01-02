import assert from "node:assert/strict";
import { test } from "node:test";
import { appView, isAppPath } from "../src/lib/app-tabs.ts";

test("/app names its tabs and one mod each, with or without the trailing slash", () => {
  for (const path of ["", "info", "logs/", "system", "network", "developer/", "mod/pcdisplay", "mod/pcdisplay/"])
    assert.ok(isAppPath(path), path);
  for (const path of ["bogus", "info/x", "mod", "mod/", "mod/a/b", "install"]) assert.ok(!isAppPath(path), path);
});

test("the path of /app says which tab or mod is open", () => {
  assert.deepEqual(appView(undefined), {});
  assert.deepEqual(appView("logs/"), { tab: "logs" });
  assert.deepEqual(appView("mod/pcdisplay/"), { mod: "pcdisplay" });
  assert.deepEqual(appView("mod/a%20b"), { mod: "a b" });
});
