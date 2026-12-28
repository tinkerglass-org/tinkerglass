import assert from "node:assert/strict";
import { test } from "node:test";
import { LinkGoggles } from "../src/goggles.ts";
import type { ControlLink } from "../src/link.ts";

test("tail and log return no lines for nonpositive counts", async () => {
  const link = {
    readFile: async () => ({
      exists: true,
      offset: 0,
      data: new TextEncoder().encode("one\ntwo\n"),
    }),
  } as unknown as ControlLink;
  const goggles = new LinkGoggles(link, "adb");

  assert.equal(await goggles.tail("/file", 0), "");
  assert.equal(await goggles.tail("/file", -1), "");
  assert.equal(await goggles.log(0), "");
});
