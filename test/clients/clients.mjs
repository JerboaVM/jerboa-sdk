// The usual clients against the databases of the SDK, which to them are
// ordinary servers. package.mjs runs it where the package is installed.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { PrismaPg } from "@prisma/adapter-pg";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";
import Redis from "ioredis";
import mysql from "mysql2/promise";
import pg from "pg";
import postgres from "postgres";
import { createClient } from "redis";

import { run } from "@jerboa/sdk";
import { PrismaClient } from "./generated/client.ts";

assert.match(createRequire(import.meta.url).resolve("@jerboa/sdk"), /node_modules/, "not the installed one");

const account = { user: "shop", password: "p'w \"d$", database: "shop" };

async function databases() {
  await using vm = await run("postgres", { ports: [5432], env: { POSTGRES_USER: account.user, POSTGRES_PASSWORD: account.password, POSTGRES_DB: account.database } });
  const where = { host: vm.host, port: vm.port, ...account };

  const pool = new pg.Pool({ ...where, max: 5 });
  await pool.query("create table t (n int primary key, body bytea, at timestamptz default now())");
  const body = Buffer.alloc(3 << 20, "jerboa");
  await pool.query("insert into t (n, body) values ($1, $2)", [1, body]);
  assert.ok((await pool.query("select body from t where n = $1", [1])).rows[0].body.equals(body), "3 MiB in a row");
  await assert.rejects(pool.query("insert into t (n) values (1)"), { code: "23505" });
  const sums = await Promise.all(Array.from({ length: 50 }, (_, i) => pool.query("select $1::int + n as sum from t", [i])));
  assert.deepEqual(sums.map((r) => r.rows[0].sum), Array.from({ length: 50 }, (_, i) => i + 1));
  const client = await pool.connect();
  const heard = new Promise((resolve) => client.once("notification", (m) => resolve(m.payload)));
  await client.query("listen news");
  await pool.query("notify news, 'hello'");
  assert.equal(await heard, "hello");
  await client.query("begin");
  await client.query("delete from t");
  await client.query("rollback");
  assert.equal((await client.query("select count(*)::int as n from t")).rows[0].n, 1);
  client.release();
  console.log("ok    pg");

  const db = postgres({ ...where, max: 3, onnotice() {} });
  await db`create table u (n int, who text)`;
  await db`insert into u ${db(Array.from({ length: 2000 }, (_, n) => ({ n, who: `w${n % 7}` })))}`;
  const seen = [];
  await db`select n from u order by n`.cursor(500, (rows) => void seen.push(rows.length));
  assert.deepEqual(seen, [500, 500, 500, 500]);
  await assert.rejects(db.begin(async (tx) => (await tx`delete from u`, Promise.reject(new Error("mine")))), /mine/);
  assert.equal((await db`select count(*)::int as n from u`)[0].n, 2000);
  await db.end();
  console.log("ok    postgres.js");

  const people = pgTable("people", { id: serial().primaryKey(), name: text().notNull(), age: integer() });
  const orm = drizzle({ client: pool });
  await orm.execute(sql`create table people (id serial primary key, name text not null, age int)`);
  await orm.insert(people).values([{ name: "Ada", age: 36 }, { name: "Alan", age: 41 }]);
  await orm.transaction(async (tx) => void (await tx.update(people).set({ age: 37 }).where(eq(people.name, "Ada"))));
  assert.deepEqual(await orm.select({ age: people.age }).from(people).where(eq(people.name, "Ada")), [{ age: 37 }]);
  console.log("ok    Drizzle");

  await pool.query(`create table "Author" (id serial primary key, name text not null unique);
    create table "Book" (id serial primary key, title text not null, price decimal(65,30) not null, "authorId" int not null references "Author" (id))`);
  const prisma = new PrismaClient({ adapter: new PrismaPg(where) });
  await prisma.author.create({ data: { name: "Ursula", books: { create: [{ title: "Tehanu", price: "9.50" }, { title: "Gifts", price: 7 }] } } });
  const author = await prisma.author.findUniqueOrThrow({ where: { name: "Ursula" }, include: { books: { orderBy: { title: "asc" } } } });
  assert.deepEqual(author.books.map((b) => `${b.title} ${b.price}`), ["Gifts 7", "Tehanu 9.5"]);
  await assert.rejects(prisma.author.create({ data: { name: "Ursula" } }), { code: "P2002" });
  await prisma.$disconnect();
  console.log("ok    Prisma");
  await pool.end();
}

