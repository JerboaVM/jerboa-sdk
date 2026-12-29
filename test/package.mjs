#!/usr/bin/env node
// The SDK as whoever installs it has it: the package that pack.mjs makes, in a
// project of its own, with TypeScript.
//   node test/run.mjs MIRROR test/package.mjs [clients]
// and with `clients`, the usual clients of databases against its machines.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const clients = process.argv[2] === "clients";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-package-"));
const project = path.join(dir, "project");
const node = (...args) => execFileSync(process.execPath, args, { cwd: project, stdio: "inherit" });
// npm is a script for a shell in Windows. What runs it says where its own is.
const npm = (...args) => execFileSync("npm", [...args, "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: project, stdio: "inherit", shell: process.platform === "win32" });
const step = (what, work) => {
  const began = performance.now();
  try {
    work();
  } catch {
    console.log(`FAIL  ${what}: see above`);
    process.exit(1);
  }
  console.log(`ok    ${what} ${((performance.now() - began) / 1000).toFixed(1)} s`);
};

execFileSync(process.execPath, [path.join(root, "scripts/pack.mjs"), dir], { stdio: "inherit" });
const [file] = fs.readdirSync(dir).filter((name) => name.endsWith(".tgz"));
fs.cpSync(path.join(import.meta.dirname, "clients"), project, { recursive: true, filter: (from) => !/node_modules|generated/.test(path.basename(from)) });
if (clients) step("the clients are installed", () => npm("ci"));
else {
  // Only TypeScript, at the versions of the lock file.
  const about = path.join(project, "package.json");
  const { dependencies, ...rest } = JSON.parse(fs.readFileSync(about, "utf8"));
  fs.rmSync(path.join(project, "package-lock.json"));
  fs.writeFileSync(about, JSON.stringify({ ...rest, dependencies: { typescript: dependencies.typescript, "@types/node": dependencies["@types/node"] } }));
}
step("the package is installed", () => npm("install", "--no-save", path.join(dir, file)));
step("its types", () => node("node_modules/typescript/bin/tsc", "-p", "."));

fs.writeFileSync(
  path.join(project, "main.mjs"),
  `import { JerboaError, run } from "@jerboa/sdk";
await using vm = await run("redis", { ports: [6379] });
const { bootMs, state } = vm;
const error = await run("redis").catch((error) => error);
if (state !== "running" || !(error instanceof JerboaError)) throw error;
console.log("      it served in " + bootMs + " ms");
`,
);
const preload = pathToFileURL(path.join(import.meta.dirname, "preload.mjs")).href;
step("a program that uses it", () => node("--import", preload, "main.mjs"));
if (clients) {
  step("the client of Prisma", () => node("node_modules/prisma/build/index.js", "generate"));
  step("the clients", () => node("--import", preload, "clients.mjs"));
}
// What is installed is what the repository has.
const installed = path.join(project, "node_modules/@jerboa/sdk");
for (const name of fs.readdirSync(path.join(root, "src"))) assert.ok(fs.readFileSync(path.join(root, "src", name)).equals(fs.readFileSync(path.join(installed, "src", name))), name);
