// What the SDK needs of Node: a cache, volumes and files on disk, sockets,
// and the way out to the Internet.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import dgram from "node:dgram";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { promisify } from "node:util";
import v8 from "node:v8";
import { isMainThread, threadId } from "node:worker_threads";

import { KERNEL, compileProgram, internet, join } from "../kernel/wasm/node.mjs";
import { JerboaError } from "./errors.mjs";

const here = import.meta.dirname;

// The V8 of Node 24 may end the whole process when a thread that ran
// WebAssembly ends (nodejs/node#66366, fixed in 26). Without its collector of
// WebAssembly code, which frees single functions, it does not.
if (isMainThread && process.versions.node.startsWith("24.")) v8.setFlagsFromString("--no-wasm-code-gc");

// Not there in a Node too old, which run() turns down.
const unzstdBytes = zlib.zstdDecompress && promisify(zlib.zstdDecompress);

export { compileProgram, internet };

/** Which engine this is, and what to do if it lacks what the kernel needs. */
export const runtime = (versions = process.versions) => (versions.bun ? `Bun ${versions.bun}` : `Node ${versions.node}`);
export const advice = (versions = process.versions) =>
  versions.bun ? "use Bun 1.5 or later, started with BUN_JSC_useWasmMemory64=1 in its environment" : "use Node 24.20 or later";

export const files = {
  kernel: () => fs.promises.readFile(KERNEL),
  burrow: () => fs.promises.readFile(path.join(here, "../burrow/target/wasm64-unknown-unknown/release/burrow_wasm.wasm")),
};

export async function unzstd(bytes, limit) {
  const out = await unzstdBytes(bytes, { maxOutputLength: limit });
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

/** What was downloaded, by digest, shared by every machine and process. */
export function folderCache(dir = path.join(os.homedir(), ".cache/jerboa-wasm")) {
  const at = (key) => path.join(dir, key.slice(0, 2), key);
  return {
    async get(key) {
      try {
        const bytes = await fs.promises.readFile(at(key));
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw unusable(error, dir, "the cache");
      }
    },
    async put(key, bytes) {
      try {
        await put(at(key), bytes);
      } catch (error) {
        throw unusable(error, dir, "the cache");
      }
    },
  };
}
async function put(file, bytes) {
  const partial = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.promises.writeFile(partial, bytes);
    await fs.promises.rename(partial, file);
  } catch (error) {
    await fs.promises.rm(partial, { force: true });
    // Windows does not replace a file that another machine is reading.
    if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || !fs.existsSync(file)) throw error;
  }
}

/** Frees a data folder whose machine's thread ended without doing it. */
export function releaseFolder(dir, thread) {
  const lock = path.join(dir, "lock");
  try {
    if (fs.readFileSync(lock, "utf8") === `${process.pid} ${thread}`) fs.rmSync(lock, { force: true });
  } catch {} // it did
}

/** Forces the names in a folder to the disk, where the system can. */
function syncFolder(dir) {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {} // Windows cannot
}

/**
 * The volume a folder keeps: `disk`, a file with a file system of the
 * kernel's that takes only the room it uses, and `volume.json`. One machine
 * at a time. make(storage) fills a new one. Answers with a storage of
 * devices.mjs, and what the SDK notes about it.
 */
