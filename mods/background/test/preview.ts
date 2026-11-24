// Write every generated background as the JPEG the goggles would draw (same bytes), to look at
// on the PC:  pnpm exec tsx mods/background/test/preview.ts [dir]   (default: a new temp dir)
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildDriver } from "./driver.ts";

const dir = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "tinkerglass-backgrounds-"));
mkdirSync(dir, { recursive: true });
const run = buildDriver(mkdtempSync(join(tmpdir(), "tinkerglass-bg-build-")));
for (const line of run(["presets"])[0]) {
  const [name, slug] = line.split("\t");
  const file = join(dir, `${slug}.jpg`);
  const [answer] = run(["write", name, file])[0];
  const [, bytes, ms] = answer.split(" ");
  console.log(`${file}  ${name}, ${Math.round(Number(bytes) / 1024)} KB, drawn in ${ms} ms`);
}
