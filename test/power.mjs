#!/usr/bin/env node
// Cuts the power of databases while they write, again and again on the same
// folder, and looks for what they had confirmed:
//
//   node test/power.mjs ENGINE [MINUTES] [SEED]     redis, postgres or mysql
//
// The process that runs the machine is killed at any moment, also while the
// database recovers from the last time. The computer of the test does not
// lose its power, so what a real cut would lose is taken away afterwards:
// power-disk.mjs notes what was written and not yet forced to the disk, and
// each of those blocks goes back to any of the contents it has had since.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

import { run } from "../src/index.mjs";
import { Session } from "../src/postgres.mjs";
import { random } from "./random.mjs";

const BLOCK = 4096;
const PASSWORD = "power";
const LANES = 4;
/** Writes to a volume before another one takes its place: they fit in memory. */
const ENOUGH = 40_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (address) => ({ host: address.split(":")[0], port: Number(address.split(":")[1]) });

/** A connection to Redis: ask(...words) resolves with a simple answer. */
async function redis(address) {
  const socket = net.connect(at(address));
  socket.on("error", () => {});
  await once(socket, "connect");
  const lines = readline.createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    async ask(...words) {
      socket.write(`*${words.length}\r\n${words.map((w) => `$${Buffer.byteLength(String(w))}\r\n${w}\r\n`).join("")}`);
      const { value, done } = await lines.next();
      if (done) throw new Error("closed");
      if (value[0] === "-") throw new Error(value);
      return value.slice(1);
    },
    close: () => socket.destroy(),
  };
}

async function postgres(address) {
  const socket = net.connect(at(address));
  socket.on("error", () => {});
  await once(socket, "connect");
  const connection = { write: (bytes) => socket.write(bytes), consumed() {}, end: () => socket.end() };
  const session = new Session(connection);
  socket.on("data", (bytes) => connection.ondata(new Uint8Array(bytes)));
  socket.on("close", () => connection.onclose());
  await session.login("postgres", PASSWORD, "postgres");
  return { ask: (sql) => session.run(sql), close: () => socket.destroy() };
}

