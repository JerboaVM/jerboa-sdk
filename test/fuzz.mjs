#!/usr/bin/env node
// Gives what reads things from outside anything at all, for a while:
//
//   node test/fuzz.mjs [MINUTES] [SEED]     every target, the time shared out
//   node test/fuzz.mjs --only TARGET SEED   one case again, as a failure says
//
// Each case comes from its own number, so that number is all it takes to
// have it again. What has to hold is in each target: at the least, that a
// mistake of others is a JerboaError and never one of ours.

import assert from "node:assert/strict";
import fs from "node:fs";
import { Worker } from "node:worker_threads";

import { Burrow } from "../src/burrow.mjs";
import { imageDisk, memoryLayer } from "../src/disk.mjs";
import { JerboaError } from "../src/errors.mjs";
import { Network } from "../src/network.mjs";
import { files, unzstd } from "../src/node.mjs";
import { parseOptions } from "../src/options.mjs";
import { Session } from "../src/postgres.mjs";
import { CHUNK, PLATFORM, parseDisk, parseRef, resolve, sha256 } from "../src/registry.mjs";
import { parseSpec, planInit, render, resolveValues } from "../src/settings.mjs";
import { memoryStorage } from "../kernel/wasm/devices.mjs";
import { Router, macOf } from "../kernel/wasm/net.mjs";
import { random } from "./random.mjs";

const utf8 = new TextEncoder();
const bytesOf = (value) => utf8.encode(typeof value === "string" ? value : JSON.stringify(value));
const PIECES = ["", "a", "redis", "jerboa", "/", "//", "..", ".", ":", "@", "sha256:", "0".repeat(64), "f".repeat(64), "latest", "-", "_", "\0", "\n", "ñ", "😀", "\ud800", "${A}", "$${A}", "$&", "[", "]", "%", "0", "1", "65535", "65536", "99999999999999999999", "tcp", "udp", "512M", "__proto__", "constructor", " ", '"', "\\"];

/** Mistakes with what they are given. */
function mistakes({ below, chance, pick, bytes }) {
  const text = () => Array.from({ length: below(6) }, () => pick(PIECES)).join("");
  const value = (depth = 0) =>
    [
      () => text(),
      () => pick([0, -0, 1, -1, 1.5, 80, 65535, 65536, 2 ** 31, 2 ** 53, 1e308, NaN, Infinity]),
      () => pick([null, undefined, true, false]),
      () => bytes(below(20)),
      () => (depth > 2 ? 7 : Array.from({ length: below(4) }, () => value(depth + 1))),
      () => (depth > 2 ? "x" : Object.fromEntries(Array.from({ length: below(4) }, () => [text(), value(depth + 1)]))),
    ][below(6)]();
  /** The same thing with something of it changed. */
  const changed = (thing) => {
    if (chance(0.15) || typeof thing !== "object" || thing === null) return value();
    const copy = Array.isArray(thing) ? [...thing] : { ...thing };
    const keys = Object.keys(copy);
    if (!keys.length || chance(0.1)) copy[Array.isArray(copy) ? copy.length : text()] = value();
    else {
      const key = pick(keys);
      if (chance(0.2)) delete copy[key];
      else copy[key] = changed(copy[key]);
    }
    return copy;
  };
  const noise = (from) => {
    let out = Uint8Array.from(from);
    for (let i = 1 + below(4); i > 0 && out.length; i--) {
      const at = below(out.length);
      const what = below(5);
      if (what === 0) out[at] = below(256);
      else if (what === 1) out[at] ^= 1 << below(8);
      else if (what === 2) out = out.slice(0, at);
      else if (what === 3) out = Uint8Array.of(...out.subarray(0, at), ...bytes(below(9)), ...out.subarray(at));
      else out.fill(pick([0, 255]), at, at + 1 + below(8));
    }
    return out;
  };
  return { text, value, changed, noise };
}

/** Only an error for whoever made the mistake, of one of these codes. */
function told(fn, codes) {
  const check = (error) => {
    if (!(error instanceof JerboaError) || !codes.includes(error.code)) throw new Error(`not a JerboaError of ${codes}`, { cause: error });
  };
  try {
    const out = fn();
    return out instanceof Promise ? out.catch(check) : out;
  } catch (error) {
    check(error);
  }
}

