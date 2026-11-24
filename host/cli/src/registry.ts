// Command registry of `tg` (separate module so command files can register
// themselves without an import cycle).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface Args {
  cmd: string;
  pos: string[];
  flags: Map<string, string | true>;
  json: boolean;
}

export type Out = (human: string, data?: unknown) => void;

export interface Command {
  summary: string;
  usage: string;
  run: (a: Args, out: Out) => Promise<number> | number;
}

export const commands: Record<string, Command> = {};

export function register(name: string, c: Command) {
  commands[name] = c;
}
