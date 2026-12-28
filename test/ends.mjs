#!/usr/bin/env node
// Ends machines while their images are still on their way, again and again:
//   node test/run.mjs MIRROR test/ends.mjs [SECONDS] [AT ONCE]
// Whatever the thread of one was doing, the program goes on.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { list, run } from "../src/index.mjs";

const [seconds = "30", together = "4"] = process.argv.slice(2);
const until = Date.now() + Number(seconds) * 1000;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-ends-"));
let n = 0;
await Promise.all(
  Array.from({ length: Number(together) }, async () => {
    while (Date.now() < until) {
      const cache = path.join(folder, String(++n)); // nothing downloaded
      const options = { ports: [6379], cache };
      if (n % 3 === 0) await run("redis", { ...options, ports: [1], timeout: 20 + (n % 200) }).catch((error) => error.code === "START_TIMEOUT" || Promise.reject(error));
      else if (n % 7 === 0) {
        const starting = run("redis", { ...options, name: `n${n}` }).catch((error) => error.code === "STOPPED" || Promise.reject(error));
        await new Promise((resolve) => setTimeout(resolve, n % 90));
        await list().find((vm) => vm.name === `n${n}`)?.kill();
        await (await starting)?.kill?.(); // it was up before, or not even there
      } else {
        const vm = await run("redis", options);
        await (n % 3 === 1 ? vm.kill() : vm.stop());
      }
      // The last part may still be on its way to the disk.
      fs.rmSync(cache, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }),
);
fs.rmSync(folder, { recursive: true, force: true });
if (list().length) throw new Error("a machine is still listed");
console.log(`ok    ${n} machines ended while they downloaded`);
