#!/usr/bin/env node
// What the SDK does when the registry fails, with a copy of it that fails
// on purpose (mirror.mjs): node run.mjs MIRROR faults.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { JerboaError, list, run } from "../src/index.mjs";

const MIRROR = process.env.JERBOA_MIRROR;
if (!MIRROR) throw new Error("run it with run.mjs");

/** Runs redis with no download kept, and the registry failing like that. */
async function start(faults, options = {}) {
  await fetch(`${MIRROR}/faults`, { method: "POST", body: JSON.stringify(faults) });
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-faults-"));
  return run("redis", { ports: [6379], cache, ...options });
}
const asked = async (part) => (await (await fetch(`${MIRROR}/asked`)).json()).filter((p) => p.includes(part)).length;
const works = async (faults) => {
  const vm = await start(faults);
  assert.equal((await vm.stop()).code, 0);
};
const fails = async (faults, code, facts = {}) => {
  const error = await start(faults).then(
    async (vm) => (await vm.kill(), assert.fail(`it did not fail with ${code}`)),
    (e) => e,
  );
  assert.ok(error instanceof JerboaError, String(error?.stack));
  assert.equal(error.code, code, error.message);
  for (const [key, value] of Object.entries(facts)) assert.equal(error[key], value, `${key} of: ${error.message}`);
  assert.deepEqual(list(), []);
  return error;
};
const recipe = "/recipes/";

const tests = {
  async "too many requests, for a moment"() {
    await works([{ path: "/tags/", times: 2, status: 429 }]);
    assert.equal(await asked("/tags/"), 3);
  },
  "too many requests, always": () => fails([{ path: "/tags/", status: 429 }], "REGISTRY_UNAVAILABLE", { status: 429 }),
  "an error of the server, for a moment": () => works([{ path: "/v2/", times: 1, status: 503 }]),
  "an error of the server, always": () => fails([{ path: "/packs/", status: 500 }], "REGISTRY_UNAVAILABLE", { status: 500 }),
  async "access denied is not asked again"() {
    await fails([{ path: "/v2/", status: 403 }], "REGISTRY_UNAVAILABLE", { status: 403 });
    assert.equal(await asked("/v2/"), 1);
  },
  "an answer cut half way, once": () => works([{ path: recipe, times: 1, cut: true }, { path: "/packs/", times: 3, cut: true }]),
  "an answer always cut half way": () => fails([{ path: recipe, cut: true }], "REGISTRY_UNAVAILABLE"),
  "a slow registry": () => works([{ path: "/", times: 8, wait: 300 }]),
  "a recipe with a byte changed": () => fails([{ path: recipe, flip: true }], "IMAGE_CORRUPT"),
  "an index with a byte changed": () => fails([{ path: "/indexes/", flip: true }], "IMAGE_CORRUPT"),
  "a part with a byte changed": () => fails([{ path: "/packs/", flip: true }], "IMAGE_CORRUPT"),
  "an image without its parts": () => fails([{ path: "/packs/", status: 404 }], "REGISTRY_UNAVAILABLE", { status: 404 }),
  // The machine is running when the rest of its disk cannot be had.
  "a registry that goes away half way": () => fails([{ path: "/packs/", skip: 6, status: 404 }], "REGISTRY_UNAVAILABLE", { status: 404 }),
  "a tag that is not there": () => fails([{ path: "/tags/", status: 404 }], "IMAGE_NOT_FOUND"),
  "a tag that names nonsense": () => fails([{ path: "/tags/", body: '{"recipe":"../../etc"}' }], "IMAGE_CORRUPT"),
  "a tag that names nothing": () => fails([{ path: "/tags/", body: '{"index":7}' }], "IMAGE_CORRUPT"),
  "a tag that is not an object": () => fails([{ path: "/tags/", body: "null" }], "REGISTRY_UNAVAILABLE"),
  "parts that are not even a list": () => fails([{ path: "/locations/", body: '{"blobs":null}' }], "IMAGE_CORRUPT"),
  "a web page in place of the registry": () => fails([{ path: "/v2/", body: "<html>Sign in to the Wi-Fi</html>" }], "REGISTRY_UNAVAILABLE"),
  "a web page in place of a tag": () => fails([{ path: "/tags/", body: "<html>Sign in to the Wi-Fi</html>" }], "REGISTRY_UNAVAILABLE"),
  "nobody to ask where the parts are, for a moment": () => works([{ path: "/locations/", times: 2, status: 503 }]),
  "nobody to ask where the parts are": () => fails([{ path: "/locations/", status: 403 }], "REGISTRY_UNAVAILABLE", { status: 403 }),
  "parts nobody says where are": () => fails([{ path: "/locations/", body: '{"blobs":{}}' }], "IMAGE_CORRUPT"),
  "an answer that does not come before the time given": async () => {
    const began = performance.now();
    await assert.rejects(start([{ path: "/packs/", wait: 60_000 }], { timeout: 2000 }), { code: "START_TIMEOUT" });
    assert.ok(performance.now() - began < 5000);
  },
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  const began = performance.now();
  const error = await test().then(
    () => null,
    (e) => e,
  );
  if (error) failed++;
  console.log(error ? `FAIL  ${name}: ${error.stack}` : `ok    ${name} ${((performance.now() - began) / 1000).toFixed(1)} s`);
}
process.exitCode = failed ? 1 : 0;
