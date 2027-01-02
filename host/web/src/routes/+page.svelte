<script lang="ts">
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { appHref } from "#web/app-route.ts";
  import AnalogStage from "#web/components/AnalogStage.svelte";
  import HomeMods from "#web/components/HomeMods.svelte";
  import Icon from "#web/components/Icon.svelte";
  import MenuThemes from "#web/components/MenuThemes.svelte";
  import { isIos } from "#web/ios.ts";
  import { DISCORD_URL, REPO_URL, RUN_URL, SITE_URL, SOURCE, VERSION } from "#web/site.ts";
  import contour from "#web/home/contour.svg";
  import whoopGates from "#web/home/whoop-gates.webp";
  import screenCast from "#web/home/screen-cast.webp";
  import qualityOfLife from "#web/home/quality-of-life.webp";
  import firmware from "../../../../contract/firmware.json";

  let ios = $state(false);   // set after mount: the prerendered page is everyone's
  let canShare = $state(false);
  onMount(() => { ios = isIos(); canShare = "share" in navigator; });
  // a dismissed share sheet rejects
  const share = () => void navigator.share({ url: SITE_URL }).catch(() => {});

  const n3Firmware = Object.entries(firmware.platforms.zv300.firmware)
    .filter(([, entry]) => entry.status === "supported")
    .map(([version]) => version)
    .sort()
    .join(" or ");

  const mod = (owner: string, name: string) => resolve("/mod/[host]/[owner]/[repo]", { host: "github.com", owner, repo: `tinkerglass-mod-${name}` });
  const featured = [
    { name: "Whoop Gates", href: mod("quintin-online", "whoopgates"), image: whoopGates, center: true,
      alt: "A glowing red gate drawn over a patio, next to a printed tag",
      text: "Print a tag, stick it up, and a race gate appears in your goggles. It times your laps too." },
    { name: "Screen Cast", href: mod("tinkerglass-org", "screencast"), image: screenCast,
      alt: "Screen Cast switched on in the goggles, with one PC watching over USB",
      text: "Watch the flight on a PC, over USB or Wi‑Fi." },
    { name: "Quality of Life", href: mod("tinkerglass-org", "qol"), image: qualityOfLife,
      alt: "Quality of Life settings in the goggles, a list of switches",
      text: "Hide popups and icons you don't need." },
  ];

  const safety = [
    { title: "DJI's files", text: "tinkerglass adds its own files and doesn't change DJI's." },
    { title: "Crashes", text: "If a mod keeps crashing, the goggles go back to DJI's menu. The app shows which mod probably caused it." },
    { title: "Start at power-on", text: "Off until you turn it on. It pauses after two failed starts in a row." },
    { title: "Skip the mods once", text: "Keep tapping BACK while the goggles start." },
    { title: "Uninstall", text: "One click in the app removes tinkerglass and all mods." },
  ];

  // host/desktop/build.mjs names the files; a development build's are artifacts of its CI run
  const release = `${REPO_URL}/releases/latest`;
  const downloads = [
    { system: "Windows", file: "tinkerglass-windows-x64.exe", note: "x64, .exe" },
    { system: "macOS", file: "tinkerglass-macos-arm64.dmg", note: "Apple silicon, .dmg" },
    { system: "Linux", file: "tinkerglass-linux-x64.AppImage", note: "x64, AppImage" },
    { system: "Debian, Ubuntu", file: "tinkerglass-linux-x64.deb", note: "x64, .deb" },
  ];
</script>

<svelte:head>
  <title>tinkerglass — mods for DJI Goggles 3 and N3</title>
  <meta name="description" content="Free and open source mods for DJI Goggles 3 and Goggles N3: analog FPV, virtual race gates, screen casting and more, installed from the browser." />
</svelte:head>

