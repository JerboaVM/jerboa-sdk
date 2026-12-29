// Runs images of the Jerboa registry on the wasm kernel (experimental).
//
//   import { run } from "@jerboa/sdk";
//   await using db = await run("jerboa/postgres", {
//     env: { POSTGRES_PASSWORD: "x" },
//     ports: [5432],
//     data: "./db",
//   });
//   db.host, db.port   // "127.0.0.1", 53211
//
// The image is the one Jerboa runs: nothing is built or converted before.
// Each machine has a thread of its own: its work does not hold the
// caller's, and several machines work at once.

import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";

import { missing } from "../kernel/wasm/host.mjs";
import { JerboaError, unpack } from "./errors.mjs";
import { Network } from "./network.mjs";
import * as platform from "./node.mjs";
import { parseOptions } from "./options.mjs";
import { parseRef } from "./registry.mjs";

export { JerboaError, Network };

const LOG_MAX = 256 << 10;
/** How long a machine has to end once told to, before its thread is ended. */
const KILL_MS = 2000;

const modules = (() => {
  let held;
  return () =>
    (held ??= Promise.all([platform.files.kernel(), platform.files.burrow()].map(async (bytes) => WebAssembly.compile(await bytes))).then(
      ([kernel, burrow]) => ({ kernel, burrow }),
      (error) => {
        held = undefined;
        throw error;
      },
    ));
})();

const machines = new Set();

/** The machines of this program that have not stopped. */
export const list = () => [...machines];

class Machine {
  #thread;
  #ref;
  #timeout;
  #asks = new Map();
  #asked = 0;
  #output = "";
  #over; // why it ended, once it has
  #result;
  #up = Promise.withResolvers();
  #exited = Promise.withResolvers();

  /** Its own: no other machine of this program has it. */
  id;
  /** What the others of its network call it. */
  name;
  /** { name, tag, digest }: the digest once it is known. */
  image;
  /** "starting", "running", "stopping" or "stopped". */
  state = "starting";
  /** When it was asked for, a Date, and how long it took to serve. */
  startedAt = new Date();
  bootMs;
  /** Every published port: [{ guest, protocol, host, port }]. */
  ports = [];
  /** { ip, subnet } */
  network;
  /** What it has, in bytes. */
  memory;
  /** What is kept, by directory: [{ path, folder }]. */
  data;

