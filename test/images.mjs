#!/usr/bin/env node
// Runs images of the registry on the wasm kernel through the tests of their
// own repository (scripts/test.sh there says what each part is):
//
//   node test/images.mjs [-j N] [--logs DIR] [--shard I/N] JERBOA-IMAGES [NAME[:TAG]]...
//
//   use     the image serves and does its work
//   data    what it wrote is there after its power is cut
//   env     the settings of the environment, and the secrets not in the output
//   refused the values its settings do not take, told before it starts
//   output  no crash or missing system call in what it printed
//
// Every version of every image if none is named; --shard 2/6 takes the second
// of six parts of them. Images that are only a base for programs have nothing
// to serve, and are listed as such.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

import { run } from "../src/index.mjs";

const argv = process.argv.slice(2);
let jobs = 3;
let shard = [1, 1];
let logs = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-check-"));
while (argv[0]?.startsWith("-")) {
  const flag = argv.shift();
  if (flag === "-j") jobs = Number(argv.shift());
  else if (flag === "--shard") shard = argv.shift().split("/").map(Number);
  else if (flag === "--logs") logs = path.resolve(argv.shift());
  else throw new Error(`${flag} is not an option`);
}
const repo = path.resolve(argv.shift());
const versions = (name) =>
  execFileSync("bash", ["-c", '. "$1"; [ "${BASE_IMAGE:-0}" = 1 ] && echo base || echo $VERSIONS', "-", path.join(repo, "images", name, "image.env")], { encoding: "utf8" })
    .trim()
    .split(" ");
const every = () =>
  fs.readdirSync(path.join(repo, "images")).flatMap((name) => {
    const all = versions(name);
    if (all[0] !== "base") return all.map((version) => `${name}:${version}`);
    console.log(`--   ${name}: a base for programs, with nothing to serve`);
    return [];
  });
const names = (argv.length ? argv : every()).filter((_, i) => i % shard[1] === shard[0] - 1);
if (!names.length) throw new Error("no image to test");
fs.mkdirSync(logs, { recursive: true });

// The tests read the console with `jerboa logs`.
const bin = path.join(logs, "bin");
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, "jerboa"), '#!/bin/sh\n[ "$1" = logs ] && exec cat "$CONSOLE"\necho "not here: jerboa $*" >&2\nexit 1\n', {
  mode: 0o755,
});

const CRASH =
  /signal (4|6|7|8|11) received|kernel panic|page fault in kernel|fork failed|popen failure|unimplemented (syscall|system call)|core dump/;
const settings = `. "$DIR/image.env"
printf '%s\\n' "$VERSIONS" "$PORTS" "\${DATA:-}" "\${FLUSH_WAIT:-15}"
. scripts/checks.sh; VERSION=x; . "$DIR/check.sh"
declare -F env_exercise >/dev/null && echo yes || echo
declare -F env_ready >/dev/null && echo env_ready || echo ready
declare -F env_again >/dev/null && echo yes || echo
echo "\${ENV_SECRETS:-}"
echo "\${ENV_PORTS:-$PORTS}"
for kv in \${ENV[@]+"\${ENV[@]}"}; do printf 'ENV\\0%s\\0' "$kv"; done
for kv in \${ENV_AGAIN[@]+"\${ENV_AGAIN[@]}"}; do printf 'AGAIN\\0%s\\0' "$kv"; done
for kv in \${ENV_REFUSED[@]+"\${ENV_REFUSED[@]}"}; do printf 'REFUSED\\0%s\\0' "$kv"; done`;