export async function openVolume(dir, about, make) {
  try {
    return await open(dir, about, make);
  } catch (error) {
    throw unusable(error, dir, "data");
  }
}
async function open(dir, { size, path: guest, image }, make) {
  const incompatible = (why) => new JerboaError("DATA_INCOMPATIBLE", `${dir}: ${why}`, { folder: dir });
  let held = [];
  try {
    held = fs.readdirSync(dir).filter((name) => !name.startsWith("."));
  } catch (error) {
    if (error.code === "ENOTDIR") throw incompatible("it is a file, not a folder");
    if (error.code !== "ENOENT") throw error;
  }
  if (!held.includes("volume.json")) {
    if (held.includes("image.json"))
      throw incompatible("an older version of the SDK made it, which kept the whole disk of one image. Use another folder");
    if (held.some((name) => !["lock", "disk.new"].includes(name))) throw incompatible("it has files that are not the SDK's. Use an empty folder");
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "lock");
  for (let again = true; ; again = false) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${threadId}`, { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") {
        fs.rmSync(lock, { force: true }); // made, on a full disk, and empty
        throw error;
      }
      const pid = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
      let alive = pid > 0;
      try {
        if (alive) process.kill(pid, 0);
      } catch (e) {
        alive = e.code === "EPERM";
      }
      if (alive || !again) throw new JerboaError("DATA_IN_USE", `${dir}: another machine is using it`, { folder: dir });
      fs.rmSync(lock, { force: true });
    }
  }
  const about = path.join(dir, "volume.json");
  const file = path.join(dir, "disk");
  let fd;
  const storage = (size) => {
    const all = (io, buffer, offset) => {
      for (let done = 0; done < buffer.length; ) {
        const n = io(fd, buffer, done, buffer.length - done, offset + done);
        if (!n) throw new Error(`${file}: it ends too soon`);
        done += n;
      }
    };
    const volume = {
      size,
      failure: undefined, // the first write that did not reach the disk
      read: (offset, into) => all(fs.readSync, into, offset),
      write(offset, from) {
        try {
          all(fs.writeSync, from, offset);
        } catch (error) {
          throw (volume.failure ??= unusable(error, dir, "data"));
        }
      },
      flush() {
        try {
          fs.fsyncSync(fd);
        } catch (error) {
          throw (volume.failure ??= unusable(error, dir, "data"));
        }
      },
    };
    return volume;
  };
  const save = (meta) => {
    fs.writeFileSync(`${about}.new`, `${JSON.stringify(meta, null, 2)}\n`, { flush: true });
    fs.renameSync(`${about}.new`, about);
    syncFolder(dir);
  };
  try {
    let meta;
    if (held.includes("volume.json")) {
      meta = JSON.parse(fs.readFileSync(about, "utf8"));
      if (meta.version !== 1) throw incompatible(`a newer version of the SDK made it (${meta.version})`);
      if (meta.path !== guest) throw incompatible(`it keeps ${meta.path}, not ${guest}`);
      fd = fs.openSync(file, "r+");
      if (fs.fstatSync(fd).size !== meta.size) throw incompatible("its disk is not whole");
    } else {
      // Under another name until all of it is there.
      fd = fs.openSync(`${file}.new`, "w+", 0o600);
      sparse(`${file}.new`);
      fs.ftruncateSync(fd, size);
      const made = storage(size);
      try {
        await make(made);
        made.flush();
      } catch (error) {
        throw made.failure ?? error;
      }
      fs.renameSync(`${file}.new`, file);
      meta = { version: 1, path: guest, size, image, initialized: false };
      save(meta);
    }
    return Object.assign(storage(meta.size), {
      path: guest,
      folder: dir,
      initialized: meta.initialized,
      setInitialized: () => save({ ...meta, initialized: true }),
      close() {
        fs.closeSync(fd);
        fs.rmSync(lock, { force: true });
      },
    });
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
    throw error;
  }
}

/** Windows gives a file all its room at once, unless it is told to be sparse. */
function sparse(file) {
  if (process.platform !== "win32") return;
  try {
    execFileSync("fsutil", ["sparse", "setflag", file], { stdio: "ignore", windowsHide: true });
  } catch {} // a disk that has no such files: it needs the room
}

/** What the system says of a folder of this computer, as the SDK tells it. */
function unusable(error, folder, what) {
  if (error instanceof JerboaError || !error.syscall) return error;
  return ["ENOSPC", "EDQUOT", "EFBIG"].includes(error.code)
    ? new JerboaError("DISK_FULL", `${folder}: there is no room left for ${what} on this computer`, { folder })
    : new JerboaError("FOLDER_UNUSABLE", `${folder}: ${what} cannot be kept there: ${error.message}`, { folder });
}

/** Asks the system about a file to put in a machine. */
function ask(what, at) {
  try {
    return what(at);
  } catch (error) {
    throw ["ENOENT", "ENOTDIR"].includes(error.code)
      ? new JerboaError("FILE_NOT_FOUND", `files: ${at} does not exist on this computer`, { path: at })
      : new JerboaError("FILE_UNREADABLE", `files: ${at} cannot be read: ${error.message}`, { path: at });
  }
}

/**
 * What a file or folder of this computer puts in a machine: [{ path, kind,
 * bytes }], kind being "d", "x" for what can be run, or "f". room: how many
 * bytes fit.
 */
export function readTree(from, to, room) {
  const out = [];
  const visit = (at, path, above) => {
    const stat = ask(fs.statSync, at);
    if (stat.isDirectory()) {
      const real = ask(fs.realpathSync, at);
      if (above.includes(real)) throw new JerboaError("INVALID_OPTION", `files: ${at} links to a folder it is in`, { option: "files", path: at });
      out.push({ path, kind: "d", bytes: new Uint8Array(0) });
      for (const name of ask(fs.readdirSync, at)) visit(`${at}/${name}`, `${path}/${name}`, [...above, real]);
    } else if (stat.isFile()) {
      room -= stat.size;
      if (room < 0) throw new JerboaError("DISK_FULL", `files: ${from} does not fit on the machine's disk`, { path: from });
      out.push({ path, kind: stat.mode & 0o111 ? "x" : "f", bytes: ask(fs.readFileSync, at) });
    } else throw new JerboaError("INVALID_OPTION", `files: ${at} is neither a file nor a folder`, { option: "files", path: at });
  };
  visit(from, to, []);
  return out;
}

/** Listens on this computer for a TCP port of the machine. */
export function publishTcp(router, guest, host, addr) {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    join(router.connect(guest), socket);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(host, addr, () =>
      resolve({
        addr,
        port: server.address().port,
        close() {
          server.close();
          for (const socket of sockets) socket.destroy();
        },
      }),
    );
  });
}

/** The same for UDP: each peer has a port of its own at the router. */
export function publishUdp(router, guest, host, addr) {
  const socket = dgram.createSocket(net.isIPv6(addr) ? "udp6" : "udp4");
  const peers = new Map();
  const sweep = setInterval(() => {
    for (const [key, peer] of peers) if (Date.now() - peer.used > 60_000) peers.delete(key), peer.out.close();
  }, 30_000).unref();
  socket.on("message", (bytes, from) => {
    const key = `${from.address}:${from.port}`;
    let peer = peers.get(key);
    if (!peer) {
      if (peers.size >= 1024) return;
      peer = { out: router.datagrams(guest, (reply) => socket.send(reply, from.port, from.address)) };
      peers.set(key, peer);
    }
    peer.used = Date.now();
    peer.out.send(bytes);
  });
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(host, addr, () => {
      socket.on("error", () => {});
      resolve({
        addr,
        port: socket.address().port,
        close() {
          clearInterval(sweep);
          for (const peer of peers.values()) peer.out.close();
          socket.close();
        },
      });
    });
  });
}
