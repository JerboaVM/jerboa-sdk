// The files of a machine's disks, before it starts, through the kernel's own
// file system code (burrow/).

import { JerboaError } from "./errors.mjs";

const utf8 = new TextEncoder();

/** A u32 length before each item, all in one. */
function pack(items, before = []) {
  const parts = [...before];
  for (const item of items) {
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, item.length, true);
    parts.push(length, item);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const uuid = () => crypto.getRandomValues(new Uint8Array(16));

export class Burrow {
  constructor(module) {
    this.module = module;
  }

  /** disks: storages of devices.mjs, by the number the module calls them. */
  async #open(...disks) {
    let exports;
    const call = (fn) =>
      new WebAssembly.Suspending(async (...args) => {
        try {
          await fn(...args);
          return 0;
        } catch (error) {
          this.failure ??= error;
          return 1;
        }
      });
    const { exports: own } = await WebAssembly.instantiate(this.module, {
      env: {
        read: call(async (disk, offset, into, length) => {
          const bytes = new Uint8Array(Number(length));
          await disks[disk].read(offset, bytes);
          new Uint8Array(exports.memory.buffer).set(bytes, Number(into));
        }),
        write: call((disk, offset, from, length) =>
          disks[disk].write(offset, new Uint8Array(exports.memory.buffer).slice(Number(from), Number(from) + Number(length))),
        ),
      },
    });
    exports = own;
    this.failure = undefined;
    return exports;
  }

  static #put(exports, bytes) {
    const at = exports.alloc(BigInt(bytes.length));
    new Uint8Array(exports.memory.buffer).set(bytes, Number(at));
    return [at, BigInt(bytes.length)];
  }

  #answer(exports, packed) {
    packed = BigInt.asUintN(64, packed);
    const at = Number(packed >> 32n);
    const bytes = new Uint8Array(exports.memory.buffer).slice(at, at + Number(packed & 0xffff_ffffn));
    if (bytes[0] === 1) return null;
    if (bytes[0] === 2) {
      const why = new TextDecoder().decode(bytes.subarray(1));
      throw this.failure ?? Object.assign(new Error(`the machine's files: ${why}`), { why });
    }
    return bytes.subarray(1);
  }

  /** The bytes of a file, or null if there is none. */
  async file(disk, path) {
    const exports = await this.#open(disk);
    const args = Burrow.#put(exports, utf8.encode(path));
    return this.#answer(exports, await WebAssembly.promising(exports.file)(disk.size, ...args));
  }

  /** The bytes of a volume that holds `files`, a map of paths to bytes. */
  async volume(files) {
    const exports = await this.#open();
    const list = pack(Object.entries(files).flatMap(([path, bytes]) => [utf8.encode(path), bytes]), [uuid()]);
    return this.#answer(exports, await WebAssembly.promising(exports.volume)(...Burrow.#put(exports, list), Date.now()));
  }

  /** Writes [{ path, kind, bytes }] into a disk (see readTree of node.mjs). */
  async write(disk, files) {
    const exports = await this.#open(disk);
    const list = pack(files.flatMap(({ path, kind, bytes }) => [utf8.encode(path), utf8.encode(kind), bytes]));
    try {
      this.#answer(exports, await WebAssembly.promising(exports.write_files)(disk.size, ...Burrow.#put(exports, list), Date.now()));
    } catch (error) {
      const why = /^(?:(.*): )?(\w+)$/s.exec(error.why ?? "");
      if (why?.[2] === "NoSpace") throw new JerboaError("DISK_FULL", "files: they do not fit on the machine's disk");
      if (why?.[2] === "IsDir") throw new JerboaError("INVALID_OPTION", `files: ${why[1]} is a directory of the image`, { option: "files", path: why[1] });
      if (why?.[2] === "NotDir") throw new JerboaError("INVALID_OPTION", `files: ${why[1]}: the image has a file on the way there`, { option: "files", path: why[1] });
      throw error;
    }
  }

  /** Makes `volume` hold what directory `path` of `disk` does, if there is one. */
  async seed(disk, path, volume) {
    const exports = await this.#open(disk, volume);
    const args = Burrow.#put(exports, pack([], [uuid(), utf8.encode(path)]));
    this.#answer(exports, await WebAssembly.promising(exports.seed_volume)(disk.size, ...args, volume.size, Date.now()));
  }
}
