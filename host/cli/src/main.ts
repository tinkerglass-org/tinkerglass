// tg — tinkerglass CLI. Every command supports --json; exit code 0 = success.
// Commands live here (build, proto: build.ts, gen.ts, genproto.ts), commands.ts (device), web.ts
// (web) and devtest.ts (tests). Those for developing tinkerglass itself are `tg dev <command>`
// (registered as "dev <command>"); the old top-level names of the moved ones still work, unlisted.
import { Command as CommanderCommand, CommanderError } from "commander";
import { build, packMod } from "./build.ts";
import "./commands.ts";
import "./mod-attest.ts";
import "./devtest.ts";
import "./mod-fetch.ts";
import "./mod-proxy.ts";
import "./mod-proxy-admin.ts";
import "./ui.ts";
import { generateModProto, generateProto, generateProtoTs } from "./genproto.ts";
import { VALIDATORS_PATH, writeValidators } from "./genschema.ts";
import { alias, commands, DEV, MOD, register, ROOT, type Args, type Out } from "./registry.ts";
import "./web.ts";

function parseCommandArgs(cmd: string, argv: string[], json: boolean): Args {
  const flags = new Map<string, string | true>();
  const pos: string[] = [];
  const modRemovals: (string | true)[] = [];
  for (const a of argv) {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        const key = a.slice(2, eq), value = a.slice(eq + 1);
        flags.set(key, value);
        if (key === "remove") modRemovals.push(value);
      } else {
        flags.set(a.slice(2), true);
        if (a === "--remove") modRemovals.push(true);
      }
    } else if (a === "-f") flags.set("follow", true);
    else pos.push(a);
  }
  if (json) flags.set("json", true);
  return { cmd, pos, flags, modRemovals, json };
}

register(`${DEV}build`, {
  summary: "regenerate generated code, compile runtime, core and mods with the NDK; write out/tinkerglass-<version>.zip; --no-cache: compile everything without the object cache (release builds)",
  usage: "tg dev build [--only=<id,...>|--core-only] [--experimental] [--no-cache] [--out=<dir>]",
  run: async (a, out) => {
    const only = typeof a.flags.get("only") === "string" ? String(a.flags.get("only")).split(",") : undefined;
    const output = a.flags.get("out");
    if (output === true || output === "") throw new Error("--out needs a directory");
    if (typeof a.flags.get("core-only") === "string") throw new Error("--core-only takes no value");
    const r = await build(ROOT, { only, out: output, coreOnly: a.flags.has("core-only"), experimental: a.flags.has("experimental"), noCache: a.flags.has("no-cache"), log: a.json ? undefined : (s) => out(s) });
    for (const w of r.warnings) out(`warning: ${w}`);
    out(`${r.zip}: ${r.mods.length} module(s), ${r.files.length} files, ${(r.bytes / 1024).toFixed(0)} KB code`, { ok: true, ...r });
    return 0;
  },
});

register(`${DEV}pack`, {
  summary: "build a standalone mod release from an external directory and optional prebuilt panel",
  usage: "tg dev pack --dir=<mod checkout> [--panel=<built panel directory>]",
  run: async (a, out) => {
    const dir = a.flags.get("dir"), panel = a.flags.get("panel");
    if (typeof dir !== "string" || panel === true) throw new Error("use --dir=<mod checkout> and optionally --panel=<built panel directory>");
    const result = await packMod(ROOT, dir, panel, a.json ? undefined : (s) => out(s));
    for (const warning of result.warnings) if (!a.json) out(`warning: ${warning}`);
    out(result.zip, { ok: true, ...result });
    return 0;
  },
});

register(`${DEV}panel`, {
  summary: "build a standalone mod panel into a self-contained HTML directory",
  usage: "tg dev panel --dir=<mod checkout>",
  run: async (a, out) => {
    for (const flag of a.flags.keys())
      if (!["dir", "json"].includes(flag)) throw new Error(`unknown panel option --${flag}`);
    const dir = a.flags.get("dir");
    if (typeof dir !== "string" || !dir) throw new Error("--dir needs a mod checkout");
    const { buildPanel } = await import("./panel-build.ts");
    const panel = await buildPanel(ROOT, dir);
    out(panel, { ok: true, panel });
    return 0;
  },
});

register(`${DEV}proto`, {
  summary: "regenerate the control link protobuf code; --ts-only generates only the host TypeScript",
  usage: "tg dev proto [--ts-only]",
  run: async (a, out) => {
    for (const flag of a.flags.keys())
      if (!["ts-only", "json"].includes(flag)) throw new Error(`unknown proto option --${flag}`);
    const changed = a.flags.has("ts-only") ? generateProtoTs(ROOT) : generateProto(ROOT);
    out(changed.length ? changed.map((c) => `updated ${c}`).join("\n") : "up to date", { ok: true, changed });
    return 0;
  },
});

