#!/usr/bin/env node
// Starts an image many times, a few at once, for what goes wrong one time in
// a hundred: node test/run.mjs MIRROR test/starts.mjs IMAGE [TIMES] [AT ONCE]

import { run } from "../src/index.mjs";

const PORTS = { "blackbox-exporter": 9115, coredns: 8080, nginx: 80, postgres: 5432, qdrant: 6333, redis: 6379, traefik: 80 };
const [image, times = "300", together = "4"] = process.argv.slice(2);
const port = PORTS[image?.split(":")[0]];
if (!port) throw new Error(`usage: starts.mjs ${Object.keys(PORTS).join("|")} [TIMES] [AT ONCE]`);
const env = image.startsWith("postgres") ? { POSTGRES_PASSWORD: "x" } : {};

const took = [];
let failed = 0;
let left = Number(times);
await Promise.all(
  Array.from({ length: Number(together) }, async () => {
    while (left-- > 0) {
      const n = Number(times) - left;
      try {
        const vm = await run(image, { ports: [port], env, timeout: 60_000 });
        took.push(vm.bootMs);
        // Half are told to end, and half are not asked.
        // Not in its first instant: nginx looks at whether it was told to end
        // only after it waits for a connection, so if told right before that
        // wait, one time in a hundred, it goes on until somebody connects.
        // qdrant listens for HTTP before its gRPC half looks at signals, and
        // told to end between the two it never does, on Linux too.
        if (n % 2) await new Promise((resolve) => setTimeout(resolve, 2 * vm.bootMs + 250));
        const { code, error } = n % 2 ? await vm.stop() : await vm.kill();
        if (n % 2 && (error || code === 137)) throw new Error(`it did not stop: ${error?.message ?? "it had to be killed"}`);
      } catch (error) {
        failed++;
        console.log(`FAIL  start ${n}: ${error.stack}\n${error.logs ?? ""}`);
      }
    }
  }),
);
took.sort((a, b) => a - b);
const part = (p) => `${took[Math.min(took.length - 1, Math.floor(took.length * p))]} ms`;
console.log(`${failed ? "FAIL" : "ok  "}  ${image}: ${took.length} of ${times} served; half in ${part(0.5)}, 99 % in ${part(0.99)}, the slowest in ${part(1)}`);
process.exitCode = failed ? 1 : 0;