  constructor(ref, { network, name, onlog }, options, compiled) {
    this.#ref = ref;
    this.#timeout = options.timeout;
    this.id = randomBytes(4).toString("hex");
    this.name = name ?? `${ref.repository.replace(/[^a-z0-9]+/g, "-").slice(0, 50)}-${this.id.slice(0, 4)}`;
    this.image = { name: ref.name, tag: ref.digest ? undefined : ref.tag, digest: ref.digest };
    this.memory = options.memory;
    this.data = options.data.map(({ path, folder }) => ({ path, folder }));
    const began = performance.now();
    const { thread, addr, leave } = network.add(
      this.name,
      (place) =>
        new Worker(new URL("./worker.mjs", import.meta.url), {
          workerData: { ref: ref.text, options, modules: compiled, place, name: this.name },
        }),
    );
    this.#thread = thread;
    this.network = { ip: addr, subnet: network.subnet };
    // The thread tells it by itself, unless it is too busy even for that.
    let late = setTimeout(() => {
      this.#over ??= new JerboaError("START_TIMEOUT", `${ref.name}: it does not answer after ${options.timeout / 1000} s\n${this.#output.split("\n").slice(-15).join("\n")}`, {
        image: ref.name,
        logs: this.#output,
      });
      thread.postMessage({ type: "leave" });
      late = setTimeout(() => thread.terminate(), KILL_MS);
    }, options.timeout + KILL_MS);
    this.#up.promise.catch(() => {}).then(() => clearTimeout(late));
    machines.add(this);
    const { threadId } = thread;

    thread.on("message", ({ type, value }) => {
      if (type === "log") {
        this.#output = (this.#output + value).slice(-LOG_MAX);
        try {
          onlog?.(value);
        } catch (error) {
          // The caller's own mistake, told as any other of its callbacks.
          queueMicrotask(() => {
            throw error;
          });
        }
      } else if (type === "ports") this.ports = value;
      else if (type === "up") {
        this.ports = value.ports;
        this.image.digest = value.digest;
        this.memory = value.memory;
        this.bootMs = Math.round(performance.now() - began);
        if (this.state === "starting") this.state = "running";
        this.#up.resolve();
      } else if (type === "answer") {
        const ask = this.#asks.get(value.id);
        this.#asks.delete(value.id);
        if (value.error) ask?.reject(unpack(value.error));
        else ask?.resolve();
      } else {
        // It has let go of all it had, and its thread ends by itself.
        if (type === "exited") this.#result = { ...value, error: value.error && unpack(value.error) };
        else this.#over = unpack(value);
      }
    });
    thread.on("error", (error) => {
      this.#over ??= new JerboaError(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "OUT_OF_MEMORY" : "INTERNAL", `${ref.name}: its thread failed: ${error.message}`, {
        image: ref.name,
        cause: error,
      });
    });
    thread.on("exit", () => {
      leave();
      machines.delete(this);
      for (const { folder } of options.data) platform.releaseFolder(folder, threadId);
      const asked = this.state === "stopping";
      this.state = "stopped";
      this.ports = [];
      this.#result ??= { code: 137, error: this.#over };
      this.#over ??=
        this.#result.error ??
        (asked
          ? new JerboaError("STOPPED", `${ref.name}: it was stopped`, { image: ref.name })
          : new JerboaError("SERVICE_EXITED", `${ref.name} ended with status ${this.#result.code}`, { image: ref.name, exitCode: this.#result.code, logs: this.#output }));
      this.#up.reject(this.#over);
      for (const ask of this.#asks.values()) ask.reject(this.#over);
      this.#asks.clear();
      this.#exited.resolve(this.#result);
    });
  }

  /** For run(): resolves when it serves. */
  static async start(...args) {
    const machine = new Machine(...args);
    await machine.#up.promise;
    return machine;
  }

  /** Where this computer reaches its first published port. */
  get host() {
    return this.ports[0]?.host;
  }
  get port() {
    return this.ports[0]?.port;
  }
  /** "127.0.0.1:53211" for a port of the machine: 5432, or "53/udp". */
  address(guest) {
    const [port, protocol = "tcp"] = String(guest).split("/");
    const at = this.ports.find((p) => p.guest === Number(port) && p.protocol === protocol);
    if (!at) {
      if (this.state === "stopped") throw this.#over;
      const has = this.ports.map((p) => `${p.guest}/${p.protocol}`).join(", ") || "none";
      throw new JerboaError("PORT_NOT_PUBLISHED", `${this.#ref.name}: port ${guest} is not published. Published: ${has}. Add it to ports`, { image: this.#ref.name, port: guest });
    }
    return `${at.host.includes(":") ? `[${at.host}]` : at.host}:${at.port}`;
  }
  /** Waits until the program takes connections on a port. */
  serves(port, ms = this.#timeout) {
    return new Promise((resolve, reject) => {
      if (this.state === "stopped") return reject(this.#over);
      this.#asks.set(++this.#asked, { resolve, reject });
      this.#thread.postMessage({ type: "serves", value: { port, ms }, id: this.#asked });
    });
  }
  /** The last of what it printed. */
  get logs() {
    return this.#output;
  }
  /** Resolves with { code, error?, stats? } once it ends. */
  get exited() {
    return this.#exited.promise;
  }
  /** Asks the program to end, and ends it after the grace. */
  stop(graceMs = 30_000) {
    return this.#end("stop", graceMs, graceMs + 2 * KILL_MS);
  }
  /** Ends it at once, without telling the program. */
  kill() {
    return this.#end("kill", undefined, KILL_MS);
  }
  async #end(type, value, ms) {
    if (this.state !== "stopped") {
      this.state = "stopping";
      this.#thread.postMessage({ type, value });
      // One that does not even hear is ended with its thread.
      const timer = setTimeout(() => this.#thread.terminate(), ms);
      await this.#exited.promise;
      clearTimeout(timer);
    }
    return this.#exited.promise;
  }
  async [Symbol.asyncDispose]() {
    await this.stop();
  }
}

/**
 * Runs an image and resolves when it serves. `image` is what `jerboa run`
 * takes: redis, jerboa/redis:7.2.16, jerboa/redis@sha256:...
 *
 * ports: what to publish on this computer: [6379] in a free port of
 *   127.0.0.1, { 6379: 16379 } in that one, { "53/udp": "0.0.0.0:53" } for
 *   others to reach. Needed unless there is a network. The machine is up
 *   when all the TCP ones serve, or the UDP ones if there are only those;
 *   without any, when one TCP port does.
 * network, name: machines of one Network reach each other by name.
 * outbound: true lets the program call public addresses (off by default).
 *   It never lets anybody in.
 * env: { NAME: "value" }, the image's settings and the program's environment.
 * files: { "/path": text or bytes, "/path": { from: "./file-or-folder" } },
 *   put in the machine before it starts.
 * data: what to keep for the next run, { "/path": "./folder" }, or only
 *   "./folder" for the data of an image of jerboa/. The folder is not tied
 *   to a version of the image. { folder, size: "20G" } gives it a limit.
 * memory: "512M" or "1G"; the image's own if not given.
 * cache: a folder for downloads. timeout: ms to wait until it serves.
 * onlog: called with each piece of its output.
 *
 * Every error is a JerboaError, with a `code`.
 */
export async function run(image, options = {}) {
  const ref = parseRef(image);
  const parsed = parseOptions(options, ref);
  const lacks = missing();
  if (lacks.length)
    throw new JerboaError("UNSUPPORTED_RUNTIME", `${platform.runtime()} lacks ${lacks.join(" and ")}: ${platform.advice()}`, { runtime: platform.runtime() });
  const { network = new Network() } = options;
  if (!(network instanceof Network)) throw new JerboaError("INVALID_OPTION", "network: a Network, as new Network()", { option: "network" });
  return Machine.start({ ...ref, text: image }, { ...options, network }, parsed, await modules());
}
