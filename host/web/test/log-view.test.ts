import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countLogLevels, extractLogComponents, filterLogLines, isNearBottom, levelCode, parseLogLine, parseLogText,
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