register(`${DEV}proto-mod`, {
  summary: "regenerate the protobuf code declared by a standalone mod",
  usage: "tg dev proto-mod --dir=<mod checkout>",
  run: (a, out) => {
    for (const flag of a.flags.keys())
      if (!["dir", "json"].includes(flag)) throw new Error(`unknown proto-mod option --${flag}`);
    const dir = a.flags.get("dir");
    if (typeof dir !== "string" || !dir) throw new Error("--dir needs a mod checkout");
    const changed = generateModProto(dir);
    out(changed.map((file) => `updated ${file}`).join("\n"), { ok: true, changed });
    return 0;
  },
});

register(`${DEV}schema`, {
  summary: "regenerate JSON Schema validators",
  usage: "tg dev schema",
  run: (a, out) => {
    for (const flag of a.flags.keys())
      if (flag !== "json") throw new Error(`unknown schema option --${flag}`);
    const changed = writeValidators(ROOT);
    out(changed ? `updated ${VALIDATORS_PATH}` : "up to date", { ok: true, changed });
    return 0;
  },
});

// moved under `tg dev`; the old names keep working (scripts, notes, habits) but are not listed
for (const c of ["build", "proto", "push", "shell", "open", "snap", "key"]) alias(c, `${DEV}${c}`);

const WIDTH = Math.min(Math.max(process.stdout.columns || 100, 60), 100);

/** Break text at spaces into lines of at most `width` characters. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function help(out: Out) {
  const lines = [
    "tg — tinkerglass CLI (Node >= 24). Add --json to any command for machine output.",
    "Device commands use the system adb; --serial=S picks a device.",
    "",
  ];
  const listed = Object.entries(commands).filter(([, c]) => !c.hidden);
  const list = (prefix: string) => {
    // the usage on a line of its own, its description below it, wrapped (never at the terminal's edge)
    for (const [n, c] of listed)
      if (prefix ? n.startsWith(prefix) : !n.startsWith(DEV) && !n.startsWith(MOD))
        lines.push(`  ${c.usage}`, ...wrap(c.summary, WIDTH - 6).map((l) => `      ${l}`));
  };
  list("");
  lines.push("", "Mod marketplace:");
  list(MOD);
  lines.push("", "Developing tinkerglass (build this tree, try it in RAM, drive the goggles, test):");
  list(DEV);
  out(lines.join("\n"), { ok: true, commands: Object.fromEntries(listed.map(([n, c]) => [n, c.usage])) });
}

function output(json: boolean): Out {
  return (human, data) => {
    if (json) process.stdout.write(JSON.stringify(data ?? { ok: true, message: human }) + "\n");
    else if (human) process.stdout.write(human + "\n");
  };
}

/** Commander's `usage()` is what follows the command path in the registered usage. */
function usageArgs(name: string, usage: string): string {
  const skip = new Set([...name.split(" "), "dev", "mod"]);
  const words = usage.split(" ").slice(1);
  while (words.length && skip.has(words[0])) words.shift();
  return words.join(" ");
}

function installAction(node: CommanderCommand, name: string, literal: string[], setExitCode: (code: number) => void) {
  const c = commands[name];
  if (!c) return;
  node.description(c.summary).usage(usageArgs(name, c.usage));
  node.allowExcessArguments();
  node.action(async function (this: CommanderCommand) {
    const json = this.optsWithGlobals().json === true;
    const a = parseCommandArgs(name, this.args, json);
    a.pos.push(...literal);
    const out = output(json);
    try {
      const code = await c.run(a, out);
      setExitCode(code);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out(`error: ${msg}`, { ok: false, error: msg });
      setExitCode(1);
    }
  });
}

/** Every command name and each of its leading parts: "mod proxy yank add" → "mod", "mod proxy", … */
function commandPaths(): Set<string> {
  const paths = new Set(["help", "dev", "mod"]);
  for (const name of Object.keys(commands)) {
    const parts = name.split(" ");
    for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join(" "));
  }
  return paths;
}

/**
 * Move the command name in front of any options so Commander routes `tg --serial=S status` and
 * `tg dev --serial=S shell` like `tg status --serial=S`.
 */
function splitCommandPath(argv: string[], tail: string[]): { path: string[]; rest: string[]; literal: string[] } {
  const known = commandPaths();
  const path: string[] = [];
  const rest: string[] = [];
  let routing = true;
  for (const a of argv) {
    if (routing && !a.startsWith("-") && known.has([...path, a].join(" "))) path.push(a);
    else {
      rest.push(a);
      if (!a.startsWith("-")) routing = false;
    }
  }
  // `tg -- status` and `tg dev -- shell` still name the command; the rest after `--` stays literal
  let used = 0;
  while (routing && used < tail.length && !tail[used].startsWith("-") && known.has([...path, tail[used]].join(" "))) path.push(tail[used++]);
  return { path, rest, literal: tail.slice(used) };
}

