// One machine of the SDK, in the thread that calls this: worker.mjs, which
// index.mjs starts. Its options are those of run() there, as options.mjs
// leaves them.

import { memoryStorage } from "../kernel/wasm/devices.mjs";
import { start } from "../kernel/wasm/host.mjs";
import { Router } from "../kernel/wasm/net.mjs";
import { Burrow } from "./burrow.mjs";
import { imageDisk, prefetch } from "./disk.mjs";
import { JerboaError } from "./errors.mjs";
import * as platform from "./node.mjs";
import { Session, initialize } from "./postgres.mjs";
import { resolve } from "./registry.mjs";
import { CONFIG, ENGINE_DATA, POSTGRES_VERSION, SPEC, engineFiles, mysqlInit, parseSpec, planInit, render, resolveValues } from "./settings.mjs";

const MIB = 2 ** 20;
const LOG_MAX = 256 << 10;
/** The first disk is the root one; the kernel's slots go on from there. */
const FIRST_SLOT = 8;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = new TextDecoder();

/**
 * modules: { kernel, burrow }, compiled. network: a Peers of worker.mjs.
 */
export async function run(ref, options) {
  const { env, ports: publish, memory, outbound, network, name, cache, timeout, onlog, modules, jit = true } = options;
  const image = await resolve(ref, { cache: platform.folderCache(cache), unzstd: platform.unzstd });
  const about = { image: image.ref.name };
  const undo = [];
  let over = false;
  const cleanUp = () => {
    if (over) return;
    over = true;
    for (const step of undo.reverse()) step();
  };
  try {
    const burrow = new Burrow(modules.burrow);
    const untouched = imageDisk(image, { size: image.size });
    const root = imageDisk(image, { size: Math.max(image.size, image.config.min_disk_size ?? 0) });
    const disks = [root];
    const mounts = [];
    const mount = (storage, path, readOnly = false) => {
      mounts.push({ slot: FIRST_SLOT + disks.length, path, readOnly });
      disks.push(storage);
    };

    const found = await burrow.file(untouched, SPEC);
    const spec = found && parseSpec(found);
    const engine = spec?.init?.engine;

    // What is kept, each on a volume that starts as the image has it.
    const volumes = [];
    for (const { path, folder, size } of options.data) {
      const volume = await platform.openVolume(folder, { path, size, image: image.ref.name }, (made) => burrow.seed(untouched, path, made));
      undo.push(() => volume.close());
      volumes.push(volume);
    }
    const kept = volumes.find((volume) => volume.path === ENGINE_DATA[engine]);
    if (engine === "postgres" && kept) {
      const [wrote, runs] = (
        await Promise.all([new Burrow(modules.burrow).file(kept, POSTGRES_VERSION), burrow.file(untouched, `${kept.path}/${POSTGRES_VERSION}`)])
      ).map((bytes) => bytes && text.decode(bytes).trim());
      if (wrote && runs && wrote !== runs)
        throw new JerboaError(
          "DATA_INCOMPATIBLE",
          `${kept.folder}: PostgreSQL ${wrote} wrote it and ${ref} is PostgreSQL ${runs}, which cannot open it. ` +
            `Run jerboa/postgres:${wrote}, or move the data with pg_dump`,
          { ...about, folder: kept.folder },
        );
    }

    // The files of the run, where the image could have had them.
    const files = options.files.flatMap(({ path, bytes, from }) => (from === undefined ? [{ path, kind: "f", bytes }] : platform.readTree(from, path, root.size)));

    files.unshift(...engineFiles(engine, files));

    // The image's settings, on a small disk of their own.
    let program = env;
    let init = null;
    if (spec) {
      const resolved = resolveValues(spec, env);
      program = resolved.program;
      init = planInit(spec.init, env);
      const tree = {};
      for (const file of spec.files) {
        // The run's own file, if it gives one, goes before the image's.
        const own = files.findIndex(({ path }) => path === file);
        if (own >= 0) {
          tree[file] = files.splice(own, 1)[0].bytes;
          continue;
        }
        const source = await burrow.file(untouched, `/.jerboa/templates${file}`);
        if (!source) throw new JerboaError("IMAGE_CORRUPT", `${ref}: its template of ${file} is missing`, about);
        tree[file] = new TextEncoder().encode(render(text.decode(source), resolved.values));
      }
      if (engine === "mysql") tree["/.init.sql"] = new TextEncoder().encode(init && !kept?.initialized ? mysqlInit(init) : "");
      if (Object.keys(tree).length) mount(memoryStorage(await burrow.volume(tree), true), CONFIG, true);
    }
    if (files.length) await burrow.write(root, files);
    for (const volume of volumes) mount(volume, volume.path);

    let machine;
    const outside = outbound ? platform.internet() : undefined;
    const router = new Router({ network, deliver: (frame) => machine?.deliver(frame), outside });
    undo.push(() => (outside?.close(), router.stop()));
    options.onrouter?.((frame) => machine?.deliver(frame));

    let output = "";
    const decoder = new TextDecoder();
    const say = (text) => {
      output = (output + text).slice(-LOG_MAX);
      onlog?.(text);
    };
    const tail = () => output.split("\n").slice(-15).join("\n");
    /** Why a machine nobody stopped is not there any more. */
    const reason = (code, error) => {
      const facts = { ...about, exitCode: code, logs: output };
      const full = volumes.find((volume) => volume.failure)?.failure;
      if (full) return full;
      if (root.failure) return root.failure;
      // A program whose file cannot be read ends by SIGBUS: the disk did
      // not fail, so there was no memory for it.
      if (code === 128 + 7 || /out of memory|no memory for/i.test(output)) {
        const more = Math.max(standard, mebibytes * 2);
        return new JerboaError("OUT_OF_MEMORY", `${ref} ran out of its ${mebibytes} MiB. Give it more, as memory: "${more}M"\n${tail()}`, facts);
      }
      if (error) return new JerboaError("KERNEL_CRASH", `${ref}: the kernel stopped: ${error.message}\n${tail()}`, { ...facts, trap: error.stack });
      /* c8 ignore next: a panic is a bug of the kernel's, and no test knows how to cause one */
      if (code === 255 && output.includes("KERNEL PANIC on cpu")) return new JerboaError("KERNEL_CRASH", `${ref}: the kernel stopped\n${tail()}`, facts);
      return new JerboaError("SERVICE_EXITED", `${ref} ended with status ${code}\n${tail()}`, facts);
    };

    // Ports the program serves, and those of this computer that lead there.
    const serving = new Set();
    const published = new Map();
    const waiting = new Set();
    let failure;
    const changed = () => {
      for (const check of [...waiting]) check();
    };
    const until = (test, ms, what) =>
      new Promise((resolve, reject) => {
        const late = () => new JerboaError("START_TIMEOUT", `${ref}: ${what()} after ${ms / 1000} s\n${tail()}`, { ...about, logs: output });
        const timer = setTimeout(() => settle(reject, late()), ms);
        const settle = (how, value) => {
          clearTimeout(timer);
          waiting.delete(check);
          how(value);
        };
        const check = () => {
          if (failure) return settle(reject, failure);
          if (test()) settle(resolve);
        };
        waiting.add(check);
        check();
      });
    const expose = async ({ key, host, addr }) => {
      const [port, proto] = key.split("/");
      try {
        const listener = await (proto === "udp" ? platform.publishUdp : platform.publishTcp)(router, Number(port), host, addr);
        if (over) return listener.close();
        undo.push(() => listener.close());
        published.set(key, listener);
      } catch (error) {
        const at = `${addr}:${host}`;
        failure ??=
          error.code === "EADDRINUSE"
            ? new JerboaError("PORT_IN_USE", `ports: ${at} of this computer is taken. Choose another, or [${proto === "udp" ? `"${key}"` : port}] for a free one`, { ...about, port: host })
            : new JerboaError("INVALID_OPTION", `ports: cannot publish at ${at}: ${error.message}`, { ...about, option: "ports", port: host });
      }
      changed();
    };

    const standard = Math.ceil(sizeOf(image.config.memory) / MIB);
    const mebibytes = memory === undefined ? standard : memory / MIB;
    machine = await start({
      kernel: modules.kernel,
      compile: platform.compileProgram,
      memMiB: mebibytes,
      jit,
      disks,
      net: router.card,
      config: {
        hostname: name,
        env: { ...Object.fromEntries((image.config.env ?? []).map((kv) => [kv.split("=", 1)[0], kv.slice(kv.indexOf("=") + 1)])), ...program },
        mounts,
        dns: [router.dns],
      },
      write: (bytes) => say(decoder.decode(bytes, { stream: true })),
      events: {
        log: (level, text) => say(`kernel: ${text}\n`),
        serving(udp, port) {
          serving.add(`${port}/${udp ? "udp" : "tcp"}`);
          changed();
        },
      },
    });
    undo.push(() => machine.kill());
    let asked = false; // to end, by the program that runs it
    const exited = machine.exited.then(({ code, error, stats }) => {
      const why = asked && !error ? undefined : code === 0 ? undefined : reason(code, error);
      failure ??= asked ? new JerboaError("STOPPED", `${ref}: it was stopped`, about) : (why ?? reason(code, error));
      cleanUp();
      changed();
      return { code, error: why, stats };
    });
    prefetch(image, () => over).catch(() => {}); // a read asks again, and says why

    /** A connection straight to a port (see net.mjs), once it is served. */
    const connect = async (port, ms) => {
      await until(() => serving.has(`${port}/tcp`), ms, () => `nothing serves port ${port}`);
      const connection = router.connect(port);
      await new Promise((resolve, reject) => {
        connection.onopen = resolve;
        connection.onclose = (error) => reject(error ?? new Error("the connection closed"));
      });
      connection.onclose = undefined;
      return connection;
    };

    const deadline = Date.now() + timeout;
    const main = spec?.init && `${spec.init.port}/tcp`;
    // A program may open its UDP ports only once it is set up through a TCP
    // one, as AdGuard Home does: they are waited for if there is no other.
    const tcp = publish.filter((p) => p.key.endsWith("/tcp"));
    const wanted = publish.length ? (tcp.length ? tcp : publish).map((p) => p.key) : main ? [main] : [];
    await until(
      () => (wanted.length ? wanted.every((key) => serving.has(key)) : [...serving].some((key) => key.endsWith("/tcp"))),
      timeout,
      () =>
        wanted.length
          ? `it does not serve ${wanted.filter((key) => !serving.has(key)).join(", ")}${serving.size ? ` (it does ${[...serving].join(", ")})` : ""}`
          : "it does not serve any port",
    );
    if (spec?.init) await firstStart(spec.init, init, kept, connect, () => Math.max(0, deadline - Date.now()), () => failure);
    await Promise.all(publish.map(expose));
    if (failure) throw failure;

    return {
      digest: image.digest,
      memory: mebibytes * MIB,
      /** Waits until a port is served. */
      serves(port, ms) {
        const key = String(port).includes("/") ? String(port) : `${port}/tcp`;
        return until(() => serving.has(key), ms, () => `nothing serves port ${key}`);
      },
      /** Every published port, in the order they were asked for. */
      get ports() {
        return publish.map(({ key }) => {
          const [guest, protocol] = key.split("/");
          const { addr, port } = published.get(key);
          return { guest: Number(guest), protocol, host: addr, port };
        });
      },
      exited,
      /** Asks the program to end, and ends it after the grace. */
      stop(graceMs) {
        asked = true;
        machine.shutdown(graceMs);
        const timer = setTimeout(() => machine.kill(), graceMs + 2000);
        exited.then(() => clearTimeout(timer));
      },
      /** Ends it at once, without telling the program. */
      kill() {
        asked = true;
        machine.kill();
      },
    };
  } catch (error) {
    cleanUp();
    throw error;
  }
}

