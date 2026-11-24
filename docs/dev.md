# Development

## Setup

| Tool | Why |
|---|---|
| Node ≥ 24 and pnpm | host code, web app, `./tg` (`pnpm install` once) |
| Android NDK r25+ | device code (`ANDROID_NDK_HOME`, or the newest `~/Android/Sdk/ndk/*`) |
| adb (platform-tools) | talking to the goggles from the CLI |
| gh | `./tg push --pr=<n>`, `./tg web` without an NDK |
| a C compiler | host tests of `tgd` (Linux or macOS) |

`./tg doctor` says what is missing (and checks the goggles when connected). Without the NDK you can still work on the web app: `./tg web`
downloads the bundle CI built for the current commit.

Linux, USB access for the browser and adb (`/etc/udev/rules.d/51-dji-goggles.rules`, then
`sudo udevadm control --reload` and replug):

```
SUBSYSTEM=="usb", ATTR{idVendor}=="2ca3", MODE="0660", TAG+="uaccess"
```

Windows: the browser needs the WinUSB driver for the goggles (Zadig, see the app's help). `tg`
runs as `tg.cmd` (`.\tg build`, …) or `pnpm tg …` anywhere; build, the device commands and
`tg web` work, `tg connect` needs the same WinUSB driver (through the `usb` package). `pnpm test`
compiles `tgd` for the host and needs Linux or macOS (WSL works). Not yet tried on a Windows
machine.

## Commands

`./tg help` lists them all. Every command takes `--json`.

| Command | Does |
|---|---|
| `./tg build [--only=a,b] [--experimental]` | compile everything, write `out/tinkerglass-<version>.zip` (regenerates `device/sdk/tg_contract.h` from `contract/` first) |
| `./tg web [--bundle=zip] [--build] [--base=/x]` | start the app with the working tree's bundle (or build the static site) |
| `./tg web --pr=<n>` | serve the site CI built for pull request n on `localhost:2xxxx` (its own origin) |
| `./tg connect [--scan]` | enable ADB over USB (only the firmware's known command; `--scan` also tries unknown ones); SELinux stays as it is |
| `./tg status` / `./tg doctor` | what is installed and running / read-only checks of this machine's tools and the goggles |
| `./tg push [mod...] [--pr=<n>] [--permissive] [--verbose]` | install the working tree (or a PR's CI bundle) to RAM (a reboot undoes it), wait for health, list SELinux denials, then enforcing as after a boot. A running session switches to the new version in place (no stock UI, no settle wait) unless tgd itself changed. Progress lines carry the seconds since the command started; `--verbose` lists every built file |
| `./tg push --undo` | end the RAM try now, as a restart would: stock UI back, the version on `/vendor` current again |
| `./tg install [--mods=a,b] [--boot-start] [--pr=<n>] [--permissive] [--replace-natartos]` | real install on `/vendor`; `--replace-natartos`: the one-time migration from natartos (removes it and its leftovers; the web app always does it) |
| `./tg start [--full] [--permissive]` / `./tg stop` / `./tg safe on\|off` | session control (exactly as at boot), kill switch; `start` reloads a running session's UI (`--full`: stop and start anew) |
| `./tg open <entry\|mod> [--args="..."] [--snap=ui.png]` | start a mod's app as a tap in the goggles' menu does (core.menu's launch request: the UI's SELinux domain, so e.g. PC Display gets the hub) |
| `./tg boot on\|off` | boot start: plant/remove the `/cache` trigger; `on` also re-arms after boot start paused itself (see safety.md) |
| `./tg rollback` | swap back to the previous version |
| `./tg logs [-f] [--mod=<id>] [--since=90s\|5m\|session\|<date>] [--grep=<regex>] [--all] [--bridge] [--report=file.json]` | the goggles' log; `--all`: one timeline in wall time with the PC Display bridge (`B`) and kernel (`K`, periodic chatter left out) logs; `--since=session`: from the running session's start; `--report`: every log, whole, as JSON (what the app's "Download report" saves) |
| `./tg config <mod> [k=v...]` | show or change settings |
| `./tg snap [file.png] [--scale=2]` / `./tg shell [--permissive] [cmd]` | screenshot of the UI (GUI plane; refused when the UI has drawn nothing since it started, never a stale picture) / root shell, stdout and stderr together, the exit code shown; `--permissive`: in a short permissive window, for what the shell may not do under enforcing (kill a session process, read or remove files with other labels) |
| `./tg key DOWN DOWN OK [--snap=ui.png]` | press buttons (BACK, OK, UP, DOWN, LEFT, RIGHT), optionally screenshot afterwards |
| `./tg uninstall [--purge] [--permissive]` | remove everything (settings kept unless `--purge`) |

## Testing a branch or a PR

- Your own checkout: `./tg web` (one command), then Connect and "Just try it" in the browser,
  or `./tg push` from the CLI. Without goggles, `/app/?demo=<screen>` on the dev server shows
  each screen with made-up state (`install`, `upload`, `settle`, `health`, `final`, `overview`,
  `boot-on`, `boot-paused`, `crash`, `update`, `error`, `fwdialog`, `natartos`, `connecting`,
  `needclick`; append `-untested` for the firmware warning, `#logs`/`#more` for a tab).
- Someone's PR, no checkout: `./tg web --pr=<n>` serves the site CI built for it (Connect, then
  "Try"), or `./tg push --pr=<n>` installs its bundle from the CLI. Both install into RAM; restarting
  the goggles brings back the previous state. Each PR gets its own localhost port, so it never
  shares the browser's USB permission or stored ADB key with your own dev server.

## CI, releases

- [ci.yml](../.github/workflows/ci.yml): checks, tests, device build, static site; artifacts
  `bundle` and `site`.
- Release: bump `version` in `package.json`, tag `v<version>`, push the tag →
  [release.yml](../.github/workflows/release.yml). Once the repository is public, every release
  file gets a build-provenance attestation: `gh attestation verify tinkerglass-<v>.zip -R
  tinkerglass-org/tinkerglass` shows the commit and workflow run that built it (no signing keys involved).
- Production site: [pages.yml](../.github/workflows/pages.yml), enabled with the repository
  variable `PAGES_ENABLED=true`; `PAGES_BASE` is `/tinkerglass` for a project page or empty for a
  custom domain.
- PR previews: `./tg web --pr=<n>` always works (local, CI's `site` artifact). Optional hosted
  previews on Cloudflare Pages: [preview.yml](../.github/workflows/preview.yml) deploys every
  successful PR build to `https://pr-<n>.<project>.pages.dev/app/` (one origin per PR) and keeps
  one comment on the PR up to date. It is off until the variable `CF_PAGES_PROJECT` and the
  secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` exist (setup steps in the workflow
  header); deleting the variable turns it off, and nothing else depends on it. It only uploads
  the static site CI built, also for forks, and never runs PR code with the secrets. CI
  artifacts are kept 14 days (a private repo on the free plan has 500 MB of artifact storage
  and 2,000 Actions minutes a month).

## The web app offline and as an installed app

Once the site was opened online, it works without internet: all pages, the app's code, the
icons and the mod bundle are in the browser, so connecting and installing to the goggles need no
connection. Chrome and Edge offer to install it as an app (desktop: the install icon in the
address bar; Android: menu → "Install app"); it opens on the app page. WebUSB, and so the app,
works only in Chromium-based browsers: Chrome, Edge, Opera, Brave on a computer, Chrome on
Android. No browser on iPhone or iPad can connect; the start screen says so.

How (details in [architecture.md](architecture.md#web-app-offline-one-version-at-a-time)): a
service worker ([offline.ts](../host/web/src/lib/offline.ts)) keeps one cache per build and
serves everything of that build from it, so the page and the bundle are always from the same
deploy. Every build is a new version (also a rebuild of the same commit: the bundle records
when it was built).

Updates: after a deploy, the next visit still runs the cached version and fetches the new one
in the background (open pages check every 30 minutes too). When it is complete, a notice says
"A new version of tinkerglass is ready" with **Reload**. Nothing switches by itself: Reload is
disabled while an operation runs (install, start, upload, …) and waits while another tab of
the site is busy; "Later" hides the notice. Closing every tab of the site also switches, at the
next visit. Reloading drops the USB connection; Connect again afterwards (the permission is
kept). If a page ever meets a bundle of another deploy (e.g. while a deploy is still
propagating), it refuses to install it and asks for a reload.

Where the service worker runs:

| Site | Service worker |
|---|---|
| `./tg web` (vite dev) | none; it also removes one left on `localhost:5173` from a static build |
| `./tg web --build`, the production site, releases | yes |
| PR previews (Cloudflare) and `./tg web --pr=<n>` | yes, as in production. Each has an origin of its own (`pr-<n>.….pages.dev`, `localhost:2xxxx`), so its caches, its installed app, the USB permission and the ADB key never mix with production's. An installed preview is named "tinkerglass preview #n (unchecked code)", with an icon in the warning colour. Running `tg web --pr=<n>` again after a new push shows the update notice like production |

The manifest and the icons are generated at build time
([pwa.ts](../host/web/src/lib/pwa.ts), prerendered endpoints): its URLs are relative, so they
follow `--base`; the PNGs are drawn from the tinkerglass mark with the PNG encoder in host core
(no image files to keep in sync, no image tool).

Trying it locally (Chrome):

```sh
./tg web --build
python3 -m http.server -d host/web/build 4173     # any static server on localhost
```

1. Open `http://localhost:4173/app/`. DevTools → Application: "Service workers" shows it
   activated, "Cache storage" one cache `tinkerglass / <version>`, "Manifest" no errors.
2. Offline: stop the server (or DevTools → Network → Offline), reload; `/`, `/mods/`, `/about/`
   and `/app/` still load.
3. Update: start the server again, run `./tg web --build` again, reload the page: the notice
   appears; Reload switches, and Cache storage holds only the new cache.
4. Base path: `./tg web --build --base=/tinkerglass`, then serve a folder that contains the build
   as `tinkerglass/` and open `/tinkerglass/app/`.
5. Start over: DevTools → Application → Storage → "Clear site data".

Tests: `pnpm test` runs the worker's logic against a fake scope
([offline.test.ts](../host/web/test/offline.test.ts)) and the manifest and icons; when
`host/web/build` exists it also checks the built site ([site.test.ts](../host/web/test/site.test.ts):
the worker precaches every file of the build, accepts only its own bundle, the manifest's
icons exist). CI runs the site test after building the site (`TG_SITE_TEST=1`). Still to do on
real devices: install on Android, offline install to the goggles, the update notice after a
real deploy.

## UI work with screenshots (people and agents)

### Sessions run as at boot

The CLI and the web app share this code (`host/core`, `startSession` and `install`). Every
session the host starts (`push`, `install`, `start`, `config`, the app) runs `tgd`, the modded UI, its
mods and the apps in the stock UI's SELinux domain (`dji_services`), the domain they get at boot:
the shell switches with `runcon` (falls back to the shell's `su` with a warning if refused).

SELinux is enforcing as after a boot, with short permissive windows only where the ADB shell
(`su`) needs one:

- the switch into `dji_services` itself (`runcon`; under enforcing `su` may not transition).
  The host switches back to enforcing as soon as `tgd` has detached; `tgd` first stops the stock
  UI (a second or more), so the modded UI and the mods start enforcing;
- an install's commit (`/vendor` remount, labels, the RAM tmpfs) and arming;
- `/cache` writes (`tg boot on|off`, `tg safe on|off`: the trigger is `cache_file`) and
  `tg rollback` (`/vendor` remount).

Status, logs, snap, key and stop work from the ADB shell under enforcing (the data tree and its
files are `system_data_file`; status shows the trigger as unknown, since the shell may not read
`/cache`). After the health check every start lists the boot domain's SELinux denials since the
start, including any from the short window (logged with `permissive=1`). `--permissive` leaves the kernel
permissive, so nothing is refused and denials are only logged: for finding all of them at
once (in the app: the Developer section's "Leave SELinux permissive"). A failed install stays
permissive for debugging. Connecting changes nothing. Only the boot path itself (trigger, init,
charger boots, timing) still needs a power-cycle.

With a session running (`./tg push`):

```sh
./tg key OK --snap=ui.png          # open the menu, screenshot (960x540 by default with --snap)
./tg key DOWN DOWN --snap=ui.png   # move, look again
./tg key BACK
```

The joystick reports both axes mirrored; the contract's key map already accounts for it. Avoid
pressing OK inside DJI's settings pages unless that is the point: it changes real settings.
The same calls drive the app's Remote panel (Developer mode).

## Tests

`pnpm test` runs:

- `device/runtime/tgd/test`: `tgd` built for the host (`-DTG_HOST`: paths under `$TG_ROOT`,
  simulated properties, mounts and keys) against a fake `dji_glasses` (and a fake hub): install
  transaction, rollback, boot gating, health, crash loop, suspects, RAM installs, the hub's
  start, restart and stop;
- `host/core/test`: DUML vectors, planner (including the TS → C index round trip), and the whole
  install flow against fake goggles.
- `device/core/hub/test`: the hub built for the host with a fake MCU (`mcu_fake.c`: its state
  is the file `$TG_ROOT/mcu`, so it outlives its process as on the goggles) and clients on the
  SDK helper: fan-out, reference counts, slow clients, every exit path of the MCU stop,
  protocol refusals, `-Z`, and the real hub under the real host `tgd`;
- `mods/pcdisplay/test`: the host bridge as a hub client, with a TCP client as the PC.
