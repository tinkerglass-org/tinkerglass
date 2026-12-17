#!/usr/bin/env node
// Entry for installed copies (node_modules): Node refuses to strip types there, so go through tsx.
import { register } from "tsx/esm/api";

register();
await import("../host/cli/src/main.ts");