async function check(arg) {
  const [name, asked] = arg.split(":");
  const dir = path.join(repo, "images", name);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), `jerboa-${name}-`));
  const file = path.join(logs, `${name}-${asked ?? "first"}.log`);
  fs.writeFileSync(file, "");
  const note = (text) => fs.appendFileSync(file, text);
  const base = { ...process.env, DIR: dir, STATE: state, vm: name, PATH: `${bin}:${process.env.PATH}` };
  const text = execFileSync("bash", ["-c", settings], { cwd: repo, env: base, encoding: "utf8" });
  const [versions, ports, data, wait, hasEnv, envReady, hasAgain, secrets, envPorts, ...rest] = text.split("\n");
  const pairs = rest.join("\n").split("\0");
  const vars = { ENV: {}, AGAIN: {} };
  const refused = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const at = pairs[i + 1].indexOf("=");
    if (pairs[i] === "REFUSED") refused.push([pairs[i + 1].slice(0, at), pairs[i + 1].slice(at + 1)]);
    else vars[pairs[i]][pairs[i + 1].slice(0, at)] = pairs[i + 1].slice(at + 1);
  }
  const VERSION = asked ?? versions.split(" ")[0];
  const result = { name, version: VERSION };

  let vm;
  let env = base;
  let boots = 0;
  const boot = async (options = {}, ready = "ready") => {
    const console = path.join(state, `console-${++boots}`);
    fs.writeFileSync(console, "");
    const onlog = (text) => (note(text), fs.appendFileSync(console, text));
    const began = performance.now();
    options = { ports: ports.split(" "), ...options };
    vm = await run(`jerboa/${name}:${VERSION}`, { onlog, ...options });
    env = { ...base, VERSION, CONSOLE: console };
    for (const p of options.ports) env[`ADDR_${p.split("/")[0]}`] = vm.address(p);
    result.served ??= performance.now() - began;
    for (;;) {
      try {
        await shell(ready, true);
        break;
      } catch (error) {
        if (performance.now() - began > 120_000) throw new Error(`not ready after 120 s: ${error.message}`);
        await Promise.race([new Promise((resolve) => setTimeout(resolve, 200)), vm.exited.then((r) => { throw new Error(`it ended with status ${r.code}`); })]);
      }
    }
    result.ready ??= performance.now() - began;
    // What it prints once it is up, which the tests may read.
    await new Promise((resolve) => setTimeout(resolve, 1000));
  };
  const shell = (fn, quiet) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", `set -euo pipefail; . scripts/checks.sh; . "$DIR/check.sh"; ${fn}`], {
        cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000,
      });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (out += d));
      child.on("close", (code) => {
        if (!quiet) note(`--- ${fn}: ${code}\n${out}`);
        code ? reject(new Error(`${fn}: ${out.trim().slice(-400) || `status ${code}`}`)) : resolve();
      });
    });
  const part = async (key, fn) => {
    note(`=== ${key}\n`);
    try {
      await fn();
      result[key] = "ok";
    } catch (error) {
      result[key] = error.message.replace(/\s+/g, " ").slice(0, 400);
      note(`--- failed: ${error.stack}\n`);
    }
    await vm?.kill();
    vm = undefined;
  };

  await part("use", async () => {
    await boot();
    await shell("exercise");
    const { code, error } = await vm.stop();
    vm = undefined;
    if (error || code === 137) throw new Error(`it did not stop: ${error ?? "it had to be killed"}`);
  });
  if (data)
    await part("data", async () => {
      const folder = path.join(state, "data"); // where, the SDK knows
      await boot({ data: folder });
      await shell("write_data");
      await new Promise((resolve) => setTimeout(resolve, Number(wait) * 1000));
      await vm.kill();
      await boot({ data: folder });
      await shell("read_data");
    });
  if (hasEnv)
    await part("env", async () => {
      const keep = { ports: envPorts.split(" "), ...(data ? { data: { [data]: path.join(state, "env") } } : {}) };
      await boot({ ...keep, env: vars.ENV }, envReady);
      await shell("env_exercise");
      const hidden = () => {
        for (const key of secrets.split(" ").filter(Boolean))
          for (const value of [vars.ENV[key], vars.AGAIN[key]])
            if (value && vm.logs.includes(value)) throw new Error(`the output shows ${key}`);
      };
      hidden();
      if (!hasAgain) return;
      await vm.stop();
      await boot({ ...keep, env: vars.AGAIN }, envReady);
      await shell("env_again");
      hidden();
    });
  if (refused.length)
    await part("refused", async () => {
      for (const [key, value] of refused) {
        const error = await boot({ env: { [key]: value } }).then(
          () => undefined,
          (e) => e,
        );
        if (error?.code !== "ENV_INVALID") throw new Error(`${key}: a value it does not take gave ${error?.code ?? "no error"}: ${error?.message}`);
        if (!error.message.includes(key) || error.message.includes(value)) throw new Error(`the error of ${key} does not name it, or shows its value`);
      }
    });
  fs.rmSync(state, { recursive: true, force: true });

  const allow = ["console-allow", "console-allow.arm64"]
    .map((f) => path.join(dir, f))
    .filter(fs.existsSync)
    .flatMap((f) => fs.readFileSync(f, "utf8").split("\n"))
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => new RegExp(l));
  const crash = fs.readFileSync(file, "utf8").split("\n").find((l) => CRASH.test(l) && !allow.some((a) => a.test(l)));
  result.output = crash ? crash.slice(0, 200) : "ok";
  return result;
}

const PARTS = ["use", "data", "env", "refused", "output"];
const queue = [...names];
const results = [];
const seconds = (ms) => (ms === undefined ? "-" : `${(ms / 1000).toFixed(1)} s`);
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) {
      const name = queue.shift();
      const r = await check(name).catch((error) => ({ name, use: `the check itself: ${error.message}` }));
      results.push(r);
      const parts = PARTS.filter((k) => r[k]);
      const good = parts.every((k) => r[k] === "ok");
      console.log(`${good ? "ok  " : "FAIL"} ${name} ${r.version} served ${seconds(r.served)} ready ${seconds(r.ready)}: ${parts.map((k) => (r[k] === "ok" ? k : `${k.toUpperCase()}[${r[k]}]`)).join(" ")}`);
    }
  }),
);
fs.writeFileSync(path.join(logs, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => PARTS.some((k) => r[k] && r[k] !== "ok")).length;
console.log(`${results.length - failed} passed, ${failed} failed; output in ${logs}`);
process.exit(failed ? 1 : 0);
