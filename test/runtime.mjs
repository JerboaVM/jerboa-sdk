#!/usr/bin/env node
// On a Node the SDK does not work with: it says which one to use, and
// does not break before. An argument is the one it has to name.

import assert from "node:assert/strict";

const { run } = await import("../src/index.mjs");
await assert.rejects(run("redis", { ports: [6379] }), (e) => {
  assert.equal(e.code, "UNSUPPORTED_RUNTIME", e.stack);
  assert.ok(e.message.includes(`use Node ${process.argv[2]} or later`), e.message);
  return true;
});
console.log(`ok    ${process.version} is told to be ${process.argv[2]}`);
