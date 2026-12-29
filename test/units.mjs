#!/usr/bin/env node
// The pieces of the SDK by themselves, and what goes wrong too seldom to wait
// for it: a full disk, a kernel that crashes, a registry that talks nonsense.
//   node test/run.mjs MIRROR test/units.mjs [NAME]...
// It puts what fails in the place of what does not, so it has a process of
// its own.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { Router } from "../kernel/wasm/net.mjs";
import { Burrow } from "../src/burrow.mjs";
import { imageDisk } from "../src/disk.mjs";
import { JerboaError, pack, unpack } from "../src/errors.mjs";
import { Network, list, run } from "../src/index.mjs";
import * as machine from "../src/machine.mjs";
import * as platform from "../src/node.mjs";
import { parseOptions } from "../src/options.mjs";
import { Session, initialize } from "../src/postgres.mjs";
import { CHUNK, PLATFORM, parseDisk, parseRef, resolve, sha256 } from "../src/registry.mjs";
import { mysqlInit, parseSpec, planInit, render, resolveValues } from "../src/settings.mjs";

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-units-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** What the system answers when something fails. */
const failure = (code, message = code) => Object.assign(new Error(message), { code, syscall: "test" });
const utf8 = new TextEncoder();

/** Puts `value` in object[key] while work() lasts. */
async function instead(object, key, value, work) {
  const before = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, writable: true, enumerable: true, value });
  try {
    return await work(before?.value);
  } finally {
    if (before) Object.defineProperty(object, key, before);
    else delete object[key];
  }
}

const compiled = async () => {
  const [kernel, burrow] = await Promise.all([platform.files.kernel(), platform.files.burrow()].map(async (b) => WebAssembly.compile(await b)));
  return { kernel, burrow };
};
let modules;

/** A cache in memory. */
function memoryCache(held = new Map()) {
  return { held, get: async (key) => held.get(key), put: async (key, bytes) => void held.set(key, bytes) };
}

/**
 * An image of its own in a cache folder: jerboa/`name` with other files, or a
 * disk with only those. Answers with what to give run().
 */
async function remake(name, files, config = {}) {
  const cache = temporary();
  const store = platform.folderCache(cache);
  const burrow = new Burrow(modules.burrow);
  let bytes;
  let recipe = { config: {} };
  if (name) {
    const kept = memoryCache();
    const image = await resolve(name, { cache: kept, unzstd: platform.unzstd });
    recipe = JSON.parse(new TextDecoder().decode(kept.held.get(image.digest.slice(7))));
    bytes = new Uint8Array(image.size);
    await Promise.all(image.chunks.map(async (chunk, i) => chunk && bytes.set(await image.chunk(i), i * CHUNK)));
    const disk = { size: bytes.length, read: (at, into) => void into.set(bytes.subarray(at, at + into.length)), write: (at, from) => void bytes.set(from, at) };
    await burrow.write(disk, Object.entries(files).map(([path, text]) => ({ path, kind: "f", bytes: utf8.encode(text) })));
  } else bytes = await burrow.volume(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, utf8.encode(text)])));
  const chunks = [];
  for (let at = 0; at < bytes.length; at += CHUNK) {
    const chunk = bytes.slice(at, at + CHUNK);
    const digest = await sha256(chunk);
    chunks.push(digest);
    await store.put(digest.slice(7), chunk);
  }
  const text = utf8.encode(
    JSON.stringify({
      ...recipe,
      platform: PLATFORM,
      toolset: { version: "jerboa-disk/1" },
      diskSize: bytes.length,
      manifest: JSON.stringify({ chunkSize: CHUNK, chunks }),
      config: { ...recipe.config, ...config },
    }),
  );
  const digest = await sha256(text);
  await store.put(digest.slice(7), text);
  return { ref: `made@${digest}`, cache };
}

/** A machine in this thread, where what it uses can be made to fail. */
const here = (image, options) => {
  const { onlog, ...rest } = options;
  return machine.run(image, {
    ...parseOptions(rest, parseRef(image)),
    name: "here",
    modules,
    network: { addr: "10.0.2.4", prefix: 24, gateway: "10.0.2.2", dns: "10.0.2.3", members: new Map(), find() {} },
    onlog,
  });
};

/** The kernel's next look at the clock breaks it. */
function crash() {
  const real = performance.now;
  performance.now = function () {
    if (!new Error("look").stack.includes("jk_host_now")) return real.call(performance);
    performance.now = real;
    throw new Error("the clock broke");
  };
}

