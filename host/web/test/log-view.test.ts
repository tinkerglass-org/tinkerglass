import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countLogLevels, createLogLoader, createScrollPinTracker, extractLogComponents, filterLogLines, isNearBottom, levelCode, parseLogLine, parseLogText,
} from "../src/lib/log-view.ts";

test("parseLogLine parses tgc structured lines and classifies unstructured lines", () => {
  const err = parseLogLine("2026-12-18T19:40:12.309Z E pcdisplay[200] encoder init failed");
  assert.deepEqual(err, {
    raw: "2026-12-18T19:40:12.309Z E pcdisplay[200] encoder init failed",
    level: "error",
    stamp: "2026-12-18T19:40:12.309Z",
    comp: "pcdisplay",
    pid: "200",
    message: "encoder init failed",
    structured: true,
  });

  const dbg = parseLogLine("2026-12-18T19:40:01.012Z D core.hub[184] subscribed client");
  assert.equal(dbg.level, "debug");
  assert.equal(levelCode(dbg.level), "D");

  const warn = parseLogLine("2026-12-18T19:40:04.885Z W core.hub[184] retrying sync");
  assert.equal(warn.level, "warn");
  assert.equal(levelCode(warn.level), "W");

  const info = parseLogLine("2026-12-18T19:40:01.148Z I tgd[100] ready");
  assert.equal(info.level, "info");
  assert.equal(levelCode(info.level), "I");
  assert.equal(levelCode(err.level), "E");

  const bridgeInfo = parseLogLine("1700000000 listening on 47800");
  assert.equal(bridgeInfo.structured, false);
  assert.equal(bridgeInfo.level, "info");
  assert.equal(bridgeInfo.comp, null);

  assert.equal(parseLogLine("control link: retrying after reset").level, "warn");
  assert.equal(parseLogLine("warning: clock drift detected").level, "warn");
  assert.equal(parseLogLine("handshake failed: timeout").level, "error");
  assert.equal(parseLogLine("cannot open usb interface").level, "error");
  // Unstructured classification stays case-sensitive to match settings.c:parse_line.
  assert.equal(parseLogLine("Error opening usb interface").level, "info");
  assert.equal(parseLogLine("WARNING: clock drift detected").level, "info");
});

test("parseLogText, extractLogComponents, filterLogLines, and countLogLevels work across combinations", () => {
  const lines = parseLogText([
    "2026-12-18T19:40:01.012Z D core.hub[184] subscribed client",
    "",
    "2026-12-18T19:40:01.148Z I tgd[100] start",
    "2026-12-18T19:40:04.885Z W core.hub[184] stale imu",
    "2026-12-18T19:40:12.309Z E pcdisplay[200] [regex.*] init failed",
    "2026-12-18T19:40:13.000Z W pcdisplay[200] dropped frame",
  ].join("\r\n"));

  assert.equal(lines.length, 5);
  assert.deepEqual(extractLogComponents(lines), ["core.hub", "tgd", "pcdisplay"]);
  assert.deepEqual(countLogLevels(lines), { warn: 2, error: 1 });

  assert.equal(
    filterLogLines(lines, { source: "tinkerglass", comp: "pcdisplay", level: "all", query: "" }).length,
    2,
  );
  assert.equal(
    filterLogLines(lines, { source: "tinkerglass", comp: "all", level: "warn", query: "" }).length,
    3,
  );
  assert.equal(
    filterLogLines(lines, { source: "tinkerglass", comp: "all", level: "error", query: "" }).length,
    1,
  );

  // Special regex characters in query are matched literally and case-insensitively.
  const queryMatches = filterLogLines(lines, { source: "tinkerglass", comp: "all", level: "all", query: "  [REGEX.*]  " });
  assert.equal(queryMatches.length, 1);
  assert.equal(queryMatches[0].comp, "pcdisplay");

  // Component filter only applies to tinkerglass log source.
  const pcLines = parseLogText("connected (USB)\ncontrol link: retry\nconnect failed");
  assert.deepEqual(
    filterLogLines(pcLines, { source: "pc", comp: "pcdisplay", level: "warn", query: "" }).map((l) => l.level),
    ["warn", "error"],
  );
  assert.deepEqual(
    filterLogLines(pcLines, { source: "bridge", comp: "pcdisplay", level: "error", query: "" }).map((l) => l.raw),
    ["connect failed"],
  );
});

