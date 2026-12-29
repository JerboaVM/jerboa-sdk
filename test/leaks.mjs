#!/usr/bin/env node
// Opens and closes machines for a while and looks at what stays:
//   node test/run.mjs MIRROR test/leaks.mjs [MINUTES]
// Descriptors, threads and handles have to be the same as after the first
// ones. Memory moves by itself, so it is that it does not keep growing.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";

import { Network, list, run } from "../src/index.mjs";

const minutes = Number(process.argv[2] ?? 1);
const WARM = 15;
const MIB = 2 ** 20;
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");
const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-leaks-")), "data");
const linux = process.platform === "linux";

async function look() {
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const handles = {};
  for (const kind of process.getActiveResourcesInfo()) if (kind !== "Timeout") handles[kind] = (handles[kind] ?? 0) + 1;
  return {
    files: process.platform === "win32" ? 0 : fs.readdirSync(linux ? "/proc/self/fd" : "/dev/fd").length,
    threads: linux ? Number(/Threads:\s+(\d+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]) : 0,
    handles: JSON.stringify(handles),
    timers: process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length,
    rss: process.memoryUsage().rss / MIB,
    heap: process.memoryUsage().heapUsed / MIB,
  };
}

/** Two machines that use all there is, and one that cannot start. */
async function round(n) {
  const network = new Network();
  const [cache, dns] = await Promise.all([
    run("redis", { network, name: "cache", ports: [6379], data: { "/data": folder } }),
    run("coredns", { network, ports: ["53/udp", 8080], outbound: true, files: { "/etc/coredns/Corefile": ".:53 {\n  whoami\n}\n.:8080 {\n  whoami\n}\n" } }),
    run("nginx", { network, ports: [80], files: { "/etc/nginx/conf/nginx.conf": "nonsense" } }).then(
      () => Promise.reject(new Error("nonsense started")),
      (error) => error.code === "SERVICE_EXITED" || Promise.reject(error),
    ),
  ]);
  // A client that is still there when the machine goes.
  const client = net.connect(cache.port, cache.host).on("error", () => {});
  client.write("PING\r\n");
  await new Promise((resolve) => client.once("data", resolve));
  const gone = new Promise((resolve) => client.once("close", resolve));
  await Promise.all(n % 2 ? [cache.stop(), dns.stop()] : [cache.kill(), dns.kill()]);
  client.destroy();
  await gone;
  if (list().length) throw new Error("a machine is still listed");
}

const seen = [];
const until = Date.now() + minutes * 60_000;
let n = 0;
let first;
while (n < 2 * WARM || Date.now() < until) {
  await round(++n);
  if (n < WARM) continue;
  const now = await look();
  first ??= now;
  seen.push(now);
  if (n % 50 === 0) console.log(`      ${n}: ${now.files} files, ${now.threads} threads, ${now.rss.toFixed(0)} MiB, of JavaScript ${now.heap.toFixed(1)}`);
}
const last = seen.at(-1);
const wrong = [];
for (const key of ["files", "threads", "timers"]) if (last[key] > first[key]) wrong.push(`${key}: ${first[key]} at first, ${last[key]} now`);
if (last.handles !== first.handles) wrong.push(`handles: ${first.handles} at first, ${last.handles} now`);
// The first quarter is still warming up: what counts is the second one
// against the last, by what each has most of the time. A short run is all
// warming up, which for the memory takes some 200 rounds and 100 MiB.
const quarter = seen.length >> 2;
const middle = (part) => part.sort((a, b) => a - b)[part.length >> 1];
for (const [key, room] of [["rss", n < 1000 ? 128 : 64], ["heap", 4]]) {
  const values = seen.map((s) => s[key]);
  const [before, after] = [middle(values.slice(quarter, 2 * quarter)), middle(values.slice(-quarter))];
  console.log(`      ${key}: ${before.toFixed(1)} MiB in the second quarter, ${after.toFixed(1)} in the last, ${(((after - before) / quarter / 2) * 1024).toFixed(0)} KiB more each round`);
  if (after > before + room) wrong.push(`${key} grows: ${before.toFixed(1)} MiB, then ${after.toFixed(1)}`);
}
console.log(wrong.length ? `FAIL  after ${n} rounds: ${wrong.join("; ")}` : `ok    ${n} rounds of three machines leave nothing`);
process.exitCode = wrong.length ? 1 : 0;
