// A small shop whose services are Jerboa images on the wasm kernel, each in a
// thread of this process:
//   pnpm install && pnpm start      http://127.0.0.1:8700
//
// The drivers are the usual ones: to them these are ordinary servers.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import nodemailer from "nodemailer";
import pg from "pg";
import { createClient } from "redis";

import { run } from "../src/index.mjs";

const here = import.meta.dirname;
const PORT = Number(process.env.PORT ?? 8700);
const folder = (name) => path.join(here, "data", name);

// ------------------------------------------------------------- machines

const machines = {
  postgres: {
    image: "jerboa/postgres",
    does: "Productos y pedidos",
    keeps: "Conserva cada pedido confirmado, también tras un corte.",
    options: { ports: [5432], data: folder("postgres"), env: { POSTGRES_PASSWORD: "shop", POSTGRES_USER: "shop", POSTGRES_DB: "shop" } },
    async open(vm) {
      const { host, port } = vm;
      const pool = new pg.Pool({ host, port, user: "shop", password: "shop", database: "shop", max: 5, connectionTimeoutMillis: 5000 });
      pool.on("error", () => {});
      await pool.query(`
        create table if not exists products (id int primary key, name text not null, cents int not null, stock int not null check (stock >= 0));
        create table if not exists orders (id serial primary key, product int not null references products, email text not null, at timestamptz not null default now());
        insert into products values (1, 'Teclado mecánico', 8900, 25), (2, 'Ratón inalámbrico', 3450, 40),
          (3, 'Lámpara de escritorio', 2700, 12), (4, 'Soporte para portátil', 4200, 8), (5, 'Auriculares', 12900, 15), (6, 'Cable USB-C', 990, 100)
          on conflict do nothing`);
      return { use: pool, close: () => pool.end() };
    },
  },
  redis: {
    image: "jerboa/redis",
    does: "Caché del catálogo y visitas",
    keeps: "Solo en memoria: se vacía al apagarse.",
    options: { ports: [6379], env: { REDIS_PASSWORD: "shop" } },
    async open(vm) {
      const client = createClient({ url: `redis://:shop@${vm.address(6379)}`, disableOfflineQueue: true, socket: { reconnectStrategy: false } });
      client.on("error", () => {});
      await client.connect();
      return { use: client, close: () => client.destroy() };
    },
  },
  mailpit: {
    image: "jerboa/mailpit",
    does: "Correos de confirmación",
    keeps: "Conserva los correos, pero un corte puede perder los de los últimos segundos.",
    options: { ports: [1025, 8025], data: folder("mailpit") },
    async open(vm) {
      const { host, port } = vm; // of 1025, the first it publishes
      const mail = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true });
      return { use: mail, close: () => mail.close() };
    },
  },
};

async function up(name) {
  const m = machines[name];
  m.state = "arrancando";
  m.error = undefined;
  const began = performance.now();
  try {
    const vm = await run(m.image, m.options);
    m.ms = Math.round(performance.now() - began);
    m.vm = vm;
    m.service = await m.open(vm);
    m.state = "en marcha";
    console.log(`${name}: up in ${m.ms} ms at ${vm.ports.map((p) => `${p.host}:${p.port}`).join(", ")}`);
  } catch (error) {
    await m.vm?.kill();
    m.vm = undefined;
    m.state = "parada";
    m.error = error.message.split("\n")[0];
    console.error(`${name}: ${error.message}`);
  }
}

async function down(name, how) {
  const m = machines[name];
  const { vm, service } = m;
  m.state = "parando";
  m.vm = m.service = undefined;
  // Postgres waits for its clients to leave before it ends.
  const close = () => Promise.resolve(service?.close()).catch(() => {});
  if (how === "stop") await close();
  await vm[how]();
  if (how !== "stop") await close();
  m.state = "parada";
  console.log(`${name}: ${how}`);
}

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const service = (name) => {
  if (!machines[name].service) throw new Problem(503, `${name} no está en marcha`);
  return machines[name].service.use;
};

// ----------------------------------------------------------------- shop

async function catalogue() {
  const began = performance.now();
  // Without the cache the shop goes on, only slower.
  const cache = machines.redis.service?.use;
  const held = await cache?.get("catalogue").catch(() => null);
  const products = held ? JSON.parse(held) : (await service("postgres").query("select * from products order by id")).rows;
  if (!held) await cache?.set("catalogue", JSON.stringify(products), { EX: 30 }).catch(() => {});
  return { products, from: held ? "Redis" : "Postgres", ms: performance.now() - began };
}

