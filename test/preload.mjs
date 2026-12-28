// Loaded by run.mjs before anything else in every thread: what is asked of
// the registry goes to its copy (mirror.mjs). The SDK does not know.

import { syncBuiltinESMExports } from "node:module";
import threads from "node:worker_threads";

import { REGISTRY } from "../src/registry.mjs";

const real = globalThis.fetch;
globalThis.fetch = (url, init) => real(String(url).startsWith(REGISTRY) ? process.env.JERBOA_MIRROR + String(url).slice(REGISTRY.length) : url, init);

// Node loads this in the threads by itself; Bun has to be told.
if (process.versions.bun && threads.isMainThread) {
  const { Worker } = threads;
  threads.Worker = class extends Worker {
    constructor(url, options) {
      super(url, { ...options, preload: [import.meta.path] });
    }
  };
  syncBuiltinESMExports();
}
