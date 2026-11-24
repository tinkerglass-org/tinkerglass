# tinkerglass

Mods for the DJI Goggles 3, installed and managed from the browser.

![The tinkerglass settings on the goggles, over the stock home screen with the Aurora background](docs/images/settings-on-goggles.png)

*More → tinkerglass on the goggles: the mods' settings as a card over the live stock menu (screenshot with `./tg snap`).*

- **On the goggles:** a 50 KB launcher/supervisor (`tgd`), a loader and the mods, in their own
  directories. No stock file is changed and `/system` is never written. Any failure falls back to
  the stock menu, and the logs name the module that caused it.
- **In the browser:** a static web app. Connect over USB, click Install, then manage the mods
  from an overview. Risky tools are behind Developer mode. Installable as an app, and once
  opened it works offline (Chrome or Edge on a computer, Chrome on Android).
- **For developers:** one CLI, `./tg`, for build, RAM installs, logs, status and PR testing.
  Every command supports `--json`.

> Status: early. Runs on one unit with firmware 01.00.1600; see [docs/safety.md](docs/safety.md)
> for what is validated on hardware and what is not yet.

## Mods

| Mod | What it does |
|---|---|
| [PC Display](mods/pcdisplay) | the goggles as a PC monitor over USB, with head tracking ([eyepiece-pc](https://github.com/zuim/eyepiece-pc) is the PC app) |
| [Background](mods/background) | calm backgrounds drawn on the goggles (tinkerglass, Dusk, Aurora, Stars, Contours, Graphite) or your own picture |
| [Button sounds](mods/sounds) | soft clicks, chimes, bubbles, wood or a quiet tick instead of the stock beep (experimental) |
| [template](mods/template) | starting point for new mods |
| core: [display](device/core/display), [menu](device/core/menu) | always installed: More-menu entries, the UI-hide lease, the health signal |

## Use it

Open the site (`./tg web` locally), plug in the goggles (firmware 01.00.1600), click
**Connect**, then **Install**. "Try" installs into memory only, and a restart of the goggles
undoes it.

## Develop

```sh
pnpm install          # Node >= 24
./tg doctor           # what is missing (adb, Android NDK, gh); Windows: .\tg or pnpm tg
./tg web              # build the mods and start the app on http://localhost:5173/app/
./tg push             # build and install the working tree to RAM on the goggles
./tg logs -f          # follow the goggles' log
pnpm test             # host tests: tgd safety logic, install flow, planner, DUML
```

More: [docs/dev.md](docs/dev.md) (setup, commands, testing PRs, releases),
[docs/mods.md](docs/mods.md) (writing a mod), [docs/architecture.md](docs/architecture.md),
[docs/safety.md](docs/safety.md). Agents: [AGENTS.md](AGENTS.md).

## Layout

```
contract/        device paths, labels, limits, firmware matrix (single source of truth)
device/sdk/      tg.h — the mod SDK; tg_hub.h — the hub's client interface
device/runtime/  tgd (launcher, supervisor, installer), loader, init .rc
device/core/     core.display, core.menu, core.settings, core.hub (shared hardware: head IMU)
mods/<id>/       mod.json, C sources, assets, optional web/Panel.svelte
host/core/       TypeScript shared by the web app and the CLI
host/cli/        ./tg
host/web/        SvelteKit static site
```

## License

AGPL-3.0-or-later. Based on toolya — https://toolya.dev and natartos by grom-labs; see
[NOTICE](NOTICE). Not affiliated with, authorized, or endorsed by DJI.