async function order({ product, email }) {
  if (!Number.isInteger(product) || typeof email !== "string" || !/^[^\s@<>",;]+@[^\s@<>",;]+$/.test(email) || email.length > 200)
    throw new Problem(400, "Falta un producto o un correo válido");
  const db = await service("postgres").connect();
  let bought;
  let broken;
  try {
    await db.query("begin");
    const { rows } = await db.query("update products set stock = stock - 1 where id = $1 and stock > 0 returning name, cents", [product]);
    if (!rows.length) throw new Problem(409, "Agotado");
    const { rows: [{ id }] } = await db.query("insert into orders (product, email) values ($1, $2) returning id", [product, email]);
    await db.query("commit");
    bought = { id, ...rows[0] };
  } catch (error) {
    await db.query("rollback").catch((e) => (broken = e));
    throw error;
  } finally {
    db.release(broken);
  }
  await machines.redis.service?.use.del("catalogue").catch(() => {});
  let mailed = false;
  try {
    await service("mailpit").sendMail({
      from: "Tienda <tienda@example.com>",
      to: email,
      subject: `Pedido ${bought.id}: ${bought.name}`,
      text: `Gracias por tu pedido.\n\n${bought.name}: ${(bought.cents / 100).toFixed(2)} €\n`,
    });
    mailed = true;
  } catch {} // the order stands without its mail
  return { ...bought, mailed };
}

const status = () =>
  Object.entries(machines).map(([name, m]) => ({
    name, image: m.image, does: m.does, keeps: m.keeps, state: m.state, ms: m.ms, error: m.error,
    digest: m.vm?.image.digest, ports: Object.fromEntries((m.vm?.ports ?? []).map((p) => [`${p.guest}/${p.protocol}`, `${p.host}:${p.port}`])), log: m.vm?.logs.trimEnd().split("\n").slice(-12).join("\n") ?? "",
  }));

const routes = {
  "GET /api/catalogue": catalogue,
  "GET /api/orders": async () => {
    const db = service("postgres");
    const [list, sums] = await Promise.all([
      db.query("select o.id, p.name, p.cents, o.email, o.at from orders o join products p on p.id = o.product order by o.id desc limit 500"),
      db.query(`select p.name, count(*)::int as units, sum(p.cents)::int as cents, p.stock
        from orders o join products p on p.id = o.product group by p.id order by cents desc`),
    ]);
    const add = (key) => sums.rows.reduce((n, row) => n + row[key], 0);
    return { orders: list.rows, products: sums.rows, count: add("units"), cents: add("cents") };
  },
  "POST /api/visit": async () => ({ visits: await service("redis").incr("visits") }),
  "POST /api/order": order,
  "GET /api/machines": status,
  "POST /api/machine": async ({ name, action }) => {
    const m = Object.hasOwn(machines, name) && machines[name];
    if (!m) throw new Problem(404, "No existe esa máquina");
    if (action === "start" && m.state === "parada") await up(name);
    else if (action === "kill" && m.state === "en marcha") await down(name, "kill");
    else throw new Problem(409, `${name} está ${m.state}`);
    return status();
  },
};

const server = http.createServer(async (request, response) => {
  const reply = (code, body, type = "application/json") => response.writeHead(code, { "content-type": `${type}; charset=utf-8` }).end(body);
  try {
    if (request.method === "GET" && request.url === "/") return reply(200, fs.readFileSync(path.join(here, "index.html")), "text/html");
    const route = routes[`${request.method} ${request.url}`];
    if (!route) return reply(404, '{"error":"No existe"}');
    let body = "";
    if (request.method === "POST") {
      // A page of another site cannot send this type without asking.
      if (request.headers["content-type"] !== "application/json") throw new Problem(415, "Solo JSON");
      for await (const part of request) if ((body += part).length > 10_000) throw new Problem(413, "Demasiado largo");
    }
    let input;
    try {
      input = JSON.parse(body || "{}");
    } catch {
      throw new Problem(400, "JSON no válido");
    }
    reply(200, JSON.stringify(await route(input ?? {})));
  } catch (error) {
    if (!error.status) console.error(error.message);
    reply(error.status ?? 503, JSON.stringify({ error: error.status ? error.message : "Un servicio no responde" }));
  }
});

const began = performance.now();
await Promise.all(Object.keys(machines).map(up));
server.listen(PORT, "127.0.0.1", () => console.log(`shop: http://127.0.0.1:${PORT}, all up in ${Math.round(performance.now() - began)} ms`));

let ending = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, async () => {
    if (ending) process.exit(1);
    ending = true;
    server.close();
    await Promise.all(Object.keys(machines).filter((n) => machines[n].vm).map((n) => down(n, "stop")));
    process.exit(0);
  });