function createProgram(argv: string[], literal: string[], setExitCode: (code: number) => void): CommanderCommand {
  const json = argv.some((arg) => arg === "--json" || arg.startsWith("--json="));
  let jsonHelpWritten = false;
  const program = new CommanderCommand()
    .name("tg")
    .description("tinkerglass CLI")
    .allowUnknownOption()
    .option("--json", "write machine-readable output")
    .configureOutput({
      writeOut: (text) => {
        if (json) {
          if (!jsonHelpWritten) {
            jsonHelpWritten = true;
            help(output(true));
          }
        } else process.stdout.write(text);
      },
      outputError: () => {},
    })
    .exitOverride();
  const paths = new Map<string, CommanderCommand>([["", program]]);
  const getPath = (name: string, hidden = false): CommanderCommand => {
    let parent = program;
    let path = "";
    const parts = name.split(" ");
    for (const [i, part] of parts.entries()) {
      path = path ? `${path} ${part}` : part;
      let node = paths.get(path);
      if (!node) {
        node = parent.command(part, { hidden: hidden && i === parts.length - 1 }).allowUnknownOption();
        paths.set(path, node);
      }
      parent = node;
    }
    return parent;
  };

  for (const name of Object.keys(commands)) installAction(getPath(name, commands[name].hidden), name, literal, setExitCode);
  const showHelp = function (this: CommanderCommand) {
    help(output(this.optsWithGlobals().json === true));
  };
  getPath("help").description("list all commands").allowExcessArguments().action(showHelp);
  const fallback = function (this: CommanderCommand, name: string) {
    const json = this.optsWithGlobals().json === true;
    const [unknown, topic] = this.args.filter((arg) => !arg.startsWith("-"));
    // a group with an action loses Commander's implicit `help <command>`
    if (unknown === "help" && this.commands.length) {
      const target = topic === undefined ? this : this.commands.find((c) => c.name() === topic);
      if (target) {
        target.help();
        return;
      }
      const missing = name ? `${name} ${topic}` : topic;
      output(json)(`unknown command: ${missing} (see ./tg help)`, { ok: false, error: `unknown command ${missing}` });
      setExitCode(2);
      return;
    }
    if (!unknown) {
      help(output(json));
      return;
    }
    const fullName = name ? `${name} ${unknown}` : unknown;
    output(json)(`unknown command: ${fullName} (see ./tg help)`, {
      ok: false, error: `unknown command ${fullName}`,
    });
    setExitCode(2);
  };
  program.allowExcessArguments().action(function (this: CommanderCommand) {
    fallback.call(this, "");
  });
  const descriptions: Record<string, string> = { dev: "develop tinkerglass", mod: "mod marketplace commands" };
  for (const name of [...Object.keys(descriptions), ...paths.keys()]) {
    if (!name || name === "help" || commands[name]) continue;
    const group = getPath(name);
    if (descriptions[name]) group.description(descriptions[name]);
    group.allowExcessArguments().action(function (this: CommanderCommand) {
      fallback.call(this, name);
    });
  }

  return program;
}

export async function main(argv: string[]): Promise<number> {
  let exitCode = 0;
  // what follows `--` reaches the handler untouched; Commander never sees it (it would act on --help there)
  const separator = argv.indexOf("--");
  const head = separator < 0 ? argv : argv.slice(0, separator);
  const { path, rest, literal } = splitCommandPath(head, separator < 0 ? [] : argv.slice(separator + 1));
  const program = createProgram(head, literal, (code) => { exitCode = code; });
  try {
    await program.parseAsync([...path, ...rest], { from: "user" });
    return exitCode;
  } catch (e) {
    if (e instanceof CommanderError && (e.code === "commander.helpDisplayed" || (e.code === "commander.help" && e.exitCode === 0))) return 0;
    const msg = e instanceof Error ? e.message : String(e);
    const json = head.some((arg) => arg === "--json" || arg.startsWith("--json="));
    const out = output(json);
    if (e instanceof CommanderError && e.code === "commander.unknownCommand") {
      const unknown = [...path, msg.match(/unknown command ['"]([^'"]+)['"]/)?.[1] ?? msg].join(" ");
      out(`unknown command: ${unknown} (see ./tg help)`, { ok: false, error: `unknown command ${unknown}` });
      return 2;
    }
    out(`error: ${msg}`, { ok: false, error: msg });
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code));
