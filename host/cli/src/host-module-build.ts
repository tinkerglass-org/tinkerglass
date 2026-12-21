// `tg dev host-module --dir=<mod checkout>` — bundle a mod's `host/index.ts` into the single-file
// ESM asset declared in `mod.json` (`host.module.file`), resolving `#tg/core/*` and `#core/*`
// against this checkout's `host/core/src/*`.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateManifest } from "../../core/src/mod/manifest.ts";

export async function buildHostModule(root: string, dir: string): Promise<{ outFile: string; modId: string; file: string }> {
  const modDir = resolve(dir);
  const manifest = validateManifest(JSON.parse(readFileSync(join(modDir, "mod.json"), "utf8")), join(modDir, "mod.json"));
  const file = manifest.host?.module?.file;
  if (!file) throw new Error(`${manifest.id}: mod.json must declare host.module.file`);
  const entry = join(modDir, "host/index.ts");
  if (!existsSync(entry)) throw new Error(`${manifest.id}: missing ${entry}`);

  const outDir = join(root, "out/host", manifest.id);
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, file);
  const coreDir = join(root, "host/core/src");
  // Loaded dynamically so the published npm package needs no esbuild dependency at startup.
  const { build } = await import("esbuild");
  await build({
    entryPoints: [entry],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["usb", "koffi"],
    legalComments: "none",
    logLevel: "warning",
    plugins: [{
      name: "tg-alias",
      setup(b) {
        b.onResolve({ filter: /^#tg\/panel$/ }, () => ({ path: join(root, "device/sdk/panel.ts") }));
        b.onResolve({ filter: /^#(?:tg\/)?core\// }, (args) => {
          const rel = args.path.replace(/^#(?:tg\/)?core\//, "");
          return { path: join(coreDir, rel) };
        });
      },
    }],
  });

  return { outFile, modId: manifest.id, file };
}
