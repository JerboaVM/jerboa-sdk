#!/usr/bin/env node
// On a Node or a Bun the SDK does not work with: it says what to do, and
// does not break before. The argument is what it has to say.

import assert from "node:assert/strict";

const { run } = await import("../src/index.mjs");
await assert.rejects(run("redis", { ports: [6379] }), (e) => {
  assert.equal(e.code, "UNSUPPORTED_RUNTIME", e.stack);
  assert.ok(e.message.includes(process.argv[2]), e.message);
  return true;
});
console.log(`ok    ${process.versions.bun ? "Bun" : "Node"} is told: ${process.argv[2]}`);