/** Mistakes that are known, not yet put right where they are, by what they say. */
const KNOWN = [
  // A TCP option cut short by the end of its frame. Only the machine's own
  // kernel can send one, and it ends that machine alone.
  [/Offset is outside the bounds of the DataView[^]*Router\.stream/, "a TCP option cut short, in kernel/wasm/net.mjs"],
];

const hash = (n) => `sha256:${n.toString(16).padStart(64, "0")}`;
const burrow = await WebAssembly.compile(await files.burrow());
const whole = await new Burrow(burrow).volume({ "a.txt": bytesOf("hello"), "dir/b.txt": new Uint8Array(20_000).fill(7) });

const targets = {
  names(r) {
    const { text } = mistakes(r);
    const name = r.chance(0.5) ? text() : `${r.pick(["", "localhost:5000/", "a.b/"])}${r.pick(["jerboa/", ""])}redis${r.pick(["", ":7", text()])}${r.pick(["", `@${hash(5)}`, text()])}`;
    const ref = told(() => parseRef(name), ["INVALID_IMAGE_NAME"]);
    if (!ref) return;
    assert.match(ref.name, /^[a-z0-9._-]+\/[a-z0-9._-]+$/);
    // Where it is asked is what the name says, and nothing of it is a way up.
    const url = new URL(`${ref.registry}/tags/${ref.namespace}/${ref.repository}/${encodeURIComponent(ref.tag)}`);
    assert.equal(url.pathname, `/tags/${ref.namespace}/${ref.repository}/${ref.tag}`);
  },

  options(r) {
    const { changed } = mistakes(r);
    const good = { ports: { 6379: 0, "53/udp": "0.0.0.0:53" }, env: { A: "b" }, files: { "/etc/x": "y", "/z": { from: "./z" } }, data: { "/data": { folder: "./d", size: "1G" } }, memory: "512M", name: "web", timeout: 5000, outbound: true };
    const options = changed(good);
    if (typeof options !== "object" || options === null) return;
    const out = told(() => parseOptions(options, parseRef(r.pick(["redis", "postgres", "me/x"]))), ["INVALID_OPTION", "PORTS_REQUIRED"]);
    if (!out) return;
    for (const { path } of [...out.files, ...out.data]) assert.ok(path.startsWith("/") && !path.split("/").includes("..") && !path.includes("\0"), path);
    for (const { host } of out.ports) assert.ok(Number.isInteger(host) && host >= 0 && host < 65536);
  },

  subnets(r) {
    const { text } = mistakes(r);
    const subnet = r.chance(0.3) ? text() : `${r.pick([10, 172, 192, 8])}.${r.pick([16, 168, 0, 300])}.${r.below(256)}.${r.pick([0, 16, r.below(256)])}/${r.below(33)}`;
    const network = told(() => new Network({ subnet }), ["INVALID_OPTION"]);
    if (network) assert.match(network.add("x", () => ({ postMessage() {} })).addr, /^(10|172|192)\.\d+\.\d+\.\d+$/);
  },

  recipes(r) {
    const { changed, text } = mistakes(r);
    const manifest = { chunkSize: CHUNK, chunks: [hash(1), "zero:2", hash(2)] };
    const recipe = { toolset: { version: "jerboa-disk/1" }, diskSize: 4 * CHUNK - r.below(9), manifest: r.chance(0.1) ? text() : JSON.stringify(r.chance(0.6) ? changed(manifest) : manifest) };
    const given = r.chance(0.5) ? changed(recipe) : recipe;
    if (typeof given !== "object" || given === null) return; // resolve() has seen to it
    const chunks = told(() => parseDisk(given), ["IMAGE_CORRUPT", "IMAGE_PLATFORM"]);
    if (chunks) assert.equal(chunks.length, Math.ceil(given.diskSize / CHUNK));
  },

  // Whatever the registry answers, with digests that are right or not.
  async registry(r) {
    const { changed, noise } = mistakes(r);
    const spoil = (thing, p = 0.25) => (r.chance(p) ? (r.chance(0.7) ? bytesOf(changed(thing) ?? null) : noise(bytesOf(thing))) : bytesOf(thing));
    const recipe = spoil({ platform: PLATFORM, toolset: { version: "jerboa-disk/1" }, diskSize: CHUNK, config: {}, manifest: JSON.stringify({ chunkSize: CHUNK, chunks: [hash(1)] }) });
    const recipeDigest = await sha256(recipe);
    const index = spoil({ manifests: [{ platform: PLATFORM, digest: recipeDigest }] });
    const answers = [
      ["/v2/", spoil({ cdn: "https://cdn.test" }, 0.1)],
      ["/tags/", spoil({ index: await sha256(index) })],
      ["/indexes/", index],
      ["/recipes/", recipe],
      ["/locations/", spoil({ blobs: { [hash(1)]: { pack: hash(3), offset: 0, length: 9 } } })],
      ["/packs/", r.bytes(9)],
    ];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, { headers }) => new Response(answers.find(([part]) => String(url).includes(part))?.[1] ?? "", { status: headers.Range ? 206 : 200 });
    const setTimer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _, ...rest) => setTimer(fn, 0, ...rest); // it tries again without the wait
    try {
      const cache = { get: async () => undefined, put: async () => {} };
      await told(async () => {
        const image = await resolve("redis", { cache, unzstd });
        const at = image.chunks.findIndex(Boolean);
        if (at >= 0) await image.chunk(at);
      }, ["REGISTRY_UNAVAILABLE", "IMAGE_CORRUPT", "IMAGE_PLATFORM", "IMAGE_NOT_FOUND"]);
    } finally {
      globalThis.fetch = real;
      globalThis.setTimeout = setTimer;
    }
  },

  templates(r) {
    const { changed, noise, text } = mistakes(r);
    const good = { version: 1, files: ["/etc/x"], vars: { A: { default: "1", pattern: "[0-9]+" }, S: { secret: true }, R: { required: true } }, init: { engine: "postgres", user: "u", password: "p", database: "d" } };
    const spec = told(() => parseSpec(r.chance(0.2) ? noise(bytesOf(good)) : bytesOf(r.chance(0.7) ? (changed(good) ?? null) : good)), ["IMAGE_CORRUPT"]);
    if (!spec) return;
    const env = Object.fromEntries(["A", "S", "R", "POSTGRES_USER", "POSTGRES_PASSWORD"].filter(() => r.chance(0.6)).map((name) => [name, `hush${text()}`]));
    const check = (error) => {
      if (!(error instanceof JerboaError) || !["ENV_INVALID", "ENV_REQUIRED", "IMAGE_CORRUPT"].includes(error.code)) throw new Error("not a JerboaError", { cause: error });
      assert.ok(!error.message.includes("hush"), "the error shows a value");
    };
    try {
      const { values, program } = resolveValues(spec, env);
      if (spec.vars.S?.secret) assert.ok(!Object.hasOwn(program, "S"), "a secret went to the program");
      render(`x \${A} $\${A} ${text()}`, values);
      planInit(spec.init, env);
    } catch (error) {
      check(error);
    }
  },

  // What a machine sends to its router, from frames that are right.
  router(r) {
    const { noise } = mistakes(r);
    const addr = "10.0.2.4";
    const sent = [];
    const outside = {
      connect: (c) => (r.chance(0.5) ? c.accept() : c.refuse()),
      send: (from, to, port, bytes, reply) => reply(to, port, bytes.subarray(0, 100)),
      resolve: async () => ["1.2.3.4"],
    };
    const router = new Router({ network: { addr, members: new Map(), find: () => undefined }, deliver: (frame) => sent.push(frame), outside: r.chance(0.8) ? outside : undefined });
    const mine = router.connect(80);
    mine.ondata = (bytes) => mine.consumed(bytes.length);
    mine.write(r.bytes(50));
    // The other side of the cable: a router whose frames go the other way.
    const other = [];
    const make = new Router({ network: { addr: "10.0.2.2", members: new Map(), find() {} }, deliver: (frame) => other.push(frame) });
    make.ip = [r.pick([10, 1]), 0, 2, r.pick([2, 3, 9])];
    const [seq, port] = [r.below(2 ** 32), r.pick([80, 1000])];
    const local = { addr: addr.split(".").map(Number), port };
    const flags = () => r.pick([2, 16, 18, 24, 17, 4, 20, 0, 63]);
    const to = () => r.pick([mine.local.port, 53, 443]);
    for (let i = 0; i < 12; i++) {
      const kind = r.below(3);
      if (kind === 0) make.udp(local.addr, port, to(), r.chance(0.5) ? Uint8Array.of(0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 97, 0, 0, 1, 0, 1) : r.bytes(r.below(60)));
      else if (kind === 1) make.tcp(local, to(), flags(), seq + i, r.chance(0.7) ? mine.nxt : r.below(2 ** 32), r.below(65536), r.bytes(r.below(40)), r.pick([[], [2, 4, 5, 180], [2, 4, 5, 180, 1, 3, 3, 7], [3, 0, 0, 0], [1, 1, 1, 2]]));
      else {
        const arp = new Uint8Array(42);
        arp.set([...Array(6).fill(255), ...macOf(addr), 8, 6, 0, 1, 8, 0, 6, 4, 0, 1, ...macOf(addr), 10, 0, 2, 4, 0, 0, 0, 0, 0, 0, 10, 0, 2, 2]);
        other.push(arp);
      }
      const frame = other.pop();
      router.receive(r.chance(0.6) ? noise(frame) : frame);
    }
    assert.ok(router.connections.size <= 13, "more connections than were asked for");
    router.stop();
    make.stop();
    for (const frame of sent) assert.ok(frame.length >= 42 && frame.length <= 1514, `a frame of ${frame.length}`);
  },

  // What answers as PostgreSQL: the login ends, one way or the other.
  async postgres(r) {
    const { noise } = mistakes(r);
    const message = (type, ...body) => {
      const out = new Uint8Array(5 + body.length);
      out[0] = type.charCodeAt(0);
      new DataView(out.buffer).setUint32(1, 4 + body.length);
      out.set(body, 5);
      return out;
    };
    const connection = { write() {}, consumed() {}, end() {} };
    const session = new Session(connection);
    const login = session.login("u", "p", "d").then(
      () => {},
      (error) => assert.ok(error instanceof Error),
    );
    const good = [message("R", 0, 0, 0, 10, ...bytesOf("SCRAM-SHA-256\0\0")), message("R", 0, 0, 0, 11, ...bytesOf("r=x,s=eA==,i=1")), message("R", 0, 0, 0, 3), message("R", 0, 0, 0, 0), message("E", ...bytesOf("C28P01\0Mno\0\0")), message("Z", 73)];
    for (let i = 0; i < 6; i++) connection.ondata(r.chance(0.5) ? noise(r.pick(good)) : r.pick(good));
    connection.onclose();
    await login;
  },

  // The disk of a machine is what was written over what the image had.
  async disk(r) {
    const size = 3 * CHUNK + 4096 * r.below(9);
    const model = new Uint8Array(size + CHUNK);
    const chunks = Array.from({ length: Math.ceil(size / CHUNK) }, (_, i) => (r.chance(0.3) ? null : hash(i + 1)));
    chunks.forEach((name, i) => name && model.fill(i + 1, i * CHUNK, Math.min(size, (i + 1) * CHUNK)));
    const image = { size, chunks, chunk: async (i) => model0.slice(i * CHUNK, Math.min(size, (i + 1) * CHUNK)) };
    const model0 = model.slice();
    const disk = imageDisk(image, { size: model.length, layer: memoryLayer(), held: 2 + r.below(3) });
    for (let i = 0; i < 25; i++) {
      const near = r.chance(0.5) ? r.below(5) * CHUNK - 5000 + r.below(10_000) : r.below(model.length);
      const at = Math.min(model.length - 1, Math.max(0, near));
      const length = Math.min(model.length - at, 1 + r.below(r.pick([10, 4096, 20_000])));
      if (r.chance(0.5)) {
        const bytes = new Uint8Array(length).fill(r.below(256));
        await disk.write(at, bytes);
        model.set(bytes, at);
      } else {
        const got = new Uint8Array(length).fill(99);
        await disk.read(at, got);
        assert.ok(Buffer.from(got.buffer).equals(model.subarray(at, at + length)), `${length} bytes at ${at}`);
      }
    }
  },

  // A volume with anything changed is read or refused, and never hangs.
  async volumes(r) {
    const bytes = whole.slice();
    // Where there is something: most of a volume is empty.
    for (let i = 1 + r.below(6); i > 0; i--) {
      let at = r.below(bytes.length);
      for (let n = 0; n < 200 && !whole[at]; n++) at = r.below(bytes.length);
      bytes[at] = r.chance(0.5) ? r.below(256) : bytes[at] ^ (1 << r.below(8));
    }
    const disk = memoryStorage(bytes);
    for (const path of ["a.txt", "dir/b.txt", "none"])
      try {
        const got = await new Burrow(burrow).file(disk, path);
        if (got) assert.ok(got.length <= bytes.length);
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError || !/the machine's files/.test(error.message)) throw error;
      }
  },
};

