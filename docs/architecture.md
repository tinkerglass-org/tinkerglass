# Architecture

tinkerglass turns a rooted DJI Goggles 3 into a small, safe mod platform. It has four parts that
share one contract ([`contract/`](../contract)):

| Part | Where it runs | Language | Directory |
|---|---|---|---|
| runtime: `tgd`, loader, core services | goggles | C (Android NDK, bionic, API 28) | [`device/`](../device) |
| mods | goggles (+ optional first-party web panel) | C | [`mods/`](../mods) |
| host core + `tg` dev CLI | browser and Node | TypeScript | [`host/core`](../host/core), [`host/cli`](../host/cli) |
| web app | browser (static site) | SvelteKit | [`host/web`](../host/web) |

Names: the platform is **tinkerglass**; its dev CLI is `tg`, the device binary `tgd`, the C prefix
`tg_`/`TG_` (short, one stem everywhere). What users install are **mods**. They are not typed: what a mod does follows from what it
contains (code inside the stock UI, programs, menu entries, settings, data; see mods.md), and
modules with the `core.` prefix are first-party and always installed. "Mod" is the word the
goggles scene uses and says honestly that DJI's software is modified; "plugin" would be wrong
for programs (separate processes), "extension"/"add-on" hide that.

Rule of thumb: **the device does the transaction, the host does the thinking.** Host code reads
manifests, plans an install and transfers an extracted staging tree with a line-based `index`.
`tgd` never parses JSON or zip files; it checks hashes, copies, labels, syncs and swaps.

## On-device layout

```
/vendor/tinkerglass/boot.rc                fixed content, same for every version; init parses it on
                                       ctl.loadrc, which the boot trigger plants in /cache
/vendor/tinkerglass/current -> v<ver>-<id> atomic symlink swap
/vendor/tinkerglass/v<ver>-<id>/
  index                                 what is installed (files, preload order, mods)
  menu                                  menu entries generated from mod manifests
  bin/tgd                               launcher, supervisor, installer (label dji_services_exec)
  lib/loader.so                         the only always-preloaded library (vendor_file)
  core/display.so  core/menu.so         core services in the UI (vendor_file)
  core/bin/tinkerglass_hub                 the hub; core/bin/tinkerglass_settings the settings app
                                       (dji_services_exec)
  mods/<id>/...                         mod libraries, binaries, assets
/data/vendor/tinkerglass/
  config/<id>.conf                      user settings (key=value), never touched by an install
  data/<id>/                            user data (images, ...), kept on uninstall unless purged
  state/                                armed, attempts, disabled, build, last_boot, last_crash
/cache/upgrade_test/                    derived state, re-planted by every boot start:
  upgrade_info                          upgrade_tag:client_saved_cmd_size + its value
  UP_INFO_BLK_UP_TEST_SAVED_CMD         the fixed command line init gets
  log/tinkerglass.log(.1)                  ring log, 2 x 256 KiB, shared by all components
  run/                                  cleared on every start: health, breadcrumb, session, leases
  run/hub/                              the hub's socket and lock; imu_on (kept until a stop
                                       of the MCU attitude stream is confirmed)
  stage/                                upload area of an install in progress
```

Every directory above has the mode and SELinux label that `contract/device.json` (`tree`) gives
its class; `tgd` creates and repairs them at every commit and session start (umask 022), so two
units end up identical whatever created a folder first (the ADB shell has umask 000, init 077).
Host code creates only `stage/`. A RAM try is a tmpfs that `tgd commit --ram` mounts over
`/vendor/tinkerglass` itself (creating the empty mount point once); a real install or an uninstall
unmounts it first.

Why `/data/vendor`, and why labeled `system_data_file`: under enforcing SELinux the stock UI
domain `dji_services` may not write `/data/local/tmp`, and on the default label of `/data/vendor`
(`vendor_data_file`) it may use files but not directories. `dji_domain`, which contains
`dji_services`, has full rights on `core_data_file_type`, the label of DJI's own `/data/dji`
(`system_data_file`), so the data tree carries that label. Libraries keep the default `/vendor`
label (`vendor_file`), which `dji_services` may map and execute. Labels are set on our own files
at install time; no policy or `file_contexts` file is edited. Nothing in the runtime uses
`/data/local/tmp`.

## Processes and SELinux domains

