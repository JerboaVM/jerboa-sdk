#!/usr/bin/env node
// Makes the package that is installed, with all it needs already built:
//   node scripts/pack.mjs [DIR]      DIR/jerboa-sdk-VERSION.tgz (.work/package)
//
// Files keep their places, so what is tested here is what runs there. Only
// the kernel changes: without its debugging sections it is a fifth.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(process.argv[2] ?? path.join(root, ".work/package"));
const KERNEL = "kernel/target/wasm64-unknown-unknown/release/jkernel.wasm";
const KWEMU = fs.readFileSync(path.join(root, "kernel/wasm/kwemu.version"), "utf8").trim();

/** Every file of the SDK's that `start` leads to by its imports. */
function imported(start, found = new Set()) {
  if (found.has(start)) return found;
  found.add(start);
  for (const [, to] of fs.readFileSync(path.join(root, start), "utf8").matchAll(/(?:from |import |import\(|new URL\()"(\.[^"]+)"/g))
    imported(path.posix.join(path.posix.dirname(start), to), found);
  return found;
}

/** A module without the custom sections whose name starts with ".debug". */
function strip(bytes) {
  const number = (at) => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return [value, at];
    }
  };
  const parts = [bytes.subarray(0, 8)];
  for (let at = 8; at < bytes.length; ) {
    const [size, body] = number(at + 1);
    const [length, name] = number(body);
    if (bytes[at] !== 0 || !bytes.toString("latin1", name, name + length).startsWith(".debug")) parts.push(bytes.subarray(at, body + size));
    at = body + size;
  }
  return Buffer.concat(parts);
}

const { devDependencies: _, scripts: __, ...about } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const contents = new Map();
const add = (name, bytes) => contents.set(name, Buffer.from(bytes));
for (const name of [...imported("src/index.mjs"), "src/index.d.ts", "README.md", "LICENSE", "burrow/target/wasm64-unknown-unknown/release/burrow_wasm.wasm"])
  add(name, fs.readFileSync(path.join(root, name)));
const kernel = strip(fs.readFileSync(path.join(root, KERNEL)));
if (!WebAssembly.validate(kernel)) throw new Error("the kernel is not a module any more");
add(KERNEL, kernel);
add(
  "NOTICE",
  `The code of this package is Apache-2.0 (LICENSE), but for one file:

${KERNEL}

is Jerboa's kernel (Apache-2.0, https://github.com/JerboaVM/jerboa-kernel)
linked with kwemu, which is GPL-2.0-or-later: as a whole that file is under
the GPL. The source of kwemu, unmodified, is at
https://github.com/pithings/unkernel, commit ${KWEMU}. How to
build the file from both is in https://github.com/JerboaVM/jerboa-sdk
(scripts/build.sh).
`,
);
add("package.json", `${JSON.stringify({ ...about, license: "Apache-2.0 AND GPL-2.0-or-later" }, null, 2)}\n`);

// A tar by hand, the same bytes every time: an ustar header and the file.
const blocks = [];
for (const [name, bytes] of [...contents].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const header = Buffer.alloc(512);
  if (`package/${name}`.length > 100) throw new Error(`${name}: too long a name`);
  const field = (at, size, value) => header.write(`${value.toString(8).padStart(size - 1, "0")}\0`, at);
  header.write(`package/${name}`, 0);
  field(100, 8, 0o644);
  field(108, 8, 0);
  field(116, 8, 0);
  field(124, 12, bytes.length);
  field(136, 12, 499162500); // as npm does: 1985
  header.write("        0", 148);
  header.write("ustar\u000000", 257);
  header.write(`${header.reduce((n, b) => n + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
}
blocks.push(Buffer.alloc(1024));
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `jerboa-sdk-${about.version}.tgz`);
fs.writeFileSync(file, zlib.gzipSync(Buffer.concat(blocks), { level: 9 }));
execFileSync("tar", ["-tzf", path.basename(file)], { cwd: out, stdio: "ignore" }); // what others read
const size = [...contents.values()].reduce((n, b) => n + b.length, 0);
console.log(`${file}: ${contents.size} files, ${(size / 2 ** 20).toFixed(1)} MiB, ${(fs.statSync(file).size / 2 ** 20).toFixed(1)} to download`);
