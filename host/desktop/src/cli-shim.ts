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