Nothing of ours runs inside DJI's daemons except the stock UI, `dji_glasses`, and only when `tgd`
started it. Which domain a part runs in depends on who started `tgd`:

| Part | Process | Started by | Domain at boot start | Domain in a host session |
|---|---|---|---|---|
| boot trigger (the fixed command line) | `sh -c` under DJI's `upgrade_test` | `start_dji_system.sh` → `product_config.sh` → `start_upgrade_test.sh -r` → `upgrade_test load_cmd` → `system()` | `start_dji_system` | — |
| `tgd boot` / `tgd start` (launcher, supervisor) | `tgd` | init (`tinkerglass_boot` in `boot.rc`, after the trigger's `ctl.loadrc`) / the ADB shell through `runcon` (`tg start`, install, RAM try, the app) | `dji_services` (exec label `dji_services_exec`) | `dji_services` too (`su` only if `runcon` is refused) |
| `tgd status`, `commit`, `arm`, … | short-lived `tgd` | the ADB shell | — | `su` |
| modded UI | `dji_glasses` (DJI's binary), child of `tgd` | `tgd` (fork, exec with `LD_PRELOAD`) | `dji_services` | `dji_services` |
| loader, `core.display`, `core.menu`, mod libraries (`background`, `sounds`) | inside that `dji_glasses` | `LD_PRELOAD` (loader first) | same as the UI | same as the UI |
| apps: `core.settings` (`tinkerglass_settings`), PC Display (`pcdisplay_bridge`) | their own processes, children of `dji_glasses` | `core.menu` (fork/exec, own session, no `LD_PRELOAD`) | `dji_services` | `dji_services` |
| hub (`tinkerglass_hub`, core.hub) | its own process, child of `tgd` | `tgd` (with the session, right after the UI; restarted with a backoff; stopped with the session) | `dji_services` | `dji_services` |
| the hub's IMU helper and stopper | the hub binary again (fork + exec); the helper in its own session | the hub (helper while the IMU has subscribers, stopper after a helper died); `tgd` (stopper at the end of a session that left the IMU marker) | same as the hub | same as the hub |
| `tinkerglass_hub -Z`, `pcdisplay_bridge -Z` by hand | short-lived | the ADB shell (eyepiece-pc's safety stop) | — | `su` |
| stock UI | `dji_glasses` | init (`dji.glasses_service=1`) | `dji_services`; `tgd` stops it for a session and starts it again after | same |

Consequences: everything of ours runs in `dji_services`, the stock UI's own domain, so the policy
DJI wrote for its UI is what our code gets (see the label choices above and the known limits in
[safety.md](safety.md)). It runs enforcing at boot and, by default, in host sessions too
(the ADB shell is permissive only for the switch into the domain, which `su` may not do under
enforcing, and for commits and `/cache` writes); every start reports the domain's denials ([dev.md](dev.md)). `core.display`
and the other libraries never run as processes of their own: the menu patches EW objects and
`core.display` changes the GUI plane's blending, both of which only the UI process can do.
`dji_glasses`' own children (DJI's helpers) may inherit `LD_PRELOAD`; the loader and
`core.display` stay inactive in any process where they were not initialised.

The hub's socket: the policy lets `dji_domain` connect to its own Unix sockets and lets
`dji_services` create socket files in `system_data_file` directories and execute its own
binaries, so the hub can re-execute itself for its helper. The ADB shell's `su` may not connect
to `dji_services`: a hub client started from the shell only gets through while the kernel is
permissive.

## Decisions

### Menu framework and display overlay

Options considered for each piece of shared infrastructure:

| Option | Good | Bad |
|---|---|---|
| Bake into the loader | one file, always there | the loader (the safety-critical part) becomes firmware-specific: a changed EW symbol or HAL function breaks every session, and a broken hook can't be skipped on its own |
| Optional mods | flexible | users can deselect what other mods need ("requires overlay"), dependency handling in the UI |
| Services in a separate process | crash isolation | impossible for these two: the menu patches EW objects inside `dji_glasses`, and only the process that owns a display plane may change its blending |
| **Core modules + service registry** (chosen) | loader stays generic and tiny; each core module is a separate always-installed `.so` that can fail or be skipped on its own; mods use a versioned C API, not symbols | three small files instead of one |

Result:

- **`core.menu`** (`device/core/menu`). Entries come from mod manifests (`menu` blocks): the
  host writes them to the version's `menu` file, `core.menu` reads it at start. App mods
  therefore need no `.so` at all. A tap starts the mod's binary with `posix_spawn` and `setsid`,
  no shell string. Mods that need dynamic entries call the `menu` service. `Postreload` is
  resolved by name (`MxBindableAbstractMenu_Postreload`), not by vtable slot, and there is no
  entry limit.
- **`core.display`** (`device/core/display`). The atomic `push_frame` detour (frame counter for
  the health check, finds the GUI plane), the GUI-hide lease (an app holds `flock` on
  `run/display/gui_hide`; when the lock disappears, also when the app dies, the GUI comes back),
  the `EVIOCGRAB` block (so apps can grab the buttons where the policy allows it), the key filter
  (while an app holds the lease, the UI's own `read`/`__read_chk` of the input devices lose the
  button presses, so the hidden UI can't navigate behind the app; under enforcing `dji_services`
  may not `EVIOCGRAB`, and a release passes only after a press the UI got), and screenshots on
  request (`run/display/screencap.req`).

### Failure handling: fall back to stock, name the suspect

There is no per-mod quarantine. Any failure ends in the stock UI, and the logs say which mod is
most likely responsible:

- the loader writes a breadcrumb (`run/breadcrumb`) before each mod init; a death during init
  names that mod;
- a best-effort crash handler in the loader records the faulting address and the library that
  contains it (`run/crash`), then chains to the previous handler;
- `tgd` copies both into `state/last_crash` (removed again when a later start is healthy) and the log; the web app shows "Mods stopped after a
  crash. Suspected: <mod>" with "Reinstall without it" (a normal reinstall).

Per-mod quarantine would add state, retries and partial sessions for a case the user resolves in
one click anyway.

### Health check

A start counts as healthy when, 35 s after `dji_glasses` started, the process is still the one
`tgd` started and the loader reports that every expected module initialised (`run/health`,
written at 10, 20 and 30 s). The number of frames the UI pushed is logged but not required: with
the screens off (presence sensor) the UI may not render. A boot that never reaches healthy
(crash, hang, or the user power-cycling within 35 s) leaves the boot attempt counter raised; two
such boots remove the trigger and pause boot start until it is re-armed.

Hosts (`tg` and the app, `host/core/src/session.ts`) *show* the mods as running earlier: as soon
as a loader report belongs to the UI `tgd` started, says every module loaded and the UI drew
frames. The loader reports every second until that is so, then at the contract's 10/20/30 s. That is display only: finalize, arming and the rollback decision wait for
`healthy=1`, and a start that dies after the early report is rolled back like any other.

### Updates while the mods run

`tgd` never stops a UI younger than `ui_settle_s` (15 s; see safety.md). An update that
stopped the session first brought the stock UI back, so the next start waited for that young
stock UI: about 13–15 s per update. Now a running session switches in place: the host uploads
and commits while the session runs (the commit writes the new version next to the running one
and swaps `current`; the running UI keeps its mapped files), then writes `run/switch.req`.
`tgd` loads the new version (index, preload, hub), stops the menu's apps, the hub and the
modded UI (which is past its settle time), and starts the new version's UI at once, with no
stock UI in between. Health, finalize and rollback work as for a start. Not switched in place:
a move between RAM and `/vendor` (the commit stops the session then), and a new `tgd` (the
running one stays until the next start), so those stop and start as before. A boot session
that is healthy but not yet stable counts as a good boot when it switches. Restarting a running
session (`tg start`, the app's Restart) uses the reload request the same way.

### Starting apps from a host

`core.menu` starts an entry's app when `run/menu/launch.req` holds `<entry or mod id> [args]`:
the same environment and SELinux domain as a tap (`dji_services`), the args after the entry's
own. `tg open`, the PC Display panel and eyepiece-pc use it. An app started from the ADB shell
runs as `su`, which under enforcing may not connect to the hub (no head tracking for PC
Display). The request needs the mods running; nothing else picks it up.

### No panic combo

A frozen but "healthy" UI is handled by power-cycling with BACK held (boot bypass) or by
power-cycling twice within 30 s of boot (attempt counter). A key combo during a session would
need a process reading input next to the UI and conflicts with apps that grab the buttons, for no
extra safety.

### Previous version on `/vendor`

An install writes the new version next to the running one and swaps `current`. The previous
version is kept only until the new one has reported healthy once; the installer then deletes it
(`tgd finalize`). If the new version never gets healthy, the installer swaps back
(`tgd rollback`). There is no long-term rollback copy.

### Mods are all-or-nothing per install

Every installed mod is loaded. Choosing mods happens at install, update means reinstall with the
same selection, and settings live in `config/<id>.conf` (a feature that is off is a setting, not
an unloaded mod). The tested configuration is the installed configuration, and toggling never
writes to `/vendor`.

### Head tracking (IMU)

A provider in the hub (see "Shared hardware" below), not per mod. Implemented: PC Display's
bus code moved into `core.hub`, and the bridge is the hub's first client (it no longer touches
DJI's bus). Host-tested; not yet validated on hardware.

### Settings belong on the goggles

Everything that can be set on the goggles is set there, so there is one place for each setting
and no web form to keep in sync. The web app keeps what only a computer can do: install and
update, uploads (pictures), logs and reports, the developer tools. Until the goggles have the
tinkerglass settings app, the web app's form for a mod's `config` stays as the fallback.

### UI on the goggles: data for settings, code for apps

| What | How | Why |
|---|---|---|
| Settings (toggles, choices, numbers) | **data**: the `config` schema in `mod.json`, rendered by the tinkerglass settings app (one entry in More) | one look and one joystick model for every mod; nothing of the mod runs to show its settings, so a broken or crashing mod can still be configured or turned off; the CLI, the app and agents read the same schema |
| Anything richer (lists of content, live views, games, setup flows) | **code, in the app's own process**, with a small UI toolkit from the SDK (list, text, value, image, dialog; draws into a buffer on the app's plane; fonts from the PC Display text code) | complex UI needs real code; out of `dji_glasses` it can't freeze or crash the stock UI |
| Changes to DJI's own screens | only entries in DJI's menus (`core.menu`) and narrow hooks (`background`) | patching DJI's widget objects per mod breaks with every firmware and takes the stock UI down with it |

Implemented: `device/lib/ui` (`tg_ui.h`; a program opts in with `"use": ["ui"]`) and the
settings app `core.settings` (More → tinkerglass; `background` is the sample with two choices, one
of them live). The host writes the settings schema into the installed version (`settings`), the app
saves to `config/<id>.conf` and, after a change, asks `tgd` to reload the UI (`run/reload.req`).
A setting marked `"live"` in `mod.json` skips the reload: its mod notices the change itself (the
`sounds` mod stats its config file 4 times a second and re-reads it when it changed), so a
choice can be heard or seen at once.
An app is in front while it holds the screen (below); BACK always gets it out, holding BACK
closes it from anywhere.

### Shared hardware: one owner in core (the hub)

Some hardware has room for one user at a time:

| Resource | Why it can't be shared directly | Model in the hub |
|---|---|---|
| Head IMU attitude | one on/off switch on the MCU; the stream goes to one bus address (`test:3`); a second user's "stop" breaks the first, a forgotten stop floods the system log | shared stream: the first subscriber starts it, the last one (or its death, when its socket closes) stops it; 100 Hz fan-out (**implemented**) |
| Screen (video plane + GUI hidden) | one plane, one GUI-hide lease | exclusive "foreground" grant; ends when the app exits or dies (not yet: `core.display`'s lease) |
| Buttons | `EVIOCGRAB` is exclusive, and refused to `dji_services` under enforcing | the foreground app reads them; core.display's key filter keeps them from the hidden UI; BACK ends the grant if the app doesn't (not yet) |
| USB network (RNDIS) | switching the USB mode re-enumerates USB (and ADB) | reference-counted; back to stock when unused (not yet: PC Display's `-U rndis`) |

Decision: this is **core, not extensible**. One process, `hub`, started and restarted by `tgd`
with each session, outside `dji_glasses` (a crash never takes the UI down). Its providers are
compiled in and each has a versioned interface in the SDK; mods are clients over a Unix socket
in `run/`. Mod-supplied providers would bring back the conflicts between mods, and the cleanup
that matters for safety (stop the MCU stream, restore the USB mode) would live in code outside
this repository. New providers come through this repository; if a need appears that core can't
cover, the socket protocol can admit external providers later. First provider: the IMU
(PC Display's `headtrack.c` moves into the hub and becomes its first client).

Implemented (`device/core/hub`, client interface `device/sdk/tg_hub.h`; host-tested, not yet
validated on hardware):

- **Lifecycle.** `tgd` starts `core/bin/tinkerglass_hub` from the resolved version dir right after
  `dji_glasses`, notices a death in its session loop (`WNOHANG`) and restarts it after 1 s,
  doubling to 60 s while it keeps dying. A hub death is never a UI crash; the health check, the
  attempt ladder and the stable period don't look at it, and a version without the hub runs
  without one. At the end of a session `tgd` sends SIGTERM before it stops the UI, waits up to
  5 s after the stock UI is back, then kills. The hub sets a parent-death signal, so it doesn't
  outlive `tgd`, and holds `run/hub/hub.lock` (one hub at a time).
- **Protocol.** A `SOCK_SEQPACKET` socket, `run/hub/hub.sock`, one message per packet: a fixed
  16-byte header (magic, version, type, topic, status, seq), then a payload whose size is fixed
  per type and version and checked by both sides. `HELLO` names the client and carries its
  version; another version gets `TG_HUB_E_VERSION` and the hub's version in the same fixed
  header, then the hub closes. `SUB`/`UNSUB` per topic; samples count in `seq`, so a gap is
  what a slow client missed; events tell subscribers when a provider can't start or failed. One
  thread and one `poll` loop; a client's full socket costs that client samples, never anyone
  else's, and a reply waits in a one-message slot. At most 16 clients.
- **Providers.** Compiled in (`hub.h`): a provider says what the first subscriber and the last
  one gone mean for its hardware (`start`, `stop`), gets polled (`fd`, `readable`, `tick`) and
  must leave the hardware stopped at `shutdown`; the core does clients, reference counts and
  fan-out. An exclusive resource (the screen grant) would refuse a second subscriber.
- **IMU.** The hub never loads DJI's bus framework. While the topic has subscribers it runs a
  helper, the hub binary again (`--imu-helper`, fork + exec), which joins the bus as `test:7`,
  takes `test:3` (or gives up: DJI's liveview uses it), sends the start and pipes each packet
  that is a unit quaternion to the hub. `test:3` is held only while someone subscribes. The stop
  goes out on every way the stream can end: last unsubscribe or client death (the hub closes the
  helper's control pipe; the helper stops and exits), the hub's exit (bounded wait, then SIGKILL
  and the stopper), the hub's death (control-pipe EOF and a parent-death signal; the helper has
  its own session), the helper's death or an unacknowledged stop (the hub runs the stopper,
  `tinkerglass_hub -Z -f`), and both dying (the helper writes `run/hub/imu_on` before its first
  start and removes it after an acknowledged stop; the next hub start and `tgd` at the end of
  the session run the stopper when they find it). Only the two fixed payloads ever reach
  `imu:2` (`mcu.h` has nothing else). `tinkerglass_hub -Z` by hand sends the stop unless a hub
  runs (that hub owns the stream; a stop from outside would break its clients); `-f` sends it
  anyway.

### Backgrounds

The stock UI loads its home screen picture (`background_disconnect.jpg` in
`/system/etc/extern_bitmap`) once when it starts, and decodes it with the hardware JPEG decoder.
Mod `background` interposes `open`/`openat` and serves another file for it. The screensaver's
pictures stay DJI's: the screensaver changes pictures while the goggles are worn but idle,
which a fixed picture would defeat.

A small generator for calm, dark backgrounds with six presets (tinkerglass, the
branded default: the mark in the app's accent colour; Dusk, Aurora, Stars, Contours, Graphite),
the user's uploaded picture and DJI's, chosen on the goggles (setting `picture`); no web
settings beyond the upload. Options considered:

| Option | Good | Bad |
|---|---|---|
| JPEGs drawn at build time, shipped in the bundle | no code on the goggles | 90–270 KB each, about 0.8 MB for six against the 1.5 MB code budget; every new preset grows every install |
| **drawn on the goggles on demand** (chosen) | about 30 KB of code for any number of presets; one file of 90–270 KB in `data/`, only for the chosen one | a JPEG encoder on the goggles (small, integer); the first start after a choice waits for the drawing |

The generator ([gen.c](../mods/background/gen.c)) and encoder ([jpeg.c](../mods/background/jpeg.c))
use integer arithmetic or plain IEEE float without fused multiply-add (`-ffp-contract=off`, and
a pragma) and without libm, so the goggles should write the same bytes the host tests pin (on
the host the output is identical with gcc, clang on FMA hardware and `-O0`; on the goggles not
yet checked). The drawn file is cached in `data/background/` (not `run/`, which every start
clears) under a name with the preset and the generator version; a low-priority thread draws it
at start if missing, and an open that comes first waits on the image loader's thread.

Live: a new background shows at once, without a UI reload. The mod's watcher thread notices a
new choice or upload (every 0.5 s), draws a preset off the UI thread if needed, then has
`core.display` run the home bitmap's `Reload` on the UI thread (`ui_post`, display API v2:
Embedded Wizard state may only be touched there; `core.display` runs queued functions after
`EwProcessSignals` in the UI's main loop). `stat` of the stock path is redirected too, so the
image loader's cache key changes with the picture. Without the symbols (another firmware) a
choice shows after the next UI start.

### Button sounds

The buzzer is a piezo on a PWM output, owned by DJI's `BuzzerManager` in `libapp_util.so`. The
UI asks for a sound by WAV name (`buzzer_play`); the manager maps the name to a note list and
plays it note by note through `BuzzerManager::playBack(freq, duty %, ms)`.

Mod `sounds` interposes `buzzer_play` and plays its own note lists through that same
`playBack` from its own thread, so it writes nothing the stock UI doesn't write and DJI's mute
flag and buzzer mutex still apply. Options considered: changing pitches inside
`gs_buzzer_playback` (only pitch, every sound alike, warnings too), replacing `playEffect` (sees
only the pattern name, so a warning and a click can't be told apart), writing the PWM files
ourselves (gapless, but device access of our own under the UI's policy). A set replaces the
navigation clicks (move, select, back) and the connected chime; warnings, recording and every
other sound stay stock in every choice, "Off" included, because a silent low-battery warning is
worse than an unwanted beep. Known limit: `playBack` switches the output off around every note
(~6 ms), so glides and decays are made of steps of 8 ms or more.

Volume: a piezo's loudness follows the PWM duty cycle (the fundamental's amplitude is
sin(π·duty), loudest at 50 %; the stock click uses 8 %, a quarter of the possible amplitude).
The `volume` setting (10–200 %) scales the duty of every note the mod plays by that amplitude.
Away from 100 %, "Original" plays DJI's own click patterns (`B_DI`, `B_DIDI`) through the mod,
scaled; at 100 % it is the untouched stock path. Warnings keep the stock volume.

### Remote access (people and agents)

`tg snap` (screenshot of the GUI plane, scale 1/2/4) and `tg key` (evdev taps from the
contract's key map) use the same host-core calls as the app's Remote panel (Developer mode):
the screenshot with the joystick and BACK laid over it. An agent loop is
`tg push` → `tg key … --snap=ui.png` → read the picture → repeat. The screenshot follows the
buffer the UI pushed last (its frame descriptor's memory object holds the mapped address);
the video plane is not captured.

### Web app: offline, one version at a time

The web app is a static site (SvelteKit, every page prerendered; `/app` runs in the browser
only) with the mod bundle of the same build in it (`static/bundle/tinkerglass.zip`, copied in by
`tg web` and CI). Rule: **the app and the bundle are one pair from one deploy**; a page never
installs a bundle of another deploy, and a new app never meets an old bundle.

| Part | Where | Does |
|---|---|---|
| service worker | [offline.ts](../host/web/src/lib/offline.ts) (entry `src/service-worker`) | precaches the whole build into one cache per version (`tinkerglass <base path> <version>`): every prerendered page, SvelteKit's hashed assets and version file, the static files and the bundle; serves those only from that cache |
| page side | [update.svelte.ts](../host/web/src/lib/update.svelte.ts), `UpdateNotice` | registers the worker (production builds only), shows "new version ready" and switches on the user's click |
| build | [vite.config.ts](../host/web/vite.config.ts), [site.ts](../host/web/src/lib/site.ts) | the bundle's sha256, compiled into the app and the worker |
| manifest, icons | [pwa.ts](../host/web/src/lib/pwa.ts), `routes/manifest.webmanifest`, `routes/icons/[file]` | generated at build time; previews get their own name and colour |

Why the pair can't come apart:

- Cache-first for everything of the build, network for nothing of it: a page, its code and the
  bundle it fetches all come from the cache of the version that is running. Network-first pages
  would mix a new page with an old cache.
- A new version installs into a cache of its own, fetching past the HTTP cache, and only if
  every file arrives and the bundle has the hash it was built with (a CDN still serving the old
  zip fails the install; the browser tries again later). Until then the old version stays.
- It takes over only when the page asks (the user's Reload, disabled while `app.busy`; other
  tabs are seen through a shared Web Lock that every operation holds) or when no tab uses the
  old version. Activation deletes the older caches of the same base path.
- The app checks the bundle's hash itself before using it, for what the worker can't rule out
  (a tab switched under it by another tab, an evicted cache, no service worker at all).

Previews run the same worker; each preview has an origin of its own, so its caches, installed
app, USB permission and stored ADB key are separate from production's. `tg web` (vite dev)
registers no worker, so a dev server always serves the working tree.

Considered: Workbox (a dependency and a build step for what is about 100 lines here), SVG-only
icons (Chrome on Android wants PNGs for installed apps; drawn at build time instead, without an
image library), a static manifest (can't name a preview as such).

### Web app: the flow

One primary action per screen ([routes/app](../host/web/src/routes/app/+page.svelte),
[app.svelte.ts](../host/web/src/lib/app.svelte.ts)):

1. **Connect.** One button. Enabling ADB over DUML asks about an untested firmware first; the
   goggles re-enumerate and the app picks them up (polled twice a second). Only when the browser
   needs a fresh permission for the ADB device does it ask for a second click.
2. **Install.** The mods as cards, the bundle's defaults ticked; Install (on `/vendor`, starts the
   mods now) or "Just try it" (RAM until the goggles restart; first on PR previews). Boot start
   is never switched on here: off on a first install, an armed one stays armed on an update.
   On an untested firmware without the connect-time question, Install asks once.
3. **Progress.** Steps, a ring and the time left ([progress.ts](../host/web/src/lib/progress.ts)):
   the upload from measured bytes per second (an earlier upload's speed until then), the stock
   UI's settle wait (`ui_settle_s`) after the running session was stopped or as `tgd` logs it,
   the health check from the modded UI's age on the goggles' clock, a few seconds for the
   round trips; "estimating" while a part is unknown. At the early report the app switches to
   the overview with a "final health check" bar; a failure after that is reported with the
   rollback.
4. **Overview.** Status and chips (connection, firmware, version, power-on start), Restart/Stop,
   then **Start automatically at power-on**: the switch arms or disarms boot start
   (`setBootStart`: the `/cache` trigger and state, no restart), with the rules when it steps
   aside by itself ([bootstart.ts](../host/core/src/bootstart.ts), the same text `tg boot on`
   prints), the last boot and the failed-start counter. Tabs: Mods (settings, uploads), Logs
   (report), More (pause, developer mode, uninstall, disconnect).

While the connected goggles run an untested or unknown firmware, every page shows a sticky
warning ([firmware.ts](../host/web/src/lib/firmware.ts)). Saving a setting that needs a reload
writes `run/reload.req` (what the goggles' settings app does: a new UI without the stock UI in
between) instead of a full restart. `./tg web` serves `/app/?demo=<screen>` with made-up state
for design work ([demo.ts](../host/web/src/lib/demo.ts); not in builds).

## Boot start

Boot start is **opt-in** (`tg boot on`, or an install with `--boot-start`) and offered per firmware
(`contract/firmware.json`). On fw 01.00.1600 init reads no rc file from writable storage, so
the start goes through DJI's saved-command hook: `tgd` plants one fixed command line in
`/cache/upgrade_test`, `upgrade_test` runs it once on the next boot, it makes init parse
`/vendor/tinkerglass/boot.rc` (`ctl.loadrc`) and sets the property that starts `tgd boot` in the
stock UI's domain. Every failure ends in the stock UI. Details, gates and the recovery ladder:
[safety.md](safety.md). Without boot start, sessions start from the host (the ADB shell).
