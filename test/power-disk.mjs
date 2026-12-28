// Loaded by power.mjs in every thread of a machine's process: before a write
// to a volume it notes what was there, in `.undo` beside it, and forgets it
// once the volume is forced to the disk.

import fs from "node:fs";
import path from "node:path";

const BLOCK = 4096;
const volumes = new Map(); // descriptor -> that of its notes
const { openSync, writeSync, readSync, fsyncSync, closeSync, ftruncateSync } = fs;

fs.openSync = (file, ...rest) => {
  const fd = openSync(file, ...rest);
  if (/^disk(\.new)?$/.test(path.basename(String(file)))) volumes.set(fd, openSync(path.join(path.dirname(file), ".undo"), "a"));
  return fd;
};
fs.writeSync = (fd, bytes, from = 0, length = bytes.length - from, offset = null) => {
  const notes = volumes.get(fd);
  if (notes !== undefined) {
    const start = offset - (offset % BLOCK);
    const size = Math.ceil((offset + length) / BLOCK) * BLOCK - start;
    const note = Buffer.alloc(16 + size);
    note.writeBigUInt64LE(BigInt(start), 0);
    note.writeBigUInt64LE(BigInt(size), 8);
    readSync(fd, note, 16, size, start);
    writeSync(notes, note);
  }
  return writeSync(fd, bytes, from, length, offset);
};
fs.fsyncSync = (fd) => {
  fsyncSync(fd);
  const notes = volumes.get(fd);
  if (notes !== undefined) ftruncateSync(notes, 0);
};
fs.closeSync = (fd) => {
  const notes = volumes.get(fd);
  volumes.delete(fd);
  if (notes !== undefined) closeSync(notes);
  closeSync(fd);
};
