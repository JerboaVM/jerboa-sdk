// Loaded by run.mjs before anything else in every thread: what is asked of
// the registry goes to its copy (mirror.mjs). The SDK does not know.

import { REGISTRY } from "../src/registry.mjs";

const real = globalThis.fetch;
globalThis.fetch = (url, init) => real(String(url).startsWith(REGISTRY) ? process.env.JERBOA_MIRROR + String(url).slice(REGISTRY.length) : url, init);
