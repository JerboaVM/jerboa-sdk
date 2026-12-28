#!/usr/bin/env node
// Runs a test file of the SDK as CI does, here or there:
//
//   node run.mjs MIRROR FILE [ARGUMENT]...
//
// against the copy of the registry in MIRROR (mirror.mjs fetch), with no
// download left from before. NODE_V8_COVERAGE keeps its coverage.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import { serve } from "./mirror.mjs";

const [dir, file, ...rest] = process.argv.slice(2);
if (!file || !fs.existsSync(dir)) {
  console.error("usage: run.mjs MIRROR FILE [ARGUMENT]...   (mirror.mjs fetch MIRROR makes it)");
  process.exit(2);
}
const mirror = await serve(path.resolve(dir));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-home-"));
// On Windows Node only takes a URL here, and Bun only a path.
const preload = path.join(import.meta.dirname, "preload.mjs");
const child = spawn(process.execPath, ["--import", process.versions.bun ? preload : pathToFileURL(preload).href, file, ...rest], {
  stdio: "inherit",
  env: { ...process.env, JERBOA_MIRROR: mirror.url, HOME: home, USERPROFILE: home },
});
child.on("exit", (code, signal) => {
  mirror.close();
  fs.rmSync(home, { recursive: true, force: true });
  if (signal) console.error(`it ended by ${signal}`);
  process.exitCode = code ?? 1;
});
