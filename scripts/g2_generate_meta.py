#!/usr/bin/env python3
"""Generate settings, menu and manifests from a TG bundle.json.

These three files are normally produced by the host CLI's makePlan()
(host/core/src/plan.ts lines 204-218) but are missing when we
manually extract a build zip for G2 deployment.

Usage:
    python3 g2_generate_meta.py <bundle.json> <version_dir>

Creates:
    <version_dir>/settings          — settings schema (console_key, etc.)
    <version_dir>/menu              — menu entries
    <version_dir>/manifests/*.json  — per-mod manifest files
"""
import json, os, sys

CORE_IDS = {"core.display", "core.hub", "core.link", "core.menu", "core.settings"}

def is_core(mod_id):
    return mod_id.startswith("core.")


def clean(v):
    return str(v).replace("\t", " ").replace("\r", " ").replace("\n", " ")


def settings_text(mods):
    lines = ["tinkerglass-settings\t1"]
    for m in mods:
        mf = m["manifest"] if isinstance(m["manifest"], dict) else json.loads(m["manifest"])
        mid = mf.get("id", "")
        name = mf.get("name", "")
        config = mf.get("config", {})
        home = mf.get("home")
        menu_entries = mf.get("menu", [])

        entries = []
        if not is_core(mid):
            for i, e in enumerate(menu_entries):
                if e.get("kind") != "hidden":
                    entries.append((e, i))
            entries.sort(key=lambda x: x[0].get("priority", 500))

        if not config and not home and not entries:
            continue

        lines.append("\t".join(["mod", mid, clean(name)]))

        if home:
            entry = next((e for e in menu_entries if e.get("kind") != "hidden"), None)
            label = clean(entry.get("label", name) if entry else name)
            order = str(home.get("order", 25))
            glyph = home.get("glyph", "")
            status = home.get("status", "")
            idle = home.get("idle", "")
            hint = home.get("hint", "")
            lines.append("\t".join(["home", mid, order, glyph, status, label, idle, hint]))
            if home.get("card"):
                lines.append("\t".join(["card", mid]))
            if home.get("footer"):
                lines.append("\t".join(["footer", mid, home["footer"]]))
            if home.get("pills"):
                lines.append("\t".join(["pills", mid, "|".join(home["pills"])]))
            for log in home.get("logs", []):
                lines.append("\t".join(["log", mid, log.get("label", ""), log.get("file", "")]))
            page = mf.get("page")
            if page and page.get("status"):
                lines.append("\t".join(["page", mid, clean(page.get("idle", "")), clean(page.get("hint", ""))]))

        for e, i in entries:
            page_label = e.get("page_label", e.get("label", ""))
            lines.append("\t".join(["open", mid, f"{mid}.{i}", clean(page_label)]))

        for k, f in config.items():
            ftype = f.get("type", "bool")
            if ftype == "bool":
                default = "1" if f.get("default") else "0"
                lines.append("\t".join(["bool", mid, k, default, f.get("label", k)]))
            elif ftype == "enum":
                options = "|".join(str(o) for o in f.get("options", []))
                lines.append("\t".join(["enum", mid, k, str(f.get("default", "")), f.get("label", k), options]))
            elif ftype == "string":
                lines.append("\t".join(["string", mid, k, clean(f.get("default", "")), clean(f.get("label", k))]))
            else:
                mn = f.get("min", 0)
                mx = f.get("max", 100)
                step = f.get("step", 1)
                parts = [str(mn), str(mx), str(step)]
                if f.get("unit"):
                    parts.append(f["unit"])
                lines.append("\t".join(["int", mid, k, str(f.get("default", 0)), f.get("label", k), "|".join(parts)]))

            if f.get("live"):
                lines.append("\t".join(["live", mid, k]))
            if f.get("secret"):
                lines.append("\t".join(["secret", mid, k]))
            for ref, want in f.get("when", {}).items():
                if isinstance(want, list):
                    vals = "|".join("1" if v is True else "0" if v is False else str(v) for v in want)
                elif isinstance(want, bool):
                    vals = "1" if want else "0"
                else:
                    vals = str(want)
                lines.append("\t".join(["when", mid, k, ref, vals]))

    return "\n".join(lines) + "\n"


def menu_text(mods):
    lines = ["tinkerglass-menu\t1"]
    for m in mods:
        mf = m["manifest"] if isinstance(m["manifest"], dict) else json.loads(m["manifest"])
        mid = mf.get("id", "")
        for i, e in enumerate(mf.get("menu", [])):
            kind = e.get("kind", "page")
            label = clean(e.get("label", mid))
            page_label = clean(e.get("page_label", label))
            icon = e.get("icon", "")
            lines.append("\t".join(["entry", mid, f"{mid}.{i}", kind, label, page_label, icon]))
    return "\n".join(lines) + "\n"


def main():
    if len(sys.argv) < 3:
        print(f"Usage: {sys.argv[0]} <bundle.json> <version_dir>", file=sys.stderr)
        sys.exit(1)

    bundle_path = sys.argv[1]
    version_dir = sys.argv[2]

    with open(bundle_path) as f:
        bundle = json.load(f)

    mods = bundle.get("mods", [])

    # Generate settings
    settings = settings_text(mods)
    settings_path = os.path.join(version_dir, "settings")
    with open(settings_path, "w") as f:
        f.write(settings)
    print(f"wrote {settings_path} ({len(settings)} bytes, {settings.count(chr(10))} lines)")

    # Generate menu
    menu = menu_text(mods)
    menu_path = os.path.join(version_dir, "menu")
    with open(menu_path, "w") as f:
        f.write(menu)
    print(f"wrote {menu_path} ({len(menu)} bytes)")

    # Generate manifests
    manifests_dir = os.path.join(version_dir, "manifests")
    os.makedirs(manifests_dir, exist_ok=True)
    for m in mods:
        mf = m["manifest"] if isinstance(m["manifest"], dict) else json.loads(m["manifest"])
        mid = mf.get("id", "unknown")
        mf_path = os.path.join(manifests_dir, f"{mid}.json")
        with open(mf_path, "w") as f:
            json.dump(mf, f)
        print(f"wrote {mf_path}")

    print(f"\nDone: {len(mods)} manifests, settings, menu")


if __name__ == "__main__":
    main()