/** Through the mysql program: a statement is done when what follows it prints. */
async function mysql(address) {
  const { host, port } = at(address);
  const child = spawn("mysql", ["--protocol=TCP", "-h", host, "-P", port, "-uroot", "-N", "-B", "--unbuffered"], {
    env: { ...process.env, MYSQL_PWD: PASSWORD },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let said = "";
  child.on("error", (error) => (said += error.message));
  child.stderr.on("data", (text) => (said += text));
  child.stdin.on("error", () => {});
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const connection = {
    async ask(sql) {
      child.stdin.write(`${sql}; select 'done';\n`);
      let answer;
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error(said || "closed");
        if (value === "done") return answer;
        answer = value;
      }
    },
    close: () => child.kill("SIGKILL"),
  };
  await connection.ask("select 1");
  return connection;
}

const text = (lane, n) => `${lane}-${n}-`.repeat(1 + ((n * 37) % 200));
const engines = {
  redis: {
    port: 6379,
    options: (folder) => ({
      files: { "/etc/redis/redis.conf": 'bind 0.0.0.0\nprotected-mode no\nsave ""\ndir /data\nappendonly yes\nappendfsync always\nauto-aof-rewrite-percentage 0\n' },
      data: { "/data": folder },
    }),
    connect: redis,
    async prepare(c) {
      // It takes connections before it has read what it kept.
      for (const until = Date.now() + 60_000; ; await sleep(20))
        try {
          return await c.ask("PING");
        } catch (error) {
          if (!error.message.startsWith("-LOADING") || Date.now() > until) throw error;
        }
    },
    write: (c, lane, n) => c.ask("SET", `${lane}:${n}`, text(lane, n)),
    async check(c, lane, last) {
      for (let n = 1; n <= last; n++) {
        const size = await c.ask("STRLEN", `${lane}:${n}`);
        if (Number(size) !== text(lane, n).length) return `${lane}:${n} has ${size} bytes`;
      }
    },
  },
  postgres: {
    port: 5432,
    options: (folder) => ({ env: { POSTGRES_PASSWORD: PASSWORD }, data: folder }),
    connect: postgres,
    prepare: (c) => c.ask("create table if not exists kept (lane int, n int, t text, primary key (lane, n))"),
    write: (c, lane, n) => c.ask(`insert into kept values (${lane}, ${n}, '${text(lane, n)}') on conflict (lane, n) do update set t = excluded.t`),
    // Every row of the table, and those of the index.
    check: (c, lane, last) =>
      c
        .ask(
          `do $$ declare a int; b int; begin
            select count(*) into a from kept where lane = ${lane} and n <= ${last} and t = repeat(lane || '-' || n || '-', 1 + (n * 37) % 200);
            set local enable_seqscan = off;
            select count(*) into b from kept where lane = ${lane} and n <= ${last};
            if a <> ${last} or b <> ${last} then raise 'rows: % whole, % in the index', a, b; end if; end $$`,
        )
        .then(() => undefined, (error) => error.message),
  },
  mysql: {
    port: 3306,
    options: (folder) => ({ env: { MYSQL_ROOT_PASSWORD: PASSWORD }, data: folder }),
    connect: mysql,
    async prepare(c) {
      const how = await c.ask("select @@innodb_flush_method");
      if (how !== "fsync") throw new Error(`it writes with ${how}`);
      await c.ask("create database if not exists power; create table if not exists power.kept (lane int, n int, t text, primary key (lane, n)) engine=InnoDB");
    },
    write: (c, lane, n) => c.ask(`replace into power.kept values (${lane}, ${n}, '${text(lane, n)}')`),
    async check(c, lane, last) {
      const whole = await c.ask(`select count(*) from power.kept where lane = ${lane} and n <= ${last} and t = repeat(concat(lane, '-', n, '-'), 1 + (n * 37) % 200)`);
      if (Number(whole) !== last) return `${whole} whole rows`;
    },
  },
};

const [what, ...rest] = process.argv.slice(2);
if (what === "machine") {
  // The process that is killed.
  const [name, folder] = rest;
  const { port, options } = engines[name];
  const vm = await run(name, { ports: [port], timeout: 120_000, ...options(folder) });
  console.log(vm.address(port));
  const { code, error } = await vm.exited;
  console.error(`it ended by itself with ${code}: ${error?.message}\n${vm.logs}`);
  process.exit(1);
}

const engine = engines[what];
if (!engine) {
  console.error("usage: power.mjs redis|postgres|mysql [MINUTES] [SEED]");
  process.exit(2);
}
const minutes = Number(rest[0] ?? 1);
const seed = Number(rest[1] ?? Date.now() % 2 ** 31);
const { below, chance } = random(seed);
let folder;
let disk;
let undo;
function another() {
  if (folder) fs.rmSync(path.dirname(folder), { recursive: true, force: true });
  folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-power-")), "data");
  disk = path.join(folder, "disk");
  undo = path.join(folder, ".undo");
}
another();
console.log(`${what}, seed ${seed}`);

function start() {
  const preload = pathToFileURL(path.join(import.meta.dirname, "power-disk.mjs")).href;
  const child = spawn(process.execPath, [...process.execArgv, "--import", preload, import.meta.filename, "machine", what, folder], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  child.stderr.on("data", (t) => (said = (said + t).slice(-8000)));
  const ended = new Promise((resolve) => child.on("close", resolve));
  process.once("exit", () => child.kill("SIGKILL"));
  const address = Promise.race([
    once(child.stdout, "data").then(([t]) => String(t).trim()),
    ended.then(() => {
      throw new Error(`the machine ended: ${said}`);
    }),
  ]);
  address.catch(() => {});
  return { address, said: () => said, cut: async () => (child.kill("SIGKILL"), ended) };
}

/** Takes from the disk what a power cut could have. Resolves with how many blocks. */
function lose() {
  if (!fs.existsSync(undo)) return 0;
  const log = fs.readFileSync(undo);
  const had = new Map(); // block -> what it had before each write
  for (let i = 0; i + 16 <= log.length; ) {
    const [offset, size] = [Number(log.readBigUInt64LE(i)), Number(log.readBigUInt64LE(i + 8))];
    if (i + 16 + size > log.length) break; // killed before that write
    for (let n = 0; n < size; n += BLOCK) {
      const block = offset + n;
      if (!had.has(block)) had.set(block, []);
      had.get(block).push(log.subarray(i + 16 + n, i + 16 + n + BLOCK));
    }
    i += 16 + size;
  }
  let lost = 0;
  // Some cuts lose nothing or everything, as a disk with or without a battery.
  const share = [0, 1, 0.5, 0.1][below(4)];
  const fd = fs.openSync(disk, "r+");
  for (const [block, versions] of had) {
    if (!chance(share)) continue;
    const before = share === 1 ? versions[0] : versions[below(versions.length)];
    fs.writeSync(fd, before, 0, before.length, block);
    lost++;
  }
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.rmSync(undo);
  return lost;
}

process.setMaxListeners(0);
const confirmed = Array(LANES).fill(0);
let cuts = 0;
let early = 0;
let lost = 0;
let volumes = 1;
let total = 0;
const until = Date.now() + minutes * 60_000;
try {
  for (let round = 0; ; round++) {
    const last = Date.now() > until && cuts > 0;
    const machine = start();
    if (!last && cuts && chance(0.25)) {
      // While it starts, and recovers.
      await Promise.race([sleep(below(1500)), machine.address.catch(() => {})]);
      await machine.cut();
      early++;
      if (fs.existsSync(disk)) lost += lose();
      continue;
    }
    const address = await machine.address;
    const lanes = await Promise.all(confirmed.map(() => engine.connect(address)));
    await engine.prepare(lanes[0]);
    const wrong = (await Promise.all(lanes.map((c, lane) => engine.check(c, lane, confirmed[lane])))).map((w, lane) => w && `lane ${lane}, ${confirmed[lane]} confirmed: ${w}`).filter(Boolean);
    if (wrong.length) throw new Error(`lost after cut ${cuts + early}: ${wrong.join("; ")}`);
    const whole = confirmed.reduce((a, b) => a + b);
    if (last || whole > ENOUGH) {
      total += whole;
      await machine.cut();
      for (const c of lanes) c.close();
      if (last) break;
      another();
      volumes++;
      confirmed.fill(0);
      continue;
    }
    let cutting = false;
    const writers = lanes.map(async (c, lane) => {
      try {
        for (;;) {
          await engine.write(c, lane, confirmed[lane] + 1);
          confirmed[lane]++;
        }
      } catch (error) {
        if (!cutting) throw new Error(`the machine did not go on: ${error.message}\n${machine.said()}`);
      }
    });
    await Promise.race([sleep(100 + below(4000)), ...writers]);
    cutting = true;
    await machine.cut();
    for (const c of lanes) c.close();
    await Promise.all(writers);
    cuts++;
    lost += lose();
  }
  if (!total) throw new Error("nothing was written: the test proves nothing");
  console.log(`ok    ${cuts} cuts while it wrote and ${early} while it started; ${lost} blocks lost; ${total} writes confirmed on ${volumes} volumes, all there`);
  fs.rmSync(path.dirname(folder), { recursive: true, force: true });
  process.exit(0);
} catch (error) {
  console.log(`FAIL  ${what}, seed ${seed}: ${error.stack}\nthe volume is in ${folder}`);
  process.exit(1);
}