/** "256M", "1G" or nothing in a recipe, in bytes. */
function sizeOf(value = "256M") {
  const [, number, unit] = /^(\d+)\s*([KMG]?)i?B?$/i.exec(value) ?? [];
  if (!number) throw new JerboaError("IMAGE_CORRUPT", `the image's recipe: ${value} is not an amount of memory`);
  return Number(number) * { K: 1024, M: MIB, G: 1024 * MIB, "": 1 }[unit.toUpperCase()];
}

/**
 * Waits until a database answers, and sets it up unless `kept`, the volume
 * it is on, was before.
 */
async function firstStart(init, plan, kept, connect, left, failed) {
  const again = async (attempt) => {
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (failed() || !left() || (error.code && error.code !== "57P03")) throw failed() ?? error;
        await sleep(10);
      }
    }
  };
  if (init.engine === "mysql") {
    // The server greets first, once it takes sessions.
    await again(async () => {
      const connection = await connect(init.port, left());
      try {
        await new Promise((resolve, reject) => {
          connection.ondata = (bytes) => (bytes[4] === 0x0a ? resolve() : reject(new Error("MySQL does not greet")));
          connection.onend = connection.onclose = () => reject(new Error("MySQL closed the connection"));
        });
      } finally {
        connection.onclose = undefined;
        connection.abort();
      }
    });
  } else {
    const login = async (...who) => {
      const session = new Session(await connect(init.port, left()));
      try {
        return await session.login(...who);
      } catch (error) {
        session.connection.abort();
        throw error;
      }
    };
    if (plan && !kept?.initialized) {
      try {
        await again(() => initialize(login, init, plan));
      } catch (error) {
        // Not the image's password any more: it was set up before.
        if (error.code !== "28P01") throw error;
      }
    } else {
      const { user, password, database } = plan ?? init;
      await again(() => login(user, password, database).then((s) => s.close())).catch((error) => {
        if (!error.code || error instanceof JerboaError) throw error; // it answers, if only to say no
      });
    }
  }
  if (plan) kept?.setInitialized();
}