test("isNearBottom detects when scrolled away from the bottom", () => {
  assert.equal(isNearBottom(0, 400, 400), true);
  assert.equal(isNearBottom(580, 400, 1000), true);
  assert.equal(isNearBottom(576, 400, 1000), true);
  assert.equal(isNearBottom(575, 400, 1000), false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("createLogLoader clears text on source switch and stays empty when the first read fails", async () => {
  let text = "initial";
  const loader = createLogLoader((next) => { text = next; });

  const tgGen = loader.syncSource("tinkerglass");
  assert.equal(text, "");
  assert.equal(await loader.run(() => Promise.resolve("tinkerglass log"), tgGen), true);
  assert.equal(text, "tinkerglass log");

  const bridgeGen = loader.syncSource("bridge");
  assert.equal(text, "");
  await assert.rejects(
    loader.run(() => Promise.reject(new Error("timeout")), bridgeGen),
    /timeout/,
  );
  assert.equal(text, "");
});

test("createLogLoader preserves last good text when a same-source refresh fails", async () => {
  let text = "";
  const loader = createLogLoader((next) => { text = next; });

  const gen1 = loader.syncSource("bridge");
  assert.equal(await loader.run(() => Promise.resolve("bridge v1"), gen1), true);
  assert.equal(text, "bridge v1");

  await assert.rejects(
    loader.run(() => Promise.reject(new Error("poll failed")), gen1),
    /poll failed/,
  );
  assert.equal(text, "bridge v1");

  // Re-syncing the same source (e.g. app.g reconnect/swap) keeps the last good text.
  const gen2 = loader.syncSource("bridge");
  assert.equal(text, "bridge v1");
  await assert.rejects(
    loader.run(() => Promise.reject(new Error("reconnect read failed")), gen2),
    /reconnect read failed/,
  );
  assert.equal(text, "bridge v1");

  assert.equal(await loader.run(() => Promise.resolve("bridge v2"), gen2), true);
  assert.equal(text, "bridge v2");
});

test("createLogLoader discards stale responses from earlier source or connection generations", async () => {
  let text = "";
  const loader = createLogLoader((next) => { text = next; });

  const oldGen = loader.syncSource("tinkerglass");
  const slowTg = deferred<string>();
  const oldRun = loader.run(() => slowTg.promise, oldGen);

  const bridgeGen = loader.syncSource("bridge");
  assert.equal(text, "");
  slowTg.resolve("stale tinkerglass line");
  assert.equal(await oldRun, false);
  assert.equal(text, "");

  assert.equal(await loader.run(() => Promise.resolve("bridge live"), bridgeGen), true);
  assert.equal(text, "bridge live");

  let readCalled = false;
  assert.equal(
    await loader.run(() => {
      readCalled = true;
      return "should not run";
    }, oldGen),
    false,
  );
  assert.equal(readCalled, false);
  assert.equal(text, "bridge live");
});

test("createLogLoader applies overlapping same-source loads monotonically", async () => {
  let text = "";
  const loader = createLogLoader((next) => { text = next; });
  const gen = loader.syncSource("tinkerglass");

  const first = deferred<string>();
  const second = deferred<string>();
  const run1 = loader.run(() => first.promise, gen);
  const run2 = loader.run(() => second.promise, gen);

  second.resolve("newer");
  assert.equal(await run2, true);
  assert.equal(text, "newer");

  first.resolve("older");
  assert.equal(await run1, false);
  assert.equal(text, "newer");

  const third = deferred<string>();
  const fourth = deferred<string>();
  const run3 = loader.run(() => third.promise, gen);
  const run4 = loader.run(() => fourth.promise, gen);

  third.resolve("step 3");
  assert.equal(await run3, true);
  assert.equal(text, "step 3");

  fourth.resolve("step 4");
  assert.equal(await run4, true);
  assert.equal(text, "step 4");
});

test("createLogLoader applies synchronous reads immediately and clears when leaving pc", async () => {
  let text = "stale";
  const loader = createLogLoader((next) => { text = next; });

  const pcGen = loader.syncSource("pc");
  assert.equal(text, "");
  const pcPromise = loader.run(() => "host line", pcGen);
  assert.equal(text, "host line");
  assert.equal(await pcPromise, true);

  const bridgeGen = loader.syncSource("bridge");
  assert.equal(text, "");
  await assert.rejects(
    loader.run(() => Promise.reject(new Error("timeout")), bridgeGen),
    /timeout/,
  );
  assert.equal(text, "");
});

test("createLogLoader keeps last good text on synchronous throw after disconnect", async () => {
  let text = "";
  const loader = createLogLoader((next) => { text = next; });

  const gen1 = loader.syncSource("tinkerglass");
  assert.equal(await loader.run(() => Promise.resolve("tinkerglass v1"), gen1), true);
  assert.equal(text, "tinkerglass v1");

  const gen2 = loader.syncSource("tinkerglass");
  assert.equal(text, "tinkerglass v1");
  await assert.rejects(
    loader.run(() => { throw new Error("not connected"); }, gen2),
    /not connected/,
  );
  assert.equal(text, "tinkerglass v1");

  const bridgeGen = loader.syncSource("bridge");
  assert.equal(text, "");
  await assert.rejects(
    loader.run(() => { throw new Error("not connected"); }, bridgeGen),
    /not connected/,
  );
  assert.equal(text, "");
});

test("createScrollPinTracker preserves paused state across content-driven scroll clamps", () => {
  const tracker = createScrollPinTracker();
  let pinned = false;

  // Narrowing a filter shrinks scrollHeight and clamps scrollTop to 0 (which is near bottom).
  tracker.beforeUpdate({ scrollTop: 300, clientHeight: 400, scrollHeight: 1000 });
  tracker.afterUpdate({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 });
  pinned = tracker.onScroll({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 }, pinned);
  assert.equal(pinned, false);

  // Clearing the filter restores scrollHeight without resuming auto-scroll.
  tracker.beforeUpdate({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 });
  tracker.afterUpdate({ scrollTop: 0, clientHeight: 400, scrollHeight: 1000 });
  assert.equal(pinned, false);

  // A synchronous scroll event fired between beforeUpdate and afterUpdate stays paused.
  tracker.beforeUpdate({ scrollTop: 250, clientHeight: 400, scrollHeight: 1000 });
  pinned = tracker.onScroll({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 }, pinned);
  assert.equal(pinned, false);
  tracker.afterUpdate({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 });
  pinned = tracker.onScroll({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 }, pinned);
  assert.equal(pinned, false);

  // A user scroll away and back to bottom resumes auto-scroll.
  pinned = tracker.onScroll({ scrollTop: 200, clientHeight: 400, scrollHeight: 1000 }, pinned);
  assert.equal(pinned, false);
  pinned = tracker.onScroll({ scrollTop: 590, clientHeight: 400, scrollHeight: 1000 }, pinned);
  assert.equal(pinned, true);

  // Non-clamped content shrink (scrollTop did not decrease) does not suppress a user scroll to bottom.
  pinned = false;
  tracker.beforeUpdate({ scrollTop: 100, clientHeight: 400, scrollHeight: 1000 });
  tracker.afterUpdate({ scrollTop: 100, clientHeight: 400, scrollHeight: 600 });
  pinned = tracker.onScroll({ scrollTop: 200, clientHeight: 400, scrollHeight: 600 }, pinned);
  assert.equal(pinned, true);

  // reset() clears pending clamp suppression so subsequent user scrolls apply immediately.
  pinned = false;
  tracker.beforeUpdate({ scrollTop: 300, clientHeight: 400, scrollHeight: 1000 });
  tracker.afterUpdate({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 });
  tracker.reset();
  pinned = tracker.onScroll({ scrollTop: 0, clientHeight: 400, scrollHeight: 200 }, pinned);
  assert.equal(pinned, true);
});
