#!/usr/bin/env node
// Tests of the SDK itself, with images of the live registry:
//   node test/sdk.mjs [NAME]...
// The data folders it makes stay in the system's temporary folder.

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { Worker } from "node:worker_threads";

import { JerboaError, Network, list, run } from "../src/index.mjs";
import { Session } from "../src/postgres.mjs";
import { parseDisk, parseRef, resolve } from "../src/registry.mjs";
import { engineFiles, mysqlInit, parseSpec, planInit, render, resolveValues } from "../src/settings.mjs";
import { advice, runtime, unzstd } from "../src/node.mjs";
import { Router } from "../kernel/wasm/net.mjs";
import { parseOptions } from "../src/options.mjs";

const split = (address) => {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at), port: Number(address.slice(at + 1)) };
};

/** Sends bytes to an address and resolves with all that comes until `size`. */
function talk(address, data, size) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(split(address), () => socket.write(data));
    const parts = [];
    let have = 0;
    socket.on("data", (part) => {
      parts.push(part);
      have += part.length;
      if (have >= size) socket.end();
    });
    socket.on("end", () => resolve(Buffer.concat(parts)));
    socket.on("error", reject);
    socket.setTimeout(30_000, () => socket.destroy(new Error(`quiet after ${have} of ${size} bytes`)));
  });
}
const command = (...args) =>
  Buffer.concat([
    Buffer.from(`*${args.length}\r\n`),
    ...args.flatMap((a) => [Buffer.from(`$${a.length}\r\n`), Buffer.from(a), Buffer.from("\r\n")]),
  ]);

