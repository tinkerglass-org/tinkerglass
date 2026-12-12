// tg — tinkerglass CLI. Every command supports --json; exit code 0 = success.
// Commands live here (build, proto: build.ts, gen.ts, genproto.ts), commands.ts (device), web.ts
// (web) and devtest.ts (tests). Those for developing tinkerglass itself are `tg dev <command>`
// (registered as "dev <command>"); the old top-level names of the moved ones still work, unlisted.
import { Command as CommanderCommand, CommanderError } from "commander";
import { build } from "./build.ts";
import "./commands.ts";
import "./devtest.ts";
import "./mod-proxy.ts";
import "./mod-proxy-admin.ts";
import "./ui.ts";
import { generateModProto, generateProto, generateProtoTs } from "./genproto.ts";
import { VALIDATORS_PATH, writeValidators } from "./genschema.ts";
import { alias, commands, DEV, MOD, register, ROOT, type Args, type Out } from "./registry.ts";
import "./web.ts";

function parseCommandArgs(cmd: string, argv: string[], json: boolean, positionalOnlyAt = argv.length): Args {
  const flags = new Map<string, string | true>();
  const pos: string[] = [];
  for (const [i, a] of argv.entries()) {
    if (i >= positionalOnlyAt) { pos.push(a); continue; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else flags.set(a.slice(2), true);
    } else if (a === "-f") flags.set("follow", true);
    else pos.push(a);
  }
  if (json) flags.set("json", true);
  return { cmd, pos, flags, json };
}

register(`${DEV}build`, {
  summary: "regenerate generated code, compile runtime, core and mods with the NDK; write out/tinkerglass-<version>.zip; --no-cache: compile everything without the object cache (release builds)",
  usage: "tg dev build [--only=<id,...>] [--experimental] [--no-cache]",
  run: async (a, out) => {
    const only = typeof a.flags.get("only") === "string" ? String(a.flags.get("only")).split(",") : undefined;
    const r = await build(ROOT, { only, experimental: a.flags.has("experimental"), noCache: a.flags.has("no-cache"), log: a.json ? undefined : (s) => out(s) });
    for (const w of r.warnings) out(`warning: ${w}`);
    out(`${r.zip}: ${r.mods.length} module(s), ${r.files.length} files, ${(r.bytes / 1024).toFixed(0)} KB code`, { ok: true, ...r });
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
  const list = (dev: boolean) => {
    // the usage on a line of its own, its description below it, wrapped (never at the terminal's edge)
    for (const [n, c] of listed) if (n.startsWith(DEV) === dev) lines.push(`  ${c.usage}`, ...wrap(c.summary, WIDTH - 6).map((l) => `      ${l}`));
  };
  list(false);
  lines.push("", "Developing tinkerglass (build this tree, try it in RAM, drive the goggles, test):");
  list(true);
  out(lines.join("\n"), { ok: true, commands: Object.fromEntries(listed.map(([n, c]) => [n, c.usage])) });
}

function output(json: boolean): Out {
  return (human, data) => {
    if (json) process.stdout.write(JSON.stringify(data ?? { ok: true, message: human }) + "\n");
    else if (human) process.stdout.write(human + "\n");
  };
}

function installAction(node: CommanderCommand, name: string, argv: string[], setExitCode: (code: number) => void) {
  const c = commands[name];
  if (!c) return;
  node.description(c.summary);
  node.allowExcessArguments();
  node.action(async function (this: CommanderCommand) {
    const json = this.optsWithGlobals().json === true;
    const separator = argv.indexOf("--");
    const literalCount = separator < 0 ? 0 : argv.length - separator - 1;
    const a = parseCommandArgs(name, this.args, json, this.args.length - literalCount);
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

function createProgram(argv: string[], setExitCode: (code: number) => void): CommanderCommand {
  const json = argv.some((arg) => arg === "--json" || arg.startsWith("--json="));
  let jsonHelpWritten = false;
  const program = new CommanderCommand()
    .name("tg")
    .description("tinkerglass CLI")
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
  const getPath = (name: string): CommanderCommand => {
    let parent = program;
    let path = "";
    for (const part of name.split(" ")) {
      path = path ? `${path} ${part}` : part;
      let node = paths.get(path);
      if (!node) {
        node = parent.command(part).allowUnknownOption();
        paths.set(path, node);
      }
      parent = node;
    }
    return parent;
  };

  for (const name of Object.keys(commands)) installAction(getPath(name), name, argv, setExitCode);
  const showHelp = function (this: CommanderCommand) {
    help(output(this.optsWithGlobals().json === true));
  };
  getPath("help").description("list all commands").action(showHelp);
  const fallback = function (this: CommanderCommand, name: string) {
    const json = this.optsWithGlobals().json === true;
    const unknown = this.args.find((arg) => !arg.startsWith("-"));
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
  for (const [name, description] of [["dev", "develop tinkerglass"], ["mod", "mod marketplace commands"]]) {
    const group = getPath(name);
    if (!commands[name]) {
      group.description(description).allowExcessArguments().action(function (this: CommanderCommand) {
        fallback.call(this, name);
      });
    }
  }

  return program;
}

export async function main(argv: string[]): Promise<number> {
  let exitCode = 0;
  const program = createProgram(argv, (code) => { exitCode = code; });
  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode;
  } catch (e) {
    if (e instanceof CommanderError && e.code === "commander.helpDisplayed") return 0;
    const msg = e instanceof Error ? e.message : String(e);
    const json = argv.some((arg) => arg === "--json" || arg.startsWith("--json="));
    const out = output(json);
    if (e instanceof CommanderError && e.code === "commander.unknownCommand") {
      const unknown = msg.match(/unknown command ['"]([^'"]+)['"]/)?.[1] ?? msg;
      out(`unknown command: ${unknown} (see ./tg help)`, { ok: false, error: `unknown command ${unknown}` });
      return 2;
    }
    out(`error: ${msg}`, { ok: false, error: msg });
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code));