async function caches() {
  await using vm = await run("redis", { ports: [6379], env: { REDIS_PASSWORD: "secret" } });
  const { host, port } = vm;
  const redis = await createClient({ socket: { host, port }, password: "secret" }).connect();
  await redis.set("n", 1);
  assert.deepEqual(await redis.multi().incr("n").hSet("h", { a: "1", b: "2" }).hGetAll("h").exec().then((r) => r[0]), 2);
  const inbox = redis.duplicate();
  await inbox.connect();
  const heard = new Promise((resolve) => inbox.subscribe("news", resolve));
  while (!(await redis.publish("news", "hello")));
  assert.equal(await heard, "hello");
  await Promise.all([redis.close(), inbox.close()]);
  await assert.rejects(createClient({ socket: { host, port, reconnectStrategy: false }, password: "wrong" }).on("error", () => {}).connect(), /WRONGPASS/);
  console.log("ok    redis");

  const io = new Redis({ host, port, password: "secret" });
  const pipeline = io.pipeline();
  for (let i = 0; i < 5000; i++) pipeline.set(`k${i}`, "x".repeat(100));
  assert.ok((await pipeline.exec()).every(([error, reply]) => !error && reply === "OK"));
  let keys = 0;
  for await (const part of io.scanStream({ match: "k*", count: 1000 })) keys += part.length;
  assert.equal(keys, 5000);
  assert.equal(await io.eval("return redis.call('strlen', KEYS[1])", 1, "k7"), 100);
  await io.quit();
  console.log("ok    ioredis");
}

async function mysqls() {
  const { user, password, database } = account;
  await using vm = await run("mysql", { ports: [3306], env: { MYSQL_ROOT_PASSWORD: "root", MYSQL_USER: user, MYSQL_PASSWORD: password, MYSQL_DATABASE: database } });
  const pool = mysql.createPool({ host: vm.host, port: vm.port, user, password, database, connectionLimit: 4, allowPublicKeyRetrieval: true });
  await pool.query("create table t (id int auto_increment primary key, name varchar(50) unique, body longblob)");
  const body = Buffer.alloc(2 << 20, "jerboa");
  const [{ insertId }] = await pool.execute("insert into t (name, body) values (?, ?)", ["ñandú 🦙", body]);
  const [[row]] = await pool.execute("select name, body from t where id = ?", [insertId]);
  assert.equal(row.name, "ñandú 🦙");
  assert.ok(row.body.equals(body));
  await assert.rejects(pool.execute("insert into t (name) values (?)", ["ñandú 🦙"]), { code: "ER_DUP_ENTRY" });
  const connection = await pool.getConnection();
  await connection.beginTransaction();
  await connection.query("delete from t");
  await connection.rollback();
  connection.release();
  assert.equal((await pool.query("select count(*) as n from t"))[0][0].n, 1);
  await pool.end();
  const root = await mysql.createConnection({ host: vm.host, port: vm.port, user: "root", password: "root", ssl: { rejectUnauthorized: false } });
  assert.match((await root.query("select version() as v"))[0][0].v, /^8\./);
  await root.end();
  console.log("ok    mysql2");
}

const results = await Promise.allSettled([databases(), caches(), mysqls()]);
for (const { reason } of results) if (reason) console.log(`FAIL  ${reason.stack}`);
process.exitCode = results.some((r) => r.reason) ? 1 : 0;