const tests = {
  names() {
    assert.deepEqual(parseRef("redis"), {
      registry: "https://registry.jerboa.dev",
      namespace: "jerboa",
      repository: "redis",
      tag: "latest",
      digest: undefined,
      name: "jerboa/redis",
      official: true,
    });
    assert.equal(parseRef("localhost:5000/a/b:1.2").registry, "https://localhost:5000");
    assert.equal(parseRef("localhost:5000/a/b:1.2").tag, "1.2");
    for (const bad of ["", "a/b/c/d", "../x", "A/b", "a:b/c d", "redis@sha256:12", "x:../y", "/a/b", "../a/b", "a b/c/d", "a:99999/b/c"])
      assert.throws(() => parseRef(bad), undefined, bad);
    const disk = (chunks, diskSize) => ({
      toolset: { version: "jerboa-disk/1" },
      diskSize,
      manifest: JSON.stringify({ chunkSize: 1 << 20, chunks }),
    });
    assert.deepEqual(parseDisk(disk(["zero:2"], 2 << 20)), [null, null]);
    assert.throws(() => parseDisk(disk(["zero:99999999999"], 2 << 20)));
    assert.throws(() => parseDisk(disk(["zero:1"], 2 << 20)));
    for (const manifest of [undefined, "{", "null", "7", "{}", `{"chunkSize":${1 << 20}}`, `{"chunkSize":${1 << 20},"chunks":[null]}`])
      assert.throws(() => parseDisk({ ...disk([], 1 << 20), manifest }), { code: "IMAGE_CORRUPT" }, manifest);
  },

  settings() {
    const parse = (spec) => parseSpec(Buffer.from(typeof spec === "string" ? spec : JSON.stringify({ version: 1, ...spec })));
    assert.deepEqual(parse({}), { version: 1, files: [], vars: {} });
    assert.equal(parse({ init: { engine: "mysql" } }).init.engine, "mysql");
    for (const bad of ["{", "null", "[]", { version: 2 }, { files: {} }, { files: [null] }, { files: ["/a/../b"] }, { vars: [] }, { vars: { "A-B": {} } }, '{"version":1,"vars":{"__proto__":{}}}', { vars: { A: null } }, { vars: { A: { default: 7 } } }, { vars: { A: { pattern: "(" } } }, { init: 7 }, { init: { engine: "constructor" } }])
      assert.throws(() => parse(bad), { code: "IMAGE_CORRUPT" }, JSON.stringify(bad));
    const spec = { files: [], vars: { A: { default: "x" }, S: { secret: true }, P: { pattern: "[0-9]+|no", default: "1" } } };
    assert.equal(render("${A} $${A} ${B} $${B} $A", { A: "$&$1${A}" }), "$&$1${A} ${A} ${B} $${B} $A");
    const { values, program } = resolveValues(spec, { S: "hush", OTHER: "o", TWO: "a\nb" });
    assert.deepEqual(values, { A: "x", S: "hush", P: "1" });
    assert.deepEqual(program, { OTHER: "o" });
    assert.throws(() => resolveValues(spec, { P: "1x" }), /P: does not match/);
    assert.throws(
      () => resolveValues(spec, { S: "a\nhush" }),
      (e) => /line break/.test(e.message) && !e.message.includes("hush"),
    );
    assert.throws(() => resolveValues({ files: [], vars: { R: { required: true } } }, {}), /needs R/);
    assert.throws(() => planInit({ engine: "postgres" }, { POSTGRES_USER: "u" }), /POSTGRES_PASSWORD/);
    assert.equal(planInit({ engine: "postgres" }, { X: "1" }), null);
    assert.deepEqual(engineFiles("postgres", []), []);
    assert.deepEqual(engineFiles("mysql", [{ path: "/etc/my.cnf" }]), []); // the run says all of it
    assert.match(new TextDecoder().decode(engineFiles("mysql", [{ path: "/etc/x" }])[0].bytes), /^innodb_flush_method=fsync$/m);
    assert.ok(mysqlInit({ root: "a'\\b" }).includes("IDENTIFIED BY 'a\\'\\\\b';"));
  },

  // Bytes that are not what a digest names never reach a machine.
  async tampered() {
    const real = globalThis.fetch;
    const cache = { get: async () => undefined, put: async () => {} };
    const spoil = (pattern) => {
      globalThis.fetch = async (url, init) => {
        const response = await real(url, init);
        if (!pattern.test(url)) return response;
        const bytes = new Uint8Array(await response.arrayBuffer());
        bytes[bytes.length >> 1] ^= 1;
        return new Response(bytes, { status: response.status });
      };
    };
    try {
      spoil(/\/recipes\//);
      await assert.rejects(resolve("redis", { cache, unzstd }), { code: "IMAGE_CORRUPT" });
      spoil(/\/packs\//);
      const image = await resolve("redis", { cache, unzstd });
      await assert.rejects(image.chunk(image.chunks.findIndex(Boolean)), { code: "IMAGE_CORRUPT" });
    } finally {
      globalThis.fetch = real;
    }
    await assert.rejects(resolve("jerboa/there-is-no-such-image", { cache, unzstd }), { code: "IMAGE_NOT_FOUND" });
  },

  // What a tag named is used for a day, and asked again behind after an hour.
  async tags() {
    const held = new Map();
    const cache = { get: async (key) => held.get(key), put: async (key, bytes) => void held.set(key, bytes) };
    const real = globalThis.fetch;
    let asked = 0;
    let down = false;
    globalThis.fetch = (url, init) => {
      if (down) return Promise.reject(new Error("no network"));
      if (/\/tags\//.test(url)) asked++;
      return real(url, init);
    };
    try {
      const { digest } = await resolve("redis", { cache, unzstd });
      const [key] = [...held.keys()].filter((k) => k.startsWith("name-"));
      const note = () => JSON.parse(new TextDecoder().decode(held.get(key)));
      const set = (note) => held.set(key, new TextEncoder().encode(JSON.stringify(note)));
      assert.equal(asked, 1);
      assert.equal((await resolve("redis", { cache, unzstd })).digest, digest);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(asked, 1, "asked within the hour");
      const at = Date.now() - 2 * 3600 * 1000;
      set({ digest, at });
      assert.equal((await resolve("redis", { cache, unzstd })).digest, digest);
      for (let i = 0; i < 100 && note().at === at; i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(asked === 2 && note().at > at, "it was not asked behind");
      set({ digest: `sha256:${"0".repeat(64)}`, at: Date.now() - 25 * 3600 * 1000 });
      assert.equal((await resolve("redis", { cache, unzstd })).digest, digest, "an old answer was used");
      down = true;
      set({ digest, at: 0 });
      assert.equal((await resolve("redis", { cache, unzstd })).digest, digest, "offline, the last one");
      held.delete(key);
      await assert.rejects(resolve("redis", { cache, unzstd }), { code: "REGISTRY_UNAVAILABLE" });
    } finally {
      globalThis.fetch = real;
    }
  },

  async transfers() {
    const vm = await run("redis", { ports: [6379], memory: "512M" });
    try {
      const address = vm.address(6379);
      const big = crypto.randomBytes(48 << 20);
      let began = performance.now();
      assert.equal((await talk(address, command("SET", "big", big), 5)).toString(), "+OK\r\n");
      const into = performance.now() - began;
      began = performance.now();
      const head = `$${big.length}\r\n`.length;
      const back = await talk(address, command("GET", "big"), head + big.length + 2);
      const out = performance.now() - began;
      assert.ok(back.subarray(head, -2).equals(big), "the bytes that came back differ");
      console.log(`      48 MiB in: ${into.toFixed(0)} ms, out: ${out.toFixed(0)} ms`);
      const many = await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const value = crypto.randomBytes(20_000);
          await talk(address, command("SET", `k${i}`, value), 5);
          const got = await talk(address, command("GET", `k${i}`), 8 + 20_000 + 2);
          return got.subarray(8, -2).equals(value);
        }),
      );
      assert.ok(many.every(Boolean), "100 connections at once");
      // A reader that stops for a while does not lose anything.
      const slow = net.connect(split(address));
      slow.write(command("GET", "big"));
      const parts = [];
      let size = 0;
      await new Promise((r) => setTimeout(r, 1500));
      for await (const part of slow) {
        parts.push(part);
        size += part.length;
        if (size === head + big.length + 2) break;
      }
      assert.ok(Buffer.concat(parts).subarray(head, -2).equals(big), "a slow reader got other bytes");
      // Eight at once, each with more than its window.
      const part8 = big.subarray(0, 8 << 20);
      const put = async (i) => assert.equal(String(await talk(address, command("SET", `p${i}`, part8), 5)), "+OK\r\n");
      const timed = async (work) => {
        const from = performance.now();
        await work();
        return performance.now() - from;
      };
      const oneByOne = async () => {
        for (let i = 0; i < 8; i++) await put(i);
      };
      const before = await timed(oneByOne);
      const together = await timed(() => Promise.all(Array.from({ length: 8 }, (_, i) => put(i))));
      const after = await timed(oneByOne);
      console.log(`      8 connections of 8 MiB at once: ${together.toFixed(0)} ms, one by one: ${before.toFixed(0)} and ${after.toFixed(0)} ms`);
      // One that stalls waits for seconds whatever the computer. Compared
      // with both sides: those of CI change their speed from one moment to
      // the next.
      assert.ok(together < 3000 + 2 * Math.max(before, after), "large writes at once stall");
    } finally {
      await vm.stop();
    }
  },

  async network() {
    const network = new Network({ subnet: "10.77.4.0/24" });
    const web = await run("nginx", { network, name: "web" });
    assert.deepEqual(web.ports, []);
    assert.deepEqual(web.network, { ip: "10.77.4.4", subnet: "10.77.4.0/24" });
    const ports = [9115];
    const probe = await run("blackbox-exporter", { network, name: "probe", ports, outbound: true });
    const shut = await run("blackbox-exporter", { network, ports });
    const alone = await run("blackbox-exporter", { network: new Network({ subnet: "10.77.4.0/24" }), ports });
    try {
      const ask = async (vm, target) => {
        const url = `http://${vm.address(9115)}/probe?module=http_2xx&target=${encodeURIComponent(target)}`;
        return /^probe_success 1$/m.test(await (await fetch(url)).text());
      };
      assert.ok(await ask(probe, "http://web/"), "a machine by its name");
      assert.ok(await ask(probe, `http://${web.network.ip}/`), "a machine by its address");
      assert.ok(await ask(probe, "http://probe:9115/"), "itself by its name");
      assert.ok(await ask(probe, "https://example.com/"), "the Internet, allowed");
      assert.ok(await ask(shut, "http://web/"), "a machine by its name, without the Internet");
      assert.ok(!(await ask(shut, "https://example.com/")), "the Internet, not allowed");
      assert.ok(!(await ask(alone, "http://web/")), "a machine of another network, by its name");
      assert.ok(!(await ask(alone, "http://10.77.4.5:9115/")), "a machine of another network, by its address");
      // A server of this computer is out of reach, by any address of it.
      const server = net.createServer((s) => s.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
      await new Promise((r) => server.listen(0, "0.0.0.0", r));
      const own = Object.values(os.networkInterfaces())
        .flat()
        .filter((a) => a.family === "IPv4")
        .map((a) => a.address);
      for (const addr of ["10.77.4.2", ...own])
        assert.ok(!(await ask(probe, `http://${addr}:${server.address().port}/`)), "this computer was reached");
      server.close();
      await fails(run("nginx", { network, name: "web" }), "NAME_IN_USE");
    } finally {
      await Promise.all([web, probe, shut, alone].map((vm) => vm.stop()));
    }
  },

  subnets() {
    for (const bad of ["10.5.0.0", "10.5.0.1/24", "10.5.0.0/8", "10.5.0.0/30", "8.8.8.0/24", "10.5.0.300/24", 7])
      assert.throws(() => new Network({ subnet: bad }), { code: "INVALID_OPTION" }, String(bad));
    assert.throws(() => new Network({ range: "10.5.0.0/24" }), { code: "INVALID_OPTION" });
    const network = new Network({ subnet: "192.168.7.16/28" });
    const places = [];
    const thread = { postMessage() {} };
    const members = Array.from({ length: 11 }, (_, i) => network.add(`m${i}`, (place) => (places.push(place), thread)));
    assert.deepEqual(places[0], { addr: "192.168.7.20", prefix: 28, gateway: "192.168.7.18", dns: "192.168.7.19" });
    assert.equal(places.at(-1).addr, "192.168.7.30");
    assert.throws(() => network.add("one-more", () => thread), { code: "NETWORK_FULL" });
    members[3].leave();
    assert.equal(network.add("again", () => thread).addr, "192.168.7.23");
  },

  // A machine's frame may be anything: its TCP options end where they like.
  frames() {
    const sent = [];
    const members = new Map();
    const router = new Router({ network: { addr: "10.0.2.4", members, find() {} }, deliver: (frame) => sent.push(frame) });
    const machine = new Router({ network: { addr: "10.0.2.2", members, find() {} }, deliver: (frame) => router.receive(frame) });
    for (const options of [[1, 1, 1, 2], [1, 1, 1, 3], [1, 1, 2, 4], [1, 1, 3, 3], [2, 40, 5, 180], [2, 4, 5, 180]])
      machine.tcp({ addr: [10, 0, 2, 4], port: 80 }, 9, 2, 1, 0, 1000, undefined, options);
    assert.equal(sent.length, 6, "each is answered");
  },

  // Datagrams from this computer, between machines and to the Internet: a
  // name server that asks another one, which asks one of the Internet.
  async udp() {
    const network = new Network();
    const forward = (to) => ({ "/etc/coredns/Corefile": `.:53 {\n  forward . ${to} {\n    prefer_udp\n  }\n  log\n}\n` });
    const files = { "/etc/coredns/Corefile": "first:53 last:53 {\n  forward . 10.0.2.3\n}\nown.test:53 {\n  hosts {\n    192.0.2.7 there.own.test\n  }\n}\n.:53 {\n  forward . 1.1.1.1\n}\n" };
    const last = await run("coredns", { network, name: "last", ports: ["53/udp"], files, outbound: true });
    const first = await run("coredns", { network, name: "first", ports: ["53/udp"], files: forward(last.network.ip) });
    const shut = await run("coredns", { ports: ["53/udp"], files: forward("1.1.1.1") });
    try {
      assert.deepEqual(await lookup(first.address("53/udp"), "there.own.test"), ["192.0.2.7"]);
      assert.ok((await lookup(first.address("53/udp"), "example.com")).length, "the Internet, through another machine");
      for (const vm of [first, last]) assert.deepEqual(await lookup(last.address("53/udp"), vm.name), [vm.network.ip], "the name server of the network");
      assert.deepEqual(await lookup(shut.address("53/udp"), "example.com").catch(() => []), [], "the Internet, not allowed");
    } finally {
      await Promise.all([first, last, shut].map((vm) => vm.stop()));
    }
  },

  async files() {
    const dir = temporary();
    fs.mkdirSync(path.join(dir, "deep/er"), { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "from a folder");
    const big = crypto.randomBytes(9 << 20);
    fs.writeFileSync(path.join(dir, "deep/er/big.bin"), big);
    for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(dir, "deep", `${i}.txt`), `file ${i}`);
    const conf = (greeting) => `daemon off; master_process off; pid /tmp/nginx.pid; error_log stderr; events {} http { access_log off; server { listen 80; root /srv/site; location = /conf { alias /etc/nginx/conf/nginx.conf; } } # ${greeting}\n}`;
    const files = {
      "/etc/nginx/conf/nginx.conf": conf("one"), // the image has it, longer
      "/srv/site": { from: dir },
      "/srv/site/bytes": Uint8Array.of(0, 1, 2, 255),
      "/srv/site/empty": "",
    };
    const [one, two] = await Promise.all([
      run("nginx", { ports: [80], files }),
      run("nginx", { ports: [80], files: { ...files, "/etc/nginx/conf/nginx.conf": conf("two") } }),
    ]);
    try {
      const get = async (vm, name) => Buffer.from(await (await fetch(`http://${vm.address(80)}/${name}`)).arrayBuffer());
      assert.equal(String(await get(one, "conf")), files["/etc/nginx/conf/nginx.conf"]);
      assert.equal(String(await get(two, "conf")), conf("two"));
      assert.equal(String(await get(one, "index.html")), "from a folder");
      assert.equal(String(await get(one, "deep/1499.txt")), "file 1499");
      assert.deepEqual([...(await get(one, "bytes"))], [0, 1, 2, 255]);
      assert.equal((await get(one, "empty")).length, 0);
      assert.ok((await get(one, "deep/er/big.bin")).equals(big));
    } finally {
      await Promise.all([one.stop(), two.stop()]);
    }
    const start = (files) => run("nginx", { ports: [80], files });
    await fails(start({ "/srv": { from: path.join(dir, "none") } }), "FILE_NOT_FOUND", /none does not exist/);
    await fails(start({ "/etc/nginx": "text" }), "INVALID_OPTION", /\/etc\/nginx is a directory/);
    await fails(start({ "/etc/nginx/conf/nginx.conf/x": "text" }), "INVALID_OPTION", /a file on the way/);
    await fails(start({ "/srv/big": new Uint8Array(120 << 20) }), "DISK_FULL");
    fs.symlinkSync(dir, path.join(dir, "loop"));
    await fails(start({ "/srv/site": { from: dir } }), "INVALID_OPTION", /links to a folder it is in/);
    // One that the image would make from env: the run's goes first.
    const vm = await run("redis", { ports: [6379], env: { REDIS_PASSWORD: "x" }, files: { "/etc/redis/redis.conf": "bind 0.0.0.0\nprotected-mode no\nsave \"\"\n" } });
    assert.equal(String(await talk(vm.address(6379), command("PING"), 7)), "+PONG\r\n");
    await vm.stop();
  },

  // What is kept is apart from the image: another version goes on with it.
  async data() {
    const folder = path.join(temporary(), "vectors");
    const ask = async (vm, path, method, body) => {
      const answer = await fetch(`http://${vm.address(6333)}/collections/kept${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
      assert.ok(answer.ok, await answer.clone().text());
      return (await answer.json()).result;
    };
    const add = (vm, id) => ask(vm, "/points?wait=true", "PUT", { points: [{ id, vector: [id, 1] }] });
    const count = async (vm) => (await ask(vm, "/points/count", "POST", { exact: true })).count;
    const ports = [6333];
    const vm = await run("qdrant:1.19.2", { ports, data: folder });
    assert.deepEqual(vm.data, [{ path: "/var/lib/qdrant/storage", folder }]);
    await ask(vm, "", "PUT", { vectors: { size: 2, distance: "Dot" } });
    await add(vm, 1);
    await fails(run("qdrant", { ports, data: folder }), "DATA_IN_USE");
    await vm.stop();
    const newer = await run("qdrant:1.20.0", { ports, data: { "/var/lib/qdrant/storage": { folder, size: "20G" } } });
    assert.notEqual(newer.image.digest, vm.image.digest);
    assert.equal(await count(newer), 1);
    await add(newer, 2);
    await newer.kill();
    const last = await run("qdrant:1.20.0", { ports, data: folder });
    assert.equal(await count(last), 2);
    await last.stop();
    assert.deepEqual(fs.readdirSync(folder).sort(), ["disk", "volume.json"]);
    const { size, blocks } = fs.statSync(path.join(folder, "disk"));
    assert.ok(size === 16 * 2 ** 30 && blocks * 512 < 2 ** 30, `a volume of ${size} bytes takes ${blocks * 512}`);
    await fails(run("qdrant", { ports, data: { "/other": folder } }), "DATA_INCOMPATIBLE", /it keeps \/var\/lib\/qdrant\/storage, not \/other/);

    // Redis, with the configuration that README.md tells.
    const kept = path.join(temporary(), "redis");
    const start = () => run("redis", { ports: [6379], data: { "/data": kept }, files: { "/etc/redis/redis.conf": "bind 0.0.0.0\nprotected-mode no\ndir /data\nappendonly yes\nappendfsync always\n" } });
    const first = await start();
    assert.equal(String(await talk(first.address(6379), command("SET", "a", "kept"), 5)), "+OK\r\n");
    await first.kill();
    const second = await start();
    assert.equal(String(await talk(second.address(6379), command("GET", "a"), 10)), "$4\r\nkept\r\n");
    await second.stop();

    // Folders that are not the SDK's are left as they are.
    const mine = temporary();
    fs.writeFileSync(path.join(mine, "notes.txt"), "mine");
    await fails(run("qdrant", { ports, data: mine }), "DATA_INCOMPATIBLE", /files that are not the SDK's/);
    assert.deepEqual(fs.readdirSync(mine), ["notes.txt"]);
    const older = temporary();
    fs.writeFileSync(path.join(older, "image.json"), "{}");
    await fails(run("qdrant", { ports, data: older }), "DATA_INCOMPATIBLE", /older version of the SDK/);
  },

  // A database: made once with the settings, kept through a power cut, and
  // not opened by another major version of it.
  async database() {
    const folder = path.join(temporary(), "pg");
    const env = { POSTGRES_PASSWORD: "one", POSTGRES_USER: "shop" };
    const ports = [5432];
    const [newest, older] = ["19.0", "18.7"];
    const query = async (vm, password, sql) => {
      const socket = net.connect(split(vm.address(5432)));
      const connection = { write: (b) => socket.write(b), consumed() {}, end: () => socket.end() };
      const session = new Session(connection);
      socket.on("data", (b) => connection.ondata(new Uint8Array(b)));
      socket.on("close", () => connection.onclose());
      socket.on("error", (e) => connection.onclose(e));
      await session.login("shop", password, "shop");
      await session.run(sql);
      session.close();
    };
    let vm = await run(`postgres:${older}`, { ports, env, data: folder });
    await query(vm, "one", "create table t (n int); insert into t select generate_series(1, 1000)");
    await vm.kill();
    // The password of the first run stays, as in the official image.
    vm = await run(`postgres:${older}`, { ports, env: { ...env, POSTGRES_PASSWORD: "two" }, data: folder });
    await query(vm, "one", "do $$ begin if (select count(*) from t) <> 1000 then raise 'lost'; end if; end $$");
    await assert.rejects(query(vm, "two", "select 1"), { code: "28P01" });
    await vm.stop();
    await fails(run(`postgres:${newest}`, { ports, env, data: folder }), "DATA_INCOMPATIBLE", /pg_dump/);
    // Cut right before it was noted that it was set up: it is as it was.
    const note = path.join(folder, "volume.json");
    fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, "utf8")), initialized: false }));
    vm = await run(`postgres:${older}`, { ports, env, data: folder });
    await query(vm, "one", "select * from t");
    await vm.stop();
    assert.equal(JSON.parse(fs.readFileSync(note, "utf8")).initialized, true);
    // On a network, without a port or a password, it is up once it answers.
    vm = await run("postgres", { network: new Network() });
    assert.deepEqual([vm.ports, vm.state], [[], "running"]);
    await vm.stop();
  },

  // MySQL makes its accounts before it listens, and only the first time.
  async mysql() {
    const folder = path.join(temporary(), "my");
    const env = { MYSQL_ROOT_PASSWORD: "r'oot", MYSQL_USER: "shop", MYSQL_PASSWORD: "one", MYSQL_DATABASE: "shop" };
    const start = () => run("mysql", { ports: [3306], env, data: folder });
    const greeting = async (vm) => String(await talk(vm.address(3306), "", 5));
    let vm = await start();
    assert.match(await greeting(vm), /8\.4\.\d+/);
    assert.ok(!vm.logs.includes(env.MYSQL_ROOT_PASSWORD), "the password is in the output");
    await vm.kill();
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder, "volume.json"), "utf8")).initialized, true);
    vm = await start();
    assert.match(await greeting(vm), /8\.4\.\d+/);
    assert.equal((await vm.stop()).code, 0);
    vm = await run("mysql", { ports: [3306] });
    await vm.stop();
  },

  // One thread of Go's spins until another stops, which may wait for the
  // disk: the machine has to let it come. It hung about one time in twenty.
  async spinning() {
    let left = 60;
    let slowest = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (left-- > 0) {
          // One that hangs never comes: a slow computer has time to spare.
          const vm = await run("traefik", { ports: [80], timeout: 60_000 });
          slowest = Math.max(slowest, vm.bootMs);
          await vm.kill();
        }
      }),
    );
    console.log(`      60 starts, four at once: the slowest in ${slowest} ms`);
  },

  // What a machine does holds neither this thread nor another machine.
  async threads() {
    const [busy, other] = await Promise.all([run("redis", { ports: [6379] }), run("redis", { ports: [6379] })]);
    assert.notEqual(busy.id, other.id);
    assert.equal(list().length, 2);
    const work = net.connect(split(busy.address(6379)));
    let done = false;
    const cut = new Promise((r) => work.once("close", r).on("error", () => {}));
    work.once("data", () => (done = true));
    work.write(command("EVAL", "local n = 0 for i = 1, 30000000 do n = n + i % 7 end return n", "0"));
    let held = 0;
    let slowest = 0;
    for (const began = performance.now(); performance.now() - began < 1000; ) {
      const at = performance.now();
      await new Promise((r) => setImmediate(r));
      held = Math.max(held, performance.now() - at);
      const asked = performance.now();
      await talk(other.address(6379), command("PING"), 7);
      slowest = Math.max(slowest, performance.now() - asked);
    }
    assert.ok(!done, "the work was too short to tell");
    console.log(`      beside a busy machine: this thread held ${held.toFixed(1)} ms at most, another answered in ${slowest.toFixed(1)} ms at most`);
    // Behind the busy one it would wait for the whole second; the slowest
    // computers of CI take 200 ms by themselves.
    assert.ok(held < 100 && slowest < 500);
    const began = performance.now();
    assert.equal((await busy.kill()).code, 137);
    assert.ok(performance.now() - began < 3000, "a busy machine is ended");
    await cut;
    await other.stop();
    assert.deepEqual(list(), []);
  },

  // What a program reads of a machine, and how one ends with its block.
  async machine() {
    let vm;
    {
      await using redis = await run("redis", { ports: { 6379: 0 }, memory: "300M", name: "cache" });
      vm = redis;
      assert.match(vm.id, /^[0-9a-f]{8}$/);
      assert.equal(vm.name, "cache");
      assert.equal(vm.state, "running");
      assert.equal(vm.memory, 300 << 20);
      assert.match(vm.image.digest, /^sha256:/);
      assert.deepEqual(vm.ports, [{ guest: 6379, protocol: "tcp", host: "127.0.0.1", port: vm.port }]);
      assert.equal(vm.address(6379), `${vm.host}:${vm.port}`);
      assert.throws(() => vm.address(80), { code: "PORT_NOT_PUBLISHED" });
      assert.ok(vm.bootMs > 0 && vm.startedAt instanceof Date && vm.logs.includes("Jerboa kernel"));
      await vm.serves(6379);
    }
    assert.equal(vm.state, "stopped");
    assert.deepEqual(vm.ports, []);
    assert.equal(vm.host, undefined);
    const { code, error } = await vm.exited;
    assert.equal(code, 0);
    assert.equal(error, undefined);
    assert.deepEqual(await vm.stop(), await vm.exited); // again does nothing
    await fails(vm.serves(6379), "STOPPED");
    await assert.rejects(async () => {
      await using redis = await run("redis", { ports: [6379] });
      vm = redis;
      throw new Error("the block's own");
    }, /the block's own/);
    assert.equal(vm.state, "stopped");
  },

  // Every thread ends by itself: ended from outside while it begins to
  // decompress, Node 24 aborts the whole program.
  async endings() {
    const { terminate } = Worker.prototype;
    let ended = 0;
    Worker.prototype.terminate = function () {
      ended++;
      return terminate.call(this);
    };
    try {
      const ports = [6379];
      await (await run("redis", { ports })).stop();
      await (await run("redis", { ports })).kill();
      await fails(run("redis", { ports: [1], timeout: 500 }), "START_TIMEOUT");
      await fails(run("there-is-no-such-image", { ports }), "IMAGE_NOT_FOUND");
      // One that is not up yet, nor known to be.
      const early = fails(run("redis", { ports, cache: temporary() }), "STOPPED");
      while (!list().length) await new Promise((r) => setImmediate(r));
      const began = performance.now();
      await list()[0].kill();
      await early;
      assert.ok(performance.now() - began < 1500, "one that starts is ended at once");
      assert.equal(ended, 0, "a thread was ended from outside");
    } finally {
      Worker.prototype.terminate = terminate;
    }
  },

  runtimes() {
    assert.equal(runtime({ node: "24.20.0" }), "Node 24.20.0");
    assert.equal(runtime({ node: "24.3.0", bun: "1.5.0" }), "Bun 1.5.0");
    assert.match(advice({ node: "22.0.0" }), /Node 24.20/);
    assert.match(advice({ node: "24.3.0", bun: "1.5.0" }), /BUN_JSC_useWasmMemory64=1/);
  },

  // What is wrong with the options is told before anything starts.
  options() {
    const ref = parseRef("redis");
    const bad = (options, code = "INVALID_OPTION", text, image = ref) =>
      assert.throws(
        () => parseOptions(options, image),
        (e) => e instanceof JerboaError && e.code === code && (!text || text.test(e.message)) && !e.message.includes("hush"),
        JSON.stringify(options),
      );
    const ports = [6379];
    bad({}, "PORTS_REQUIRED");
    bad({ ports: [] }, "PORTS_REQUIRED");
    bad({ ports, memory: "512" }, "INVALID_OPTION", /has no unit. Write "512M"/);
    bad({ ports, memory: 512 }, "INVALID_OPTION", /has no unit. Write "512M"/);
    for (const memory of ["lots", "0M", "1.5G", -1, null]) bad({ ports, memory });
    bad({ ports, internet: true }, "INVALID_OPTION", /now called outbound/);
    bad({ ports, prots: 1 }, "INVALID_OPTION", /prots is not an option/);
    for (const p of [["x"], [0], [70000], [6379, "6379/tcp"], { 6379: "here" }, { 6379: 70000 }, 6379, "6379"]) bad({ ports: p });
    for (const name of ["Web", "a.b", "-a", "", 7]) bad({ ports, name });
    for (const env of [{ "A=B": "hush" }, { A: { hush: 1 } }, ["hush"]]) bad({ ports, env });
    for (const files of [{ "etc/x": "" }, { "/a/../b": "" }, { "/": "" }, { "/.jerboa/x": "" }, { "/a": 7 }, { "/a": { from: 7 } }, { "/a": { from: "b", to: "c" } }]) bad({ ports, files });
    bad({ ports, data: "./x" }, "INVALID_OPTION", /not known to keep data/);
    assert.equal(parseOptions({ ports, data: "./x" }, parseRef("mongodb")).data[0].path, "/data/db");
    bad({ ports, data: "./x" }, "INVALID_OPTION", /say which directory/, parseRef("me/thing"));
    bad({ ports, data: { "/d": { folder: "x", size: "20" } } }, "INVALID_OPTION", /no unit/);
    bad({ ports, data: { "/d": "./x" }, files: { "/d/f": "" } }, "INVALID_OPTION", /which data keeps/);
    bad({ ports, timeout: "1" });
    assert.deepEqual(parseOptions({ ports: { "53/udp": "[::1]:5353", 80: 8080 } }, ref).ports, [
      { key: "80/tcp", host: 8080, addr: "127.0.0.1" },
      { key: "53/udp", host: 5353, addr: "::1" },
    ]);
    assert.equal(parseOptions({ ports, data: "./x" }, parseRef("postgres:18")).data[0].path, "/var/lib/postgresql/data");
    assert.equal(parseOptions({ network: new Network() }, ref).ports.length, 0);
  },

  async failures() {
    // A port that is taken, and one nobody serves.
    const taken = net.createServer();
    await new Promise((r) => taken.listen(0, "127.0.0.1", r));
    await fails(run("redis", { ports: { 6379: taken.address().port } }), "PORT_IN_USE");
    taken.close();
    await fails(run("redis", { ports: [1234, 6379], timeout: 2000 }), "START_TIMEOUT", /does not serve 1234\/tcp \(it does 6379\/tcp\) after 2 s/);
    await fails(run("redis", { ports: [6379], memory: "8M" }), "OUT_OF_MEMORY", /memory: "256M"/);
    await fails(run("redis", { ports: [6379], memory: "4M" }), "OUT_OF_MEMORY", /memory: "256M"/);
    await fails(run("postgres", { ports: [5432], env: { POSTGRES_USER: "x" } }), "ENV_REQUIRED", /POSTGRES_PASSWORD/);
    await fails(run("Redis", { ports: [6379] }), "INVALID_IMAGE_NAME");
    await fails(run("there-is-no-such-image", { ports: [6379] }), "IMAGE_NOT_FOUND");
    await fails(run(`redis@sha256:${"0".repeat(64)}`, { ports: [6379] }), "IMAGE_NOT_FOUND");
    await fails(run("localhost:1/a/b", { ports: [6379] }), "REGISTRY_UNAVAILABLE");
    // A program that does not start says why.
    const error = await fails(run("nginx", { ports: [80], files: { "/etc/nginx/conf/nginx.conf": "nonsense" } }), "SERVICE_EXITED", /unexpected end of file/);
    assert.equal(error.exitCode, 1);
    assert.equal(error.image, "jerboa/nginx");
    assert.match(error.logs, /Jerboa kernel/);
    // One that ends fails what waits for it.
    const vm = await run("redis", { ports: [6379] });
    const waits = fails(vm.serves(9999), "STOPPED");
    await vm.kill();
    await waits;
    // One that ends by itself says so.
    const alone = await run("redis", { ports: [6379] });
    await talk(alone.address(6379), command("SHUTDOWN"), 1).catch(() => {});
    assert.equal((await alone.exited).code, 0);
    assert.throws(() => alone.address(6379), { code: "SERVICE_EXITED" });
    assert.deepEqual(list(), []);
  },
};

/** The error of a run that has to fail, once it is the one expected. */
async function fails(promise, code, text = /./) {
  const error = await promise.then(
    async (vm) => {
      await vm?.kill?.();
      throw new Error(`it did not fail with ${code}`);
    },
    (e) => e,
  );
  if (!(error instanceof JerboaError) || error.code !== code || !text.test(error.message)) throw new Error(`not ${code} ${text}`, { cause: error });
  return error;
}
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-sdk-"));

/** The addresses a name server gives for a name, over UDP. */
function lookup(server, name) {
  const labels = name.split(".").flatMap((l) => [l.length, ...Buffer.from(l)]);
  const query = Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
  const { host, port } = split(server);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const timer = setTimeout(() => (socket.close(), reject(new Error(`no answer for ${name}`))), 5000);
    socket.on("message", (reply) => {
      clearTimeout(timer);
      socket.close();
      const found = [];
      let at = query.length;
      for (let i = reply.readUInt16BE(6); i > 0; i--) {
        while (reply[at] && reply[at] < 192) at += 1 + reply[at];
        at += reply[at] ? 2 : 1;
        const size = reply.readUInt16BE(at + 8);
        if (reply.readUInt16BE(at) === 1) found.push(reply.subarray(at + 10, at + 14).join("."));
        at += 10 + size;
      }
      resolve(found);
    });
    socket.send(query, port, host);
  });
}

let failed = 0;
const names = process.argv.slice(2);
for (const [name, test] of Object.entries(tests)) {
  if (names.length && !names.includes(name)) continue;
  const began = performance.now();
  try {
    await test();
    console.log(`ok    ${name} ${((performance.now() - began) / 1000).toFixed(1)} s`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}: ${error.stack}`);
    // What it left running would fail the next ones, and never let this end.
    await Promise.all(list().map((vm) => vm.kill()));
  }
}
// Nothing is left open: the process ends by itself.
process.exitCode = failed ? 1 : 0;
