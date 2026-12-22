// Stage the Electron desktop app by reusing the normal `tinkerglass` npm package (`out/npm`)
// verbatim — zero duplicated dependencies, plus `dist/desktop-main.js`, `dist/desktop-preload.cjs`,
// and cross-platform `bin/tg` shims that invoke Electron with ELECTRON_RUN_AS_NODE=1.
//
// Usage:
//   node host/desktop/build.mjs [--npm=out/npm] [--out=out/desktop] [--check-only]
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

const flag = (name, fallback) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const hasFlag = (name) => process.argv.includes(`--${name}`);

const desktopDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(desktopDir, "../..");
const checkOnly = hasFlag("check-only");
const npmDir = resolve(flag("npm", join(root, "out/npm")));
const outDir = checkOnly ? mkdtempSync(join(tmpdir(), "tg-desktop-check-")) : resolve(flag("out", join(root, "out/desktop")));

const external = ["electron", "electron-updater", "koffi", "usb"];

async function bundleElectron(destDist) {
  mkdirSync(destDist, { recursive: true });
  await build({
    entryPoints: [join(desktopDir, "electron/main.ts")],
    outfile: join(destDist, "desktop-main.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external,
    legalComments: "none",
    logLevel: "warning",
  });
  await build({
    entryPoints: [join(desktopDir, "electron/preload.ts")],
    outfile: join(destDist, "desktop-preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    legalComments: "none",
    logLevel: "warning",
  });
}

try {
  if (checkOnly) {
    await bundleElectron(join(outDir, "dist"));
    console.log("desktop bundle check ok");
    process.exit(0);
  }

  if (!existsSync(join(npmDir, "package.json")) || !existsSync(join(npmDir, "dist/tg.js"))) {
    execFileSync(process.execPath, [join(root, "host/release/pack-npm.mjs"), `--out=${npmDir}`], {
      cwd: root,
      stdio: "inherit",
    });
  }

  const appDir = join(outDir, "app");
  const binDir = join(outDir, "bin");
  rmSync(outDir, { recursive: true, force: true });
  cpSync(npmDir, appDir, { recursive: true });

  await bundleElectron(join(appDir, "dist"));

  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  const desktopPkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8"));
  pkg.main = "dist/desktop-main.cjs";
  if (desktopPkg.dependencies && Object.keys(desktopPkg.dependencies).length > 0) {
    pkg.dependencies = { ...pkg.dependencies, ...desktopPkg.dependencies };
  }
  writeFileSync(join(appDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  const { posixTgShim, windowsTgShim } = await import("./src/cli-shim.ts");
  mkdirSync(binDir, { recursive: true });
  const posixPath = join(binDir, "tg");
  // electron-builder puts bin/ into Contents/ on macOS, beside the executable elsewhere
  writeFileSync(posixPath, process.platform === "darwin"
    ? posixTgShim("../MacOS/tinkerglass", "../Resources/app/dist/tg.js")
    : posixTgShim("../tinkerglass", "../resources/app/dist/tg.js"));
  chmodSync(posixPath, 0o755);
  writeFileSync(join(binDir, "tg.cmd"), windowsTgShim("..\\tinkerglass.exe", "..\\resources\\app\\dist\\tg.js"));

  console.log(`${outDir}: staged tinkerglass desktop ${pkg.version} (reusing ${npmDir})`);
} finally {
  if (checkOnly) rmSync(outDir, { recursive: true, force: true });
}
