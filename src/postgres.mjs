// The little of PostgreSQL's protocol a first start needs: log in, run a
// statement. And the verifier of a password, so that the password itself
// never reaches the server.

const utf8 = new TextEncoder();
const text = new TextDecoder();
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unbase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const sha = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
async function salted(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", utf8.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

export async function verifier(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await salted(password, salt, 4096);
  const stored = await sha(await hmac(key, utf8.encode("Client Key")));
  const server = await hmac(key, utf8.encode("Server Key"));
  return `SCRAM-SHA-256$4096:${base64(salt)}$${base64(stored)}:${base64(server)}`;
}

export const ident = (s) => `"${s.replaceAll('"', '""')}"`;
export const literal = (s) => `'${s.replaceAll("'", "''")}'`;

/** A session over a Connection of net.mjs. */
export class Session {
  #buffer = new Uint8Array(0);
  #wake;
  #closed;

  constructor(connection) {
    this.connection = connection;
    connection.ondata = (bytes) => {
      connection.consumed(bytes.length);
      const joined = new Uint8Array(this.#buffer.length + bytes.length);
      joined.set(this.#buffer);
      joined.set(bytes, this.#buffer.length);
      this.#buffer = joined;
      this.#wake?.();
    };
    connection.onend = () => this.#end(new Error("the server closed the connection"));
    connection.onclose = (error) => this.#end(error ?? new Error("the connection closed"));
  }
  #end(error) {
    this.#closed ??= error;
    this.#wake?.();
  }

  async #message() {
    for (;;) {
      const b = this.#buffer;
      if (b.length >= 5) {
        const length = new DataView(b.buffer, b.byteOffset).getUint32(1);
        if (b.length >= 1 + length) {
          this.#buffer = b.subarray(1 + length);
          return { type: String.fromCharCode(b[0]), body: b.subarray(5, 1 + length) };
        }
      }
      if (this.#closed) throw this.#closed;
      await new Promise((resolve) => (this.#wake = resolve));
    }
  }
  #send(type, ...parts) {
    const bytes = parts.map((p) => (typeof p === "string" ? utf8.encode(p) : p));
    const size = bytes.reduce((n, p) => n + p.length, 4);
    const out = new Uint8Array((type ? 1 : 0) + size);
    if (type) out[0] = type.charCodeAt(0);
    new DataView(out.buffer).setUint32(type ? 1 : 0, size);
    let at = type ? 5 : 4;
    for (const p of bytes) {
      out.set(p, at);
      at += p.length;
    }
    this.connection.write(out);
  }
  static #error(body) {
    const fields = Object.fromEntries(text.decode(body).split("\0").filter(Boolean).map((f) => [f[0], f.slice(1)]));
    return Object.assign(new Error(`PostgreSQL: ${fields.M}`), { code: fields.C });
  }

  async login(user, password, database) {
    this.#send("", new Uint8Array([0, 3, 0, 0]), `user\0${user}\0database\0${database}\0\0`);
    let scram;
    for (;;) {
      const { type, body } = await this.#message();
      if (type === "E") throw Session.#error(body);
      if (type === "Z") return this;
      if (type !== "R") continue;
      const kind = new DataView(body.buffer, body.byteOffset).getUint32(0);
      const data = body.subarray(4);
      if (kind === 0) continue;
      if (kind === 3) this.#send("p", `${password}\0`);
      else if (kind === 10) {
        if (!text.decode(data).split("\0").includes("SCRAM-SHA-256")) throw new Error("PostgreSQL: no login method in common");
        scram = { nonce: base64(crypto.getRandomValues(new Uint8Array(18))) };
        const first = utf8.encode(`n,,n=,r=${scram.nonce}`);
        const length = new Uint8Array(4);
        new DataView(length.buffer).setUint32(0, first.length);
        this.#send("p", "SCRAM-SHA-256\0", length, first);
      } else if (kind === 11) {
        const server = text.decode(data);
        const { r, s, i } = Object.fromEntries(server.split(",").map((p) => [p[0], p.slice(2)]));
        if (!r?.startsWith(scram.nonce)) throw new Error("PostgreSQL: a wrong nonce");
        const key = await salted(password, unbase64(s), Number(i));
        const client = await hmac(key, utf8.encode("Client Key"));
        const all = utf8.encode(`n=,r=${scram.nonce},${server},c=biws,r=${r}`);
        const signature = await hmac(await sha(client), all);
        scram.server = base64(await hmac(await hmac(key, utf8.encode("Server Key")), all));
        this.#send("p", `c=biws,r=${r},p=${base64(client.map((b, n) => b ^ signature[n]))}`);
      } else if (kind === 12) {
        if (text.decode(data) !== `v=${scram.server}`) throw new Error("PostgreSQL: the server does not know the password");
      } else throw new Error(`PostgreSQL: login method ${kind} is not known`);
    }
  }

  async run(sql) {
    this.#send("Q", `${sql}\0`);
    let error;
    for (;;) {
      const { type, body } = await this.#message();
      if (type === "E") error = Session.#error(body);
      if (type === "Z") {
        if (error) throw error;
        return;
      }
    }
  }

  close() {
    if (this.#closed) return;
    this.#send("X");
    this.connection.end();
  }
}

/**
 * Gives the image's database the user, password and database of the run.
 * connect: opens a Session. init: the account the image was made with.
 */
export async function initialize(connect, init, { user, password, database }) {
  const session = await connect(init.user, init.password, init.database);
  const secret = literal(await verifier(password));
  const role = ident(user);
  const except = (code) => (error) => {
    if (error.code !== code) throw error;
    return true;
  };
  if (user === init.user) await session.run(`ALTER ROLE ${role} WITH PASSWORD ${secret}`);
  else if (await session.run(`CREATE ROLE ${role} WITH LOGIN SUPERUSER PASSWORD ${secret}`).catch(except("42710")))
    await session.run(`ALTER ROLE ${role} WITH LOGIN SUPERUSER PASSWORD ${secret}`);
  if (database !== init.database)
    await session.run(`CREATE DATABASE ${ident(database)} OWNER ${role}`).catch(except("42P04"));
  // The new account works before the first one is closed.
  (await connect(user, password, database)).close();
  if (user !== init.user) await session.run(`ALTER ROLE ${ident(init.user)} WITH PASSWORD NULL`);
  session.close();
}