/** Sends to a port of this computer and does not wait for an answer. */
const say = (port, text) =>
  new Promise((done) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
    socket.once("data", (bytes) => (socket.destroy(), done(String(bytes))));
    socket.on("error", () => done());
    socket.on("close", () => done());
  });

const tests = {
  // Before any other: what is compiled is kept from the first machine on.
  async modules() {
    const real = platform.files.kernel;
    platform.files.kernel = () => Promise.reject(failure("EMFILE"));
    try {
      await assert.rejects(run("redis", { ports: [6379] }), { code: "EMFILE" });
    } finally {
      platform.files.kernel = real;
    }
    // It is read again, and not remembered as broken.
    await (await run("redis", { ports: [6379] })).kill();
    await instead(WebAssembly, "Suspending", undefined, () => assert.rejects(run("redis", { ports: [6379] }), { code: "UNSUPPORTED_RUNTIME", message: /JSPI/ }));
  },

  errors() {
    const cause = new Error("below");
    assert.equal(new JerboaError("X", "above", { cause }).cause, cause);
    const back = unpack(pack(new TypeError("a mistake of ours")));
    assert.ok(back instanceof JerboaError);
    assert.deepEqual([back.code, back.message], ["INTERNAL", "a mistake of ours"]);
    assert.match(back.stack, /units\.mjs/);
    assert.equal(pack("only a text").message, "only a text");
    assert.equal(pack(undefined).message, "undefined");
    const told = unpack(pack(new JerboaError("DISK_FULL", "no room", { folder: "/x" })));
    assert.deepEqual([told.code, told.message, told.folder], ["DISK_FULL", "no room", "/x"]);
  },

  options() {
    const ref = parseRef("redis");
    const ports = [6379];
    const bad = (options, text) => assert.throws(() => parseOptions(options, ref), { code: "INVALID_OPTION", message: text });
    for (const options of [null, [], 7, "x"]) bad(options, /the options are an object/);
    for (const data of [7, null, ["./x"]]) bad({ ports, data }, /data: write/);
    for (const to of [7, null, {}, { folder: "" }, { folder: "x", sise: "1G" }]) bad({ ports, data: { "/d": to } }, /write a folder/);
    bad({ ports, data: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`/d${i}`, "x"])) }, /at most 16/);
    for (const files of [7, null, ["x"]]) bad({ ports, files }, /files: write/);
    bad({ ports, outbound: 1 }, /outbound: true or false/);
    bad({ ports, onlog: "x" }, /onlog: a function/);
    for (const cache of ["", 7]) bad({ ports, cache }, /cache: a folder/);
    const { files, data } = parseOptions({ ports, onlog() {}, cache: "c", files: { "/a": Uint8Array.of(1, 2).buffer, "/b": new DataView(Uint8Array.of(9, 3, 4).buffer, 1) }, data: { "/d/deep": "x", "/d": "y" } }, ref);
    assert.deepEqual(files.map((f) => [...f.bytes]), [[1, 2], [3, 4]]);
    assert.deepEqual(data.map((d) => d.path), ["/d", "/d/deep"]);
  },

  settings() {
    const parse = (spec) => parseSpec(Buffer.from(JSON.stringify({ version: 1, ...spec })));
    assert.throws(() => parse({ files: Array.from({ length: 65 }, (_, i) => `/f${i}`) }), { code: "IMAGE_CORRUPT", message: /too large/ });
    const spec = parse({ vars: { A: { multiline: true } } });
    assert.throws(() => resolveValues(spec, { A: "é".repeat(40_000) }), { code: "ENV_INVALID", message: /longer than/ });
    assert.throws(() => resolveValues(spec, { A: "a\0b" }), { code: "ENV_INVALID", message: /zero byte/ });
    assert.equal(resolveValues(spec, { A: "a\nb" }).values.A, "a\nb");
    assert.throws(() => render("${A}".repeat(10), { A: "x".repeat(60_000) }), { code: "ENV_INVALID", message: /too large/ });
    const plan = (env) => planInit({ engine: "mysql" }, env);
    assert.equal(plan({}), null);
    assert.throws(() => plan({ MYSQL_DATABASE: "d" }), { code: "ENV_REQUIRED", variable: "MYSQL_ROOT_PASSWORD" });
    const root = { MYSQL_ROOT_PASSWORD: "r" };
    assert.throws(() => plan({ ...root, MYSQL_USER: "root", MYSQL_PASSWORD: "p" }), { code: "ENV_INVALID", variable: "MYSQL_USER" });
    assert.throws(() => plan({ ...root, MYSQL_USER: "u" }), { code: "ENV_REQUIRED", variable: "MYSQL_PASSWORD" });
    assert.throws(() => plan({ ...root, MYSQL_PASSWORD: "p" }), { code: "ENV_REQUIRED", variable: "MYSQL_USER" });
    assert.deepEqual(planInit({ engine: "postgres", user: "first" }, { POSTGRES_PASSWORD: "p" }), { user: "first", password: "p", database: "first" });
    const sql = mysqlInit(plan({ ...root, MYSQL_USER: "u'", MYSQL_PASSWORD: "p\n", MYSQL_DATABASE: "a`b" }));
    assert.match(sql, /^CREATE DATABASE IF NOT EXISTS `a``b`;$/m);
    assert.match(sql, /^CREATE USER IF NOT EXISTS 'u\\''@'%' IDENTIFIED BY 'p\\n';$/m);
    assert.match(sql, /^GRANT ALL ON `a``b`\.\* TO 'u\\''@'%';$/m);
    assert.doesNotMatch(mysqlInit(plan({ ...root, MYSQL_USER: "u", MYSQL_PASSWORD: "p" })), /GRANT|DATABASE/);
  },

  // What the registry may answer, whatever its reason.
  async registry() {
    for (const bad of [7, undefined, "a/b/", "Upper"]) assert.throws(() => parseRef(bad), { code: "INVALID_IMAGE_NAME" });
    const whole = { toolset: { version: "jerboa-disk/1" }, diskSize: CHUNK, manifest: JSON.stringify({ chunkSize: CHUNK, chunks: ["zero:1"] }) };
    assert.deepEqual(parseDisk(whole), [null]);
    assert.throws(() => parseDisk({ ...whole, toolset: undefined }), { code: "IMAGE_PLATFORM" });
    for (const diskSize of [0, -1, 1.5, "x", 2 ** 60]) assert.throws(() => parseDisk({ ...whole, diskSize }), { code: "IMAGE_CORRUPT", message: /disk size/ });
    const asked = async (index, recipe = whole) => {
      const texts = [index, recipe].map((value) => utf8.encode(JSON.stringify(value)));
      const digests = await Promise.all(texts.map(sha256));
      const answers = {
        "/v2/": { cdn: "https://cdn.test" },
        "/tags/": { index: digests[0] },
        [`/indexes/${digests[0].slice(7)}`]: texts[0],
        [`/recipes/${digests[1].slice(7)}`]: texts[1],
      };
      if (index === "of the recipe") answers["/tags/"] = { recipe: digests[1] };
      const fetch = async (url) => {
        const found = Object.entries(answers).find(([part]) => String(url).includes(part));
        return new Response(found[1] instanceof Uint8Array ? found[1] : JSON.stringify(found[1]));
      };
      return instead(globalThis, "fetch", fetch, () => resolve("made", { cache: memoryCache(), unzstd: platform.unzstd }));
    };
    await assert.rejects(asked({}), { code: "IMAGE_CORRUPT", message: /nothing in it/ });
    await assert.rejects(asked({ manifests: [null, { platform: "linux/other", digest: "x" }] }), { code: "IMAGE_PLATFORM", message: /not published for/ });
    await assert.rejects(asked("of the recipe", { ...whole, platform: "linux/other" }), { code: "IMAGE_PLATFORM", message: /is for linux\/other/ });
    assert.deepEqual((await asked("of the recipe", { ...whole, platform: PLATFORM })).config, {});
  },

  // PostgreSQL's protocol against a server that says anything.
  async postgres() {
    const message = (type, ...parts) => {
      const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
      const head = Buffer.alloc(5);
      head.write(type);
      head.writeUInt32BE(body.length + 4, 1);
      return new Uint8Array(Buffer.concat([head, body]));
    };
    const login = (kind, text = "") => message("R", [0, 0, 0, kind], text);
    /** A session whose server answers each thing it is sent with the next of `answers`. */
    const session = (...answers) => {
      const sent = [];
      const connection = {
        consumed() {},
        end: () => connection.onend(),
        write(bytes) {
          sent.push(Buffer.from(bytes).toString("latin1"));
          const next = answers.shift();
          if (next) queueMicrotask(() => (typeof next === "function" ? next(connection, sent) : connection.ondata(next)));
        },
      };
      return Object.assign(new Session(connection), { sent });
    };
    const ready = message("Z", "I");
    const plain = session(login(3), Buffer.concat([login(0), message("S", "a\0b\0"), ready]));
    await plain.login("me", "secret", "db");
    assert.match(plain.sent[1], /^p.{4}secret\0$/s);
    await assert.rejects(session(login(5)).login("me", "x", "db"), /login method 5/);
    await assert.rejects(session(login(10, "SCRAM-SHA-1\0\0")).login("me", "x", "db"), /no login method/);
    const scram = login(10, "SCRAM-SHA-256\0\0");
    await assert.rejects(session(scram, login(11, "r=other,s=AAAA,i=1")).login("me", "x", "db"), /a wrong nonce/);
    await assert.rejects(session(scram, login(11, "nothing")).login("me", "x", "db"), /a wrong nonce/);
    const first = (connection, sent) => connection.ondata(login(11, `r=${/r=(.*)$/.exec(sent[1])[1]}more,s=AAAA,i=1`));
    await assert.rejects(session(scram, first, login(12, "v=AAAA")).login("me", "x", "db"), /does not know the password/);
    for (const [how, why] of [[(c) => c.onend(), /closed the connection/], [(c) => c.onclose(), /the connection closed/], [(c) => c.onclose(new Error("reset")), /reset/]])
      await assert.rejects(session(how).login("me", "x", "db"), why);
    // An error comes before the server is ready again, and only then is told.
    const wrong = message("E", "SERROR\0C42P04\0Mit is there\0\0");
    await assert.rejects(session(new Uint8Array(Buffer.concat([wrong, ready]))).run("x"), { code: "42P04", message: /it is there/ });
    const over = session();
    over.close();
    over.close();
    assert.equal(over.sent.length, 1);

    // The first start: a new account, one half made before a power cut, and
    // the image's own.
    const init = { user: "first", password: "first", database: "first" };
    const start = async (plan, errors = {}) => {
      const said = [];
      const connect = async (...who) => ({
        close: () => said.push(`close ${who[0]}`),
        run: async (sql) => {
          said.push(sql.replace(/PASSWORD '.*'/, "PASSWORD ..."));
          const code = Object.keys(errors).find((c) => sql.startsWith(errors[c]));
          if (code) throw failure(code);
        },
      });
      await initialize(connect, init, plan);
      return said;
    };
    assert.deepEqual(await start({ user: "me", password: "p", database: "d" }), [
      'CREATE ROLE "me" WITH LOGIN SUPERUSER PASSWORD ...',
      'CREATE DATABASE "d" OWNER "me"',
      "close me",
      'ALTER ROLE "first" WITH PASSWORD NULL',
      "close first",
    ]);
    const again = await start({ user: "me", password: "p", database: "d" }, { 42710: "CREATE ROLE", "42P04": "CREATE DATABASE" });
    assert.equal(again[1], 'ALTER ROLE "me" WITH LOGIN SUPERUSER PASSWORD ...');
    assert.deepEqual(await start({ user: "first", password: "p", database: "first" }), ['ALTER ROLE "first" WITH PASSWORD ...', "close first", "close first"]);
    await assert.rejects(start({ user: "me", password: "p", database: "d" }, { 53100: "CREATE ROLE" }), { code: "53100" });
  },

  // A disk of an image: what is written over a part that is not here yet.
  async disk() {
    const bytes = crypto.randomBytes(CHUNK);
    let asked = 0;
    const image = { size: CHUNK, chunks: ["x"], chunk: async () => (asked++, await sleep(5), bytes) };
    const disk = imageDisk(image, { size: 2 * CHUNK });
    await Promise.all([disk.write(10, Buffer.from("one")), disk.write(20, Buffer.from("two"))]);
    const want = Buffer.from(bytes);
    want.write("one", 10);
    want.write("two", 20);
    const got = Buffer.alloc(CHUNK);
    await disk.read(0, got);
    assert.ok(got.equals(want));
    assert.equal(asked, 1);
    const lost = imageDisk({ ...image, chunk: () => Promise.reject(failure("LOST")) }, { size: CHUNK });
    await assert.rejects(async () => lost.read(0, got), { code: "LOST" });
    assert.equal(lost.failure.code, "LOST");
    // A disk that fails under the module that writes the files of a run.
    const burrow = new Burrow(modules.burrow);
    const broken = { size: CHUNK, read: () => Promise.reject(failure("EIO")), write() {} };
    await assert.rejects(burrow.write(broken, [{ path: "/a", kind: "f", bytes }]), { code: "EIO" });
    await assert.rejects(burrow.write({ size: CHUNK, read() {}, write() {} }, [{ path: "/a", kind: "f", bytes }]), /the machine's files: not a Burrow/);
  },

  async cache() {
    const cache = platform.folderCache(temporary());
    const [key, bytes] = ["ab12", Uint8Array.of(1, 2)];
    assert.equal(await cache.get(key), undefined);
    const { promises } = fs;
    await instead(promises, "readFile", () => Promise.reject(failure("EACCES")), () => assert.rejects(cache.get(key), { code: "FOLDER_UNUSABLE" }));
    await instead(promises, "writeFile", () => Promise.reject(failure("ENOSPC")), () => assert.rejects(cache.put(key, bytes), { code: "DISK_FULL" }));
    const busy = () => Promise.reject(failure("EPERM"));
    await instead(promises, "rename", busy, () => assert.rejects(cache.put(key, bytes), { code: "FOLDER_UNUSABLE" }));
    await cache.put(key, bytes);
    // Windows, when another machine reads the one that is there.
    await instead(promises, "rename", busy, () => cache.put(key, bytes));
    assert.deepEqual([...(await cache.get(key))], [1, 2]);
  },

  // The folder of a volume, in every state it may be found in.
  async volumes() {
    const about = { size: 1 << 20, path: "/data", image: "x" };
    const open = (dir, make = () => {}) => platform.openVolume(dir, about, make);
    const refused = (dir, text) => assert.rejects(open(dir), { code: "DATA_INCOMPATIBLE", message: text });
    const dir = path.join(temporary(), "v");
    const free = () => assert.ok(!fs.existsSync(path.join(dir, "lock")), "it is still locked");

    const file = path.join(temporary(), "file");
    fs.writeFileSync(file, "x");
    await refused(file, /a file, not a folder/);
    await instead(fs, "readdirSync", () => { throw failure("EACCES"); }, () => assert.rejects(open(dir), { code: "FOLDER_UNUSABLE", folder: dir })); // prettier-ignore

    // A new one that does not fit, or whose contents do not come.
    await instead(fs, "ftruncateSync", () => { throw failure("EFBIG"); }, () => assert.rejects(open(dir), { code: "DISK_FULL" })); // prettier-ignore
    free();
    await assert.rejects(open(dir, () => { throw new JerboaError("REGISTRY_UNAVAILABLE", "x"); }), { code: "REGISTRY_UNAVAILABLE" }); // prettier-ignore
    const full = (volume) => {
      try {
        volume.write(0, new Uint8Array(512));
      } catch {} // the module that fills it does not say why
      throw new Error("something failed");
    };
    await instead(fs, "writeSync", () => { throw failure("ENOSPC"); }, () => assert.rejects(open(dir, full), { code: "DISK_FULL" })); // prettier-ignore
    free();
    await instead(fs, "writeFileSync", () => { throw failure("EROFS"); }, () => assert.rejects(open(dir), { code: "FOLDER_UNUSABLE" })); // prettier-ignore

    // A whole one. Where files are not sparse, as in some disks of Windows, too.
    const volume = await instead(process, "platform", "win32", () => open(dir));
    assert.throws(() => volume.read(volume.size - 1, new Uint8Array(2)), /ends too soon/);
    await instead(fs, "fsyncSync", () => { throw failure("EIO"); }, () => assert.throws(() => volume.flush(), { code: "FOLDER_UNUSABLE" })); // prettier-ignore
    assert.equal(volume.failure.code, "FOLDER_UNUSABLE");
    volume.close();
    free();
    // Where a folder cannot be forced to the disk.
    const openSync = fs.openSync;
    const noFolders = (at, ...rest) => {
      if (at === dir) throw failure("EISDIR");
      return openSync(at, ...rest);
    };
    const kept = await open(dir);
    assert.equal(kept.initialized, false);
    await instead(fs, "openSync", noFolders, () => kept.setInitialized());
    kept.close();
    const last = await open(dir);
    assert.equal(last.initialized, true);
    last.close();

    // Its lock: of a program that ended, of one that is not ours, and taken
    // again by another that is as fast.
    const lock = path.join(dir, "lock");
    fs.writeFileSync(lock, "999999999 1");
    (await open(dir)).close();
    fs.writeFileSync(lock, "nonsense");
    (await open(dir)).close();
    fs.writeFileSync(lock, "1 1");
    await instead(process, "kill", () => { throw failure("EPERM"); }, () => assert.rejects(open(dir), { code: "DATA_IN_USE" })); // prettier-ignore
    fs.writeFileSync(lock, "999999999 1");
    await instead(fs, "rmSync", () => {}, () => assert.rejects(open(dir), { code: "DATA_IN_USE" }));
    platform.releaseFolder(dir, 7);
    assert.ok(fs.existsSync(lock), "the lock of another");
    fs.writeFileSync(lock, `${process.pid} 7`);
    platform.releaseFolder(dir, 7);
    free();
    platform.releaseFolder(dir, 7);

    const note = path.join(dir, "volume.json");
    const meta = JSON.parse(fs.readFileSync(note, "utf8"));
    fs.truncateSync(path.join(dir, "disk"), 4096);
    await refused(dir, /its disk is not whole/);
    free();
    fs.writeFileSync(note, JSON.stringify({ ...meta, version: 2 }));
    await refused(dir, /a newer version of the SDK/);
  },

  async trees() {
    const dir = temporary();
    const tool = path.join(dir, "tool");
    fs.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    const kind = process.platform === "win32" ? "f" : "x"; // there no file says so
    assert.deepEqual(platform.readTree(dir, "/opt", 100).map((f) => [f.path, f.kind]), [["/opt", "d"], ["/opt/tool", kind]]);
    assert.throws(() => platform.readTree(dir, "/opt", 5), { code: "DISK_FULL" });
    assert.throws(() => platform.readTree(path.join(tool, "x"), "/opt", 5), { code: "FILE_NOT_FOUND" });
    await instead(fs, "statSync", () => { throw failure("EACCES"); }, () => assert.throws(() => platform.readTree(dir, "/opt", 5), { code: "FILE_UNREADABLE" })); // prettier-ignore
    const neither = { isDirectory: () => false, isFile: () => false };
    await instead(fs, "statSync", () => neither, () => assert.throws(() => platform.readTree(dir, "/opt", 5), { code: "INVALID_OPTION", message: /neither a file nor a folder/ }));
  },

  // Each peer of a UDP port has one of its own at the router: they are
  // forgotten once quiet, and are not more than 1024.
  async datagrams() {
    const socket = Object.assign(new EventEmitter(), { bind: (port, addr, done) => done(), address: () => ({ port: 9 }), close() {}, sent: [], send: (...what) => socket.sent.push(what) });
    const open = new Set();
    const router = {
      datagrams(guest, answer) {
        const peer = { send: (bytes) => answer(bytes), close: () => open.delete(peer) };
        open.add(peer);
        return peer;
      },
    };
    let sweep;
    const every = (fn) => ((sweep = fn), { unref: () => 0 });
    const kinds = [];
    const create = (kind) => (kinds.push(kind), socket);
    const listener = await instead(dgram, "createSocket", create, () => instead(globalThis, "setInterval", every, () => platform.publishUdp(router, 53, 0, "::1")));
    assert.deepEqual(kinds, ["udp6"]);
    for (let port = 1; port <= 1100; port++) socket.emit("message", "x", { address: "::1", port });
    assert.equal(open.size, 1024);
    assert.deepEqual(socket.sent[0], ["x", 1, "::1"]);
    sweep();
    assert.equal(open.size, 1024);
    const now = Date.now();
    await instead(Date, "now", () => now + 61_000, () => {
      socket.emit("message", "x", { address: "::1", port: 5 });
      sweep();
    });
    assert.equal(open.size, 1, "the one that is used stays");
    socket.emit("error", new Error("a peer that went away"));
    listener.close();
    assert.equal(open.size, 0);
  },

  // Images that are not what they should.
  async images() {
    const start = ({ ref, cache }, options = {}) => run(ref, { ports: [1], cache, ...options });
    const spec = (value) => ({ "/.jerboa/templates.json": JSON.stringify({ version: 1, ...value }) });
    const conf = "daemon off; master_process off; pid /tmp/x; error_log stderr; events {} http { access_log off; server { listen 80; } }";
    await assert.rejects(start(await remake(null, spec({ files: ["/etc/x.conf"] }))), { code: "IMAGE_CORRUPT", message: /its template of \/etc\/x\.conf is missing/ });
    await assert.rejects(start(await remake(null, spec({}), { memory: "lots" })), { code: "IMAGE_CORRUPT", message: /lots is not an amount of memory/ });
    // Without an environment, nor anything to run.
    await assert.rejects(start(await remake(null, spec({}), { memory: "64M" })), { code: /SERVICE_EXITED|KERNEL_CRASH/ });
    // One that calls itself a database and is a web server.
    for (const engine of ["postgres", "mysql"]) {
      const image = await remake("nginx", { "/.jerboa/templates/etc/nginx/conf/nginx.conf": conf, ...spec({ files: ["/etc/nginx/conf/nginx.conf"], init: { engine, port: 80, user: "u", password: "p", database: "d" } }) });
      await assert.rejects(start(image, { ports: [80], timeout: 2500 }), (e) => /connection|greet|START_TIMEOUT|INTERNAL/.test(`${e.code} ${e.message}`) || assert.fail(e.stack));
    }
  },

  // Machines whose disk, kernel or ports fail while they run.
  async machines() {
    const ports = [6379];
    const folder = path.join(temporary(), "data");
    const conf = "bind 0.0.0.0\nprotected-mode no\ndir /data\nsave \"\"\n";
    const vm = await here("redis", { ports, data: { "/data": folder }, files: { "/etc/redis/redis.conf": conf } });
    const { port } = vm.ports[0];
    await vm.serves(6379, 1000);
    await vm.serves("6379/tcp", 1000);
    const write = fs.writeSync;
    await instead(fs, "writeSync", () => { throw failure("ENOSPC"); }, async () => { // prettier-ignore
      await say(port, "SET a b\r\n");
      await say(port, "SAVE\r\n");
      crash();
      const { error } = await vm.exited;
      assert.equal(error.code, "DISK_FULL", error.stack);
      assert.equal(error.folder, folder);
    });
    assert.equal(fs.writeSync, write);

    const broken = await here("redis", { ports });
    crash();
    const { code, error } = await broken.exited;
    assert.equal(code, 70);
    assert.equal(error.code, "KERNEL_CRASH");
    assert.match(error.message, /the clock broke/);
    assert.match(error.trap, /jk_host_now/);

    // One that ends while its port is being published.
    const { listen } = net.Server.prototype;
    const late = function (...args) {
      crash();
      setTimeout(() => listen.apply(this, args), 300);
      return this;
    };
    await instead(net.Server.prototype, "listen", late, () => assert.rejects(here("redis", { ports }), { code: "KERNEL_CRASH" }));

    // A port that is closed between its opening and the first connection.
    const { connect } = Router.prototype;
    let refused = 0;
    const shut = function (...args) {
      if (refused === 2) return connect.apply(this, args);
      const connection = { abort() {} };
      const why = refused++ ? new Error("refused") : undefined;
      queueMicrotask(() => connection.onclose(why));
      return connection;
    };
    const database = await instead(Router.prototype, "connect", shut, () => here("postgres", { ports: [5432] }));
    assert.equal(refused, 2);
    database.kill();
    await database.exited;

    // A server that is not MySQL, then one that hangs up, then the real one.
    let asked = 0;
    const strange = function (...args) {
      if (asked === 2) return connect.apply(this, args);
      const connection = { abort() {} };
      const first = asked++ === 0;
      queueMicrotask(() => connection.onopen());
      setTimeout(() => (first ? connection.ondata(Uint8Array.of(1, 0, 0, 0, 0xff)) : connection.onend()), 5);
      return connection;
    };
    const sql = await instead(Router.prototype, "connect", strange, () => here("mysql", { ports: [3306], env: { MYSQL_ROOT_PASSWORD: "x" } }));
    assert.equal(asked, 2);
    sql.kill();
    await sql.exited;
    // A database whose kernel stops while it is asked whether it is up.
    const dying = () => {
      const connection = { abort() {} };
      crash();
      setTimeout(() => connection.onclose(), 300);
      return connection;
    };
    for (const env of [{}, { POSTGRES_PASSWORD: "x" }])
      await instead(Router.prototype, "connect", dying, () => assert.rejects(here("postgres", { ports: [5432], env }), { code: "KERNEL_CRASH" }));
  },

  // What the program that calls it does wrong, or a thread that is lost.
  async callers() {
    const ports = [6379];
    await assert.rejects(run("redis", { network: {} }), { code: "INVALID_OPTION", message: /new Network/ });
    let heard = "";
    const told = new Promise((r) => process.once("uncaughtException", r));
    const vm = await run("redis", {
      ports: { 6379: "[::1]:0" },
      onlog(text) {
        heard += text;
        if (heard === text) throw new Error("the caller's own");
      },
    });
    assert.equal((await told).message, "the caller's own");
    assert.match(heard, /Jerboa kernel/);
    assert.match(vm.address(6379), /^\[::1\]:\d+$/);
    await vm.stop();

    const deaf = (types, work) => {
      const { postMessage } = Worker.prototype;
      const post = function (message, ...rest) {
        if (!types.includes(message.type)) postMessage.call(this, message, ...rest);
      };
      return instead(Worker.prototype, "postMessage", post, work);
    };
    // A thread that hears nothing is ended from outside.
    const lost = await run("redis", { ports });
    const waits = assert.rejects(lost.serves(9999), { code: "STOPPED" });
    await deaf(["kill"], async () => assert.equal((await lost.kill()).code, 137));
    await waits;
    // And one that never says it is up, whether it hears that it is late or not.
    const { on } = Worker.prototype;
    const mute = function (name, listener) {
      return on.call(this, name, name === "message" ? (message) => message.type === "up" || listener(message) : listener);
    };
    await instead(Worker.prototype, "on", mute, async () => {
      const slow = () => assert.rejects(run("redis", { ports, timeout: 1500 }), { code: "START_TIMEOUT", message: /does not answer/ });
      await Promise.all([slow(), deaf(["leave"], slow)]);
    });
    // A thread that ends by an error of its own.
    for (const [code, told] of [["ERR_WORKER_OUT_OF_MEMORY", "OUT_OF_MEMORY"], ["ERR_OTHER", "INTERNAL"]]) {
      const threads = new Set();
      const seen = function (...args) {
        threads.add(this);
        return on.apply(this, args);
      };
      const vm = await instead(Worker.prototype, "on", seen, () => run("redis", { ports }));
      const [thread] = threads;
      thread.emit("error", failure(code));
      await thread.terminate();
      const { code: status, error } = await vm.exited;
      assert.deepEqual([status, error.code, error.cause.code], [137, told, code]);
    }
    assert.deepEqual(list(), []);
  },

  async starts() {
    // A web server without a port, and what is said of it.
    const files = { "/etc/nginx/conf/nginx.conf": "daemon off; master_process off; pid /tmp/x; error_log stderr; events {} http {}" };
    const slow = { files, timeout: 1500 };
    await Promise.all([
      assert.rejects(run("nginx", { ...slow, network: new Network() }), { code: "START_TIMEOUT", message: /does not serve any port/ }),
      assert.rejects(run("nginx", { ...slow, ports: [80] }), { code: "START_TIMEOUT", message: /does not serve 80\/tcp after/ }),
      assert.rejects(run("redis", { ports: { 6379: "192.0.2.1:0" } }), { code: "INVALID_OPTION", message: /cannot publish at 192\.0\.2\.1/ }),
    ]);
    const taken = dgram.createSocket("udp4");
    await new Promise((r) => taken.bind(0, "127.0.0.1", r));
    await assert.rejects(run("coredns", { ports: { "53/udp": taken.address().port } }), { code: "PORT_IN_USE", message: /\["53\/udp"\] for a free one/ });
    taken.close();
    // A machine whose program ran out of memory once it was up.
    const small = await run("redis", { ports: [6379], memory: "48M" });
    const socket = net.connect(small.port, small.host).on("error", () => {});
    socket.write("EVAL \"local t = {} for i = 1, 1e9 do t[i] = tostring(i) .. string.rep('x', 1000) end\" 0\r\n");
    const { error } = await small.exited;
    assert.equal(error.code, "OUT_OF_MEMORY", error.stack);
    await assert.rejects(small.serves(6379), { code: "OUT_OF_MEMORY" });
    assert.throws(() => small.address(6379), { code: "OUT_OF_MEMORY" });
    // Asked to stop before it is up.
    const early = assert.rejects(run("postgres", { ports: [5432] }), { code: "STOPPED" });
    while (!list().length) await sleep(1);
    const [starting] = list();
    assert.throws(() => starting.address(5432), { code: "PORT_NOT_PUBLISHED", message: /Published: none/ });
    const began = performance.now();
    await starting.stop();
    await early;
    assert.ok(performance.now() - began < 1500, "it waited until it was up");
  },
};

let failed = 0;
const names = process.argv.slice(2);
modules = await compiled();
for (const [name, test] of Object.entries(tests)) {
  if (names.length && !names.includes(name)) continue;
  const began = performance.now();
  try {
    await test();
    console.log(`ok    ${name} ${((performance.now() - began) / 1000).toFixed(1)} s`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}: ${error.stack}`);
    await Promise.all(list().map((vm) => vm.kill()));
  }
}
process.exitCode = failed ? 1 : 0;