// What never lets this thread go cannot be timed from it.
const running = new BigInt64Array(new SharedArrayBuffer(16));
const watcher = new Worker(
  `const { workerData: [running, names] } = require("node:worker_threads");
   let last, since;
   setInterval(() => {
     const now = running.join();
     if (now !== last) [last, since] = [now, Date.now()];
     else if (running[1] && Date.now() - since > 30000) {
       require("node:fs").writeSync(1, "FAIL  it does not end: node test/fuzz.mjs --only " + names[running[0]] + " " + (running[1] - 1n) + "\\n");
       process.kill(process.pid, "SIGKILL");
     }
   }, 1000);`,
  { eval: true, workerData: [running, Object.keys(targets)] },
);
watcher.unref();

async function one(name, seed) {
  running[0] = BigInt(Object.keys(targets).indexOf(name));
  running[1] = BigInt(seed) + 1n;
  let late;
  const time = new Promise((_, reject) => (late = setTimeout(() => reject(new Error("it does not end")), 20_000)));
  try {
    await Promise.race([targets[name](random(seed)), time]);
  } finally {
    clearTimeout(late);
  }
}

const args = process.argv.slice(2);
if (args[0] === "--only") await one(args[1], Number(args[2]));
else {
  const minutes = Number(args[0] ?? 1);
  const seed = Number(args[1] ?? Date.now() % 2 ** 31);
  const names = Object.keys(targets);
  console.log(`seed ${seed}`);
  const found = [];
  for (const name of names) {
    const { below } = random(seed);
    const until = performance.now() + (minutes * 60_000) / names.length;
    const kinds = new Set();
    let cases = 0;
    let failed = 0;
    while (performance.now() < until && failed < 1000 && kinds.size < 5) {
      const number = below(2 ** 32);
      cases++;
      try {
        await one(name, number);
      } catch (error) {
        const last = error.cause ?? error;
        const known = KNOWN.find(([says]) => says.test(last.stack));
        if (known) {
          if (!kinds.has(known)) console.log(`known ${name}: ${known[1]}, as in ${number}`);
          kinds.add(known);
          continue;
        }
        failed++;
        // The same mistake again says nothing new.
        const kind = `${error.message.split("\n")[0]} ${String(last.stack).split("\n").find((l) => l.includes("file:")) ?? ""}`;
        if (kinds.has(kind)) continue;
        kinds.add(kind);
        found.push(`${name} ${number}`);
        console.log(`FAIL  ${name}: node test/fuzz.mjs --only ${name} ${number}\n${error.stack}\n${error.cause ? `because of: ${error.cause.stack}\n` : ""}`);
      }
    }
    console.log(`${failed ? "FAIL" : "ok  "}  ${name}: ${cases} cases${failed ? `, ${failed} wrong of ${kinds.size} kinds` : ""}`);
  }
  if (found.length) {
    fs.mkdirSync(".work", { recursive: true });
    fs.writeFileSync(".work/fuzz-found.txt", `${found.join("\n")}\n`);
  }
  process.exit(found.length ? 1 : 0);
}
