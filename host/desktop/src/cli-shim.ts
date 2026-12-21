// Generate cross-platform `tg` CLI shim scripts that run the bundled `dist/tg.js` inside
// the desktop app's Electron binary using ELECTRON_RUN_AS_NODE=1 (zero separate Node install).

export function posixTgShim(execRelPath: string, tgJsRelPath = "resources/app/dist/tg.js"): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `ELECTRON_RUN_AS_NODE=1 exec "$DIR/${execRelPath}" "$DIR/${tgJsRelPath}" "$@"`,
    "",
  ].join("\n");
}

export function windowsTgShim(execRelPath = "..\\tinkerglass.exe", tgJsRelPath = "..\\resources\\app\\dist\\tg.js"): string {
  return [
    "@echo off",
    "setlocal",
    "set ELECTRON_RUN_AS_NODE=1",
    `"%~dp0${execRelPath}" "%~dp0${tgJsRelPath}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

const CHROMIUM_FLAG = /^(?:--no-sandbox|--disable-.*|--enable-.*|--inspect(?:=|-.*)?|--remote-debugging-.*|--user-data-dir(?:=.*)?|--gpu-.*|--ozone-.*|--headless|--gui)$/;

/**
 * Extract CLI arguments when the Electron binary itself is invoked as a command-line tool.
 * Returns null when launched with no CLI args (or explicit `--gui`) so the GUI starts instead.
 */
export function extractCliArgs(argv: readonly string[], defaultApp: boolean): string[] | null {
  const userArgs = argv.slice(defaultApp ? 2 : 1);
  if (userArgs.includes("--gui")) return null;
  const filtered = userArgs.filter((arg) => !arg.startsWith("-psn_") && !arg.startsWith("--squirrel-") && !CHROMIUM_FLAG.test(arg));
  return filtered.length > 0 ? filtered : null;
}
