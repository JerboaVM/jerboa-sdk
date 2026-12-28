// The thread of one machine: runs it, and does what index.mjs asks.

import { parentPort, workerData } from "node:worker_threads";

import { pack } from "./errors.mjs";
import { run } from "./machine.mjs";
import { macOf } from "../kernel/wasm/net.mjs";

/** The network as this machine sees it: the others, each behind a port. */
class Peers {
  members = new Map();
  constructor(place, name) {
    Object.assign(this, place); // addr, prefix, gateway, dns
    this.name = name;
  }
  add({ addr, name, port }) {
    const peer = { name, mac: macOf(addr), deliver: (frame) => port.postMessage(frame, [frame.buffer]) };
    this.members.set(addr, peer);
    port.on("message", (frame) => router?.(frame));
    port.on("close", () => this.members.get(addr) === peer && this.members.delete(addr));
  }
  find(name) {
    if (name === this.name) return this.addr;
    for (const [addr, peer] of this.members) if (peer.name === name) return addr;
  }
}
let router;

const { ref, options, modules, place, name } = workerData;
const network = new Peers(place, name);
const post = (type, value) => parentPort.postMessage({ type, value });
let machine;
let ended = false; // asked to stop before it was up
/**
 * Ends this thread, which is not left to index.mjs: ended from outside while
 * it begins to decompress, Node 24 takes the whole program with it.
 */
const leave = () => process.exit();

const asks = {
  peer: (peer) => network.add(peer),
  serves: ({ port, ms }) => machine.serves(port, ms),
  stop: (graceMs) => {
    if (machine) machine.stop(graceMs);
    else ended = true;
  },
  // Before it is up there is nothing of it to end but the thread.
  kill: () => (machine ? machine.kill() : leave()),
  leave: () => leave(),
};
parentPort.on("message", async ({ type, value, id }) => {
  try {
    await asks[type](value);
    if (id) post("answer", { id });
  } catch (error) {
    if (id) post("answer", { id, error: pack(error) });
  }
});

try {
  machine = await run(ref, {
    ...options,
    name,
    modules,
    network,
    onrouter: (deliver) => (router = deliver),
    onlog: (text) => post("log", text),
    onports: () => machine && post("ports", machine.ports),
  });
  post("up", { digest: machine.digest, memory: machine.memory, ports: machine.ports });
  if (ended) machine.kill();
  const { code, error, stats } = await machine.exited;
  post("exited", { code, error: error && pack(error), stats });
} catch (error) {
  post("failed", pack(error));
}
leave();