<div class="home" style:--contour="url({contour})">
  <div class="lines fade">
    <section class="wrap hero">
      <h1>Mods for DJI goggles, <span>made by people who fly.</span></h1>
      <div class="start">
        <p class="lead">Fly analog, race through virtual gates, stream to your PC. Free and open source, for Goggles 3 and N3.</p>
        {#if ios}
          <div class="actions"><a class="btn primary wide" href="#mods">Browse the mods</a><a class="btn wide" href="#install">How to install</a></div>
          <p class="muted">iPhone and iPad can't connect to the goggles. Install from a computer or an Android phone.</p>
        {:else}
          <div class="actions"><a class="btn primary wide" href={appHref()}>Install</a><a class="btn wide" href="#mods">Browse the mods</a></div>
          <p class="muted">Works in Chrome and Edge. There is also a <a href="#desktop">desktop app</a>.</p>
        {/if}
      </div>
    </section>

    <section class="wrap" aria-label="Featured mods">
      <AnalogStage />
      <div class="featured">
        {#each featured as f (f.name)}
          <a href={f.href}>
            <span class="top"><img src={f.image} alt={f.alt} class:center={f.center} loading="lazy" /></span>
            <span class="about"><strong>{f.name}</strong><span class="muted">{f.text}</span></span>
          </a>
        {/each}
      </div>
    </section>
  </div>

  <section class="wrap block"><MenuThemes /></section>
  <section class="wrap block" id="mods"><HomeMods /></section>

  <section id="build" class="deep lines">
    <div class="wrap">
      <div class="two">
        <div class="side">
          <h2>Missing something?<br />Build it.</h2>
          <p class="lead">A mod is a small C program and one <code>mod.json</code> file. Start from the template, try it on your own goggles, then tag a release. Anyone can publish; mods show up for everyone once a maintainer has reviewed them.</p>
          <div class="actions">
            <a class="btn primary wide" href="{REPO_URL}/blob/main/docs/mods.md">Read the guide</a>
            <a class="btn wide" href="https://github.com/tinkerglass-org/tinkerglass-mod-template">Get the template</a>
          </div>
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -- it scrolls sideways on a phone -->
        <pre tabindex="0" aria-label="Commands to make a mod"><span># 1. in a checkout of tinkerglass</span>
cd mods
gh repo create my_mod --public \
  --clone --template \
  tinkerglass-org/tinkerglass-mod-template

<span># 2. set the ID to my_mod in mod.json and
#    template.c, then try it on your goggles</span>
cd ..
pnpm tg dev push my_mod --no-boot-start

<span># 3. set version 1.0.0 in mod.json, then
#    publish: GitHub builds and signs it</span>
cd mods/my_mod
gh repo edit --add-topic tinkerglass-mod
git commit -am "First version"
git tag v1.0.0
git push origin main v1.0.0</pre>
      </div>
      <div class="facts">
        <div><h3>Open source</h3><p class="muted">The app, the software on the goggles and the mod SDK are all AGPL. <a href={REPO_URL}>See the source</a></p></div>
        <div><h3>Signed releases</h3><p class="muted">GitHub signs each release, so the app can show which repository a mod was built from.</p></div>
        <div><h3>Help on Discord</h3><p class="muted">Ask on <a href={DISCORD_URL}>Discord</a> if you get stuck, or to get people to try your mod.</p></div>
      </div>
    </div>
  </section>

  <section class="wrap block two" id="safety">
    <div class="side">
      <h2>No guarantees</h2>
      <p class="lead strong">tinkerglass is unofficial and you use it at your own risk. We test it, but we can't promise it will never damage your goggles.
        It may also void DJI's warranty, and DJI's terms may allow them to act on your account. Only use it on goggles you own.</p>
      <p><a href="{REPO_URL}/blob/main/docs/safety.md">Read the safety notes</a></p>
    </div>
    <dl>{#each safety as s (s.title)}<div><dt>{s.title}</dt><dd>{s.text}</dd></div>{/each}</dl>
  </section>

  <section class="wrap block" id="install">
    <h2>Install tinkerglass</h2>
    <div class="ways">
      <div class="way">
        {#if ios}
          <h3>On a computer or Android phone</h3>
          <p class="muted">Apple doesn't let browsers on iPhone and iPad use USB. Open this page in Chrome or Edge on a computer, or in Chrome on an Android phone.</p>
          {#if canShare}<button type="button" class="primary wide" onclick={share}><Icon name="upload" /> Share the link</button>{/if}
        {:else}
          <h3>In your browser</h3>
          <p class="muted">Turn the goggles on, plug them in with a USB-C cable and pick your mods. Nothing to download, no account.</p>
          <a class="btn primary wide" href={appHref()}><Icon name="plug" /> Connect your goggles</a>
          <p class="muted note-end">Use Chrome or Edge on a computer, or Chrome on Android. iPhone and iPad can't connect.</p>
        {/if}
      </div>
      <div class="way" id="desktop">
        <h3>Desktop app</h3>
        {#if ios}
          <p class="muted">For Windows, macOS and Linux. Open this page on your computer to download it.</p>
        {:else}
          <p class="muted">Works offline and includes the <code>tg</code> command line tool. On Windows it's the easier way to connect: it uses the USB driver
            that DJI Assistant 2 installs.</p>
          {#if SOURCE === "official"}
            <div class="downloads">
              {#each downloads as d (d.file)}
                <a href="{release}/download/{d.file}"><Icon name="download" /><span><strong>{d.system}</strong><small>{d.note}</small></span></a>
              {/each}
            </div>
            <p class="muted note-end">The app isn't signed yet, so your system will warn you. On macOS: System Settings, Privacy & Security, Open Anyway.
              On Windows: More info, Run anyway. <a href={release}>All files and release notes</a></p>
          {:else}
            <p>The desktop apps of this development build ({VERSION}) are artifacts of {#if RUN_URL}<a href={RUN_URL}>its CI run</a>{:else}its CI run{/if};
              GitHub asks you to sign in to download them. <a href={release}>The latest release</a></p>
          {/if}
        {/if}
      </div>
    </div>
    <dl class="goggles">
      <div><dt>Goggles 3</dt><dd>Firmware {firmware.platforms.zv902.latest}. Don't update to 01.00.1700, it isn't supported yet.</dd></div>
      <div><dt>Goggles N3</dt><dd>Experimental. Firmware {n3Firmware}.</dd></div>
    </dl>
  </section>
</div>

<style>
  .home { --home-edge: #fff; --home-shadow: 0 1px 1px rgb(6 50 52 / 0.05), 0 3px 6px rgb(6 50 52 / 0.05), 0 18px 40px -12px rgb(6 50 52 / 0.18); --deep: #0c3b38;
    --contours: 0.3; padding-bottom: 56px; font-size: 16px; line-height: 1.55; }
  @media (prefers-color-scheme: dark) { :global(:root:not([data-theme="light"])) .home { --home-edge: #24383c; --deep: #0f2e2d; --contours: 0.34;
    --home-shadow: 0 1px 1px rgb(0 0 0 / 0.4), 0 4px 10px rgb(0 0 0 / 0.25), 0 24px 48px -12px rgb(0 0 0 / 0.55); } }
  :global(:root[data-theme="dark"]) .home { --home-edge: #24383c; --deep: #0f2e2d; --contours: 0.34;
    --home-shadow: 0 1px 1px rgb(0 0 0 / 0.4), 0 4px 10px rgb(0 0 0 / 0.25), 0 24px 48px -12px rgb(0 0 0 / 0.55); }
  /* as wide as the top bar */
  .wrap { max-width: 1280px; }
  [id] { scroll-margin-top: calc(var(--banners, 0px) + 20px); }
  h1 { font-size: clamp(40px, 5.9vw, 76px); line-height: 1.02; letter-spacing: -0.038em; font-weight: 720; }
  h1 span { color: var(--accent); }
  .home :global(h2) { font-size: clamp(30px, 3.5vw, 44px); line-height: 1.08; letter-spacing: -0.03em; font-weight: 700; }
  h3 { font-size: 17px; line-height: 1.35; font-weight: 660; letter-spacing: normal; }
  .home :global(.lead) { font-size: 18px; color: var(--muted); text-wrap: pretty; }
  .home .lead.strong { color: var(--ink); }
  /* flat buttons with an edge that presses in */
  .home :global(:is(.btn, button.primary)) { min-height: 48px; padding: 0 20px; gap: 9px; font-size: 16px; font-weight: 650; white-space: nowrap; box-shadow: inset 0 1px 0 var(--home-edge), 0 2px 0 var(--line-strong); }
  .home :global(:is(.btn, button.primary):active) { transform: translateY(2px); box-shadow: none; }
  .home :global(:is(.btn, button).primary) { background: var(--accent); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.28), 0 2px 0 color-mix(in srgb, var(--accent) 62%, #000); }
  .home :global(:is(.btn, button).primary:hover) { background: color-mix(in srgb, var(--accent) 88%, var(--ink)); filter: none; transform: none; }

  /* contour lines, as on the goggles' own background */
  .lines { position: relative; isolation: isolate; }
  .lines::before { content: ""; position: absolute; inset: 0; z-index: -1; background: var(--contour) center top / 1600px; opacity: var(--contours); pointer-events: none; }
  .fade::before { -webkit-mask-image: linear-gradient(#000 45%, transparent); mask-image: linear-gradient(#000 45%, transparent); }
  .hero { display: grid; grid-template-columns: minmax(0, 7.4fr) minmax(0, 4.6fr); gap: 32px 56px; align-items: end; padding-block: 72px 48px; }
  .start { display: grid; gap: 24px; }
  .start .muted { font-size: 15px; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; }

  .featured { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, 1fr); gap: 20px; margin-top: 28px; }
  .featured a { display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 18px; overflow: hidden; background: var(--surface); color: inherit; text-decoration: none;
    box-shadow: inset 0 1px 0 var(--home-edge), var(--home-shadow); transition: transform 0.2s, border-color 0.2s; }
  .featured a:hover { transform: translateY(-4px); border-color: var(--accent); }
  /* the two menus show whole rows; the photo fills what they leave */
  .top { aspect-ratio: 724 / 640; overflow: hidden; background: #0c1416; }
  .featured > :first-child .top { flex: 1 1 0; min-height: 0; aspect-ratio: auto; }
  .top img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: left top; }
  .top .center { object-position: center; }
  .about { display: grid; gap: 6px; padding: 20px 22px 24px; }
  .about strong { font-size: 20px; line-height: 1.35; letter-spacing: -0.015em; font-weight: 660; }

  .block { padding-top: 112px; }
  .two { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 40px 72px; align-items: start; }
  .side { display: grid; gap: 20px; }

  .deep { --surface: #124643; --surface-2: #17524e; --ink: #eef7f6; --muted: #a9cbc7; --line: #1f5551; --line-strong: #3a7771; --accent: #6fe0cf; --accent-ink: #062320; --accent-hover: #a4eee2;
    --home-edge: #2a6a65; --contours: 0.5; margin-top: 112px; background: var(--deep); color: var(--ink); color-scheme: dark; }
  .deep > .wrap { padding-block: 88px; }
  pre { margin: 0; overflow-x: auto; padding: 28px 30px; border: 1px solid var(--line); border-radius: 16px; background: #071d1c; color: #e2ecec; box-shadow: 0 24px 48px -12px rgb(0 0 0 / 0.45); font-size: 14.5px; line-height: 1.75; }
  pre span { color: #91a6a8; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 32px 56px; margin-top: 64px; }
  .facts p { margin-top: 6px; }

  dl { margin: 0; }
  dl > div { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 4px 24px; padding: 20px 0; border-top: 1px solid var(--line); }
  dl > div:last-child { border-bottom: 1px solid var(--line); }
  dt { font-weight: 660; }
  dd { margin: 0; color: var(--muted); }
  .goggles { margin-top: 36px; }

  .ways { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; margin-top: 36px; }
  .way { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; padding: 28px; border: 1px solid var(--line); border-radius: 18px; background: var(--surface); box-shadow: inset 0 1px 0 var(--home-edge), var(--home-shadow); }
  .way h3 { font-size: 22px; letter-spacing: -0.015em; }
  .way > :global(.primary) { margin-top: 4px; }
  .note-end { margin-top: auto; font-size: 14px; }
  .downloads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; width: 100%; }
  .downloads a { display: flex; align-items: center; gap: 12px; min-height: 60px; padding: 8px 14px; border: 1px solid var(--line-strong); border-radius: 10px; color: var(--ink); text-decoration: none; line-height: 1.3; }
  .downloads a:hover { border-color: var(--accent); color: var(--accent); }
  .downloads :global(svg) { flex: none; color: var(--accent); }
  .downloads strong { display: block; font-weight: 650; }
  small { color: var(--muted); font-size: 13px; }

  @media (max-width: 960px) {
    .hero, .two, .ways { grid-template-columns: minmax(0, 1fr); }
    .featured { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .featured > :first-child { grid-column: 1 / -1; }
    .featured > :first-child .top { flex: none; aspect-ratio: 812 / 400; }
    .block { padding-top: 80px; }
  }
  @media (max-width: 640px) {
    .hero { padding-block: 40px 32px; }
    .block { padding-top: 72px; }
    .featured, dl > div, .downloads { grid-template-columns: minmax(0, 1fr); }
    .top, .featured > :first-child .top { height: 220px; aspect-ratio: auto; }
    .way { padding: 22px 18px; }
    pre { padding: 20px 18px; font-size: 12px; }
    .home :global(.wide) { width: 100%; }
  }
</style>
