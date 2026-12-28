// The root disk of a machine: the image, fetched as it is read, under what
// the machine writes.

import { CHUNK } from "./registry.mjs";

const BLOCK = 4096;

/** What a machine writes, in memory: { get(i), set(i, block) }. */
export function memoryLayer() {
  const blocks = new Map();
  return { get: (i) => blocks.get(i), set: (i, block) => void blocks.set(i, block) };
}

/**
 * image: from registry.mjs. size: the disk's, at least the image's. layer:
 * where writes go. held: how many chunks to keep in memory.
 * read and write answer at once, or with a promise when they need a chunk
 * that is not here. failure: why the first part that did not come did not.
 */
export function imageDisk(image, { size, layer = memoryLayer(), held = 96 }) {
  const ready = new Map(); // chunk -> bytes, the most recently used last
  const coming = new Map(); // chunk -> promise
  const lengthOf = (i) => Math.min(CHUNK, image.size - i * CHUNK);

  const load = (i) => {
    let promise = coming.get(i);
    if (!promise) {
      promise = image
        .chunk(i)
        .then((bytes) => {
          ready.set(i, bytes);
          if (ready.size > held) ready.delete(ready.keys().next().value);
        })
        .catch((error) => {
          disk.failure ??= error;
          throw error;
        })
        .finally(() => coming.delete(i));
      coming.set(i, promise);
    }
    return promise;
  };

  /** Copies the image's bytes; false, and what to wait for, if some are missing. */
  const base = (offset, into, missing) => {
    for (let done = 0; done < into.length; ) {
      const at = offset + done;
      const i = Math.floor(at / CHUNK);
      const inside = at % CHUNK;
      const n = Math.min(CHUNK - inside, into.length - done);
      const part = into.subarray(done, done + n);
      if (i >= image.chunks.length || image.chunks[i] === null) part.fill(0);
      else {
        const bytes = ready.get(i);
        if (bytes) {
          ready.delete(i);
          ready.set(i, bytes);
          part.fill(0);
          part.set(bytes.subarray(inside, Math.min(inside + n, lengthOf(i))));
        } else missing.add(i);
      }
      done += n;
    }
  };

  const tryRead = (offset, into) => {
    const missing = new Set();
    for (let done = 0; done < into.length; ) {
      const at = offset + done;
      const inside = at % BLOCK;
      const n = Math.min(BLOCK - inside, into.length - done);
      const part = into.subarray(done, done + n);
      const written = layer.get(Math.floor(at / BLOCK));
      if (written) part.set(written.subarray(inside, inside + n));
      else base(at, part, missing);
      done += n;
    }
    return missing;
  };

  const read = (offset, into) => {
    const missing = tryRead(offset, into);
    if (missing.size) return Promise.all([...missing].map(load)).then(() => read(offset, into));
  };

  const write = (offset, from) => {
    // A block written in part keeps the rest of what it had.
    const old = new Map();
    const waits = [];
    for (const at of [offset, offset + from.length]) {
      const i = Math.floor(at / BLOCK);
      if (at % BLOCK === 0 || old.has(i)) continue;
      const block = new Uint8Array(BLOCK);
      const wait = read(i * BLOCK, block);
      old.set(i, block);
      if (wait) waits.push(wait);
    }
    const put = () => {
      for (let done = 0; done < from.length; ) {
        const i = Math.floor((offset + done) / BLOCK);
        const inside = (offset + done) % BLOCK;
        const n = Math.min(BLOCK - inside, from.length - done);
        const block = old.get(i) ?? new Uint8Array(BLOCK);
        block.set(from.subarray(done, done + n), inside);
        layer.set(i, block);
        done += n;
      }
    };
    // Once the image's part is here, from the start: another write may have
    // changed the same block meanwhile.
    return waits.length ? Promise.all(waits).then(() => write(offset, from)) : put();
  };

  const disk = { size, read, write, failure: undefined };
  return disk;
}

/** Fetches the rest of an image into its cache, a few chunks at a time. */
export async function prefetch(image, stopped, parallel = 4) {
  const left = [...new Set(image.chunks)].filter(Boolean).map((name) => image.chunks.indexOf(name));
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (left.length && !stopped()) await image.chunk(left.shift());
    }),
  );
}
