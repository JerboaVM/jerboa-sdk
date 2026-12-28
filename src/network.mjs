// Which machines reach each other. Each has a router of its own (net.mjs) in
// its thread; what goes from one to another crosses straight between both.

import { MessageChannel } from "node:worker_threads";

import { JerboaError } from "./errors.mjs";

const PRIVATE = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
];
const number = (addr) => addr.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const dotted = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");

/** The first address of "10.5.0.0/24", its prefix and how many it has. */
function parseSubnet(subnet) {
  const bad = (why) => new JerboaError("INVALID_OPTION", `subnet: ${JSON.stringify(subnet)} ${why}`, { option: "subnet" });
  const [, addr, bits] = /^((?:\d{1,3}\.){3}\d{1,3})\/(\d{1,2})$/.exec(subnet) ?? [];
  if (!addr || addr.split(".").some((part) => part > 255)) throw bad('is not a subnet. Write one as "10.5.0.0/24"');
  const prefix = Number(bits);
  if (prefix < 16 || prefix > 28) throw bad("has to be from /16 to /28");
  const base = number(addr);
  const size = 2 ** (32 - prefix);
  if (base % size) throw bad(`does not start there. Write "${dotted(base - (base % size))}/${prefix}"`);
  if (!PRIVATE.some(([net, bits]) => base >= number(net) && base < number(net) + 2 ** (32 - bits)))
    throw bad("is of the Internet. Use one in 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16");
  return { base, prefix, size };
}

export class Network {
  #members = new Map(); // address -> { name, thread }
  #range;

  /** subnet: "10.5.0.0/24". Networks do not see each other: two may have the same. */
  constructor({ subnet = "10.0.2.0/24", ...rest } = {}) {
    const [other] = Object.keys(rest);
    if (other) throw new JerboaError("INVALID_OPTION", `Network: ${other} is not an option. There is subnet`, { option: other });
    this.#range = parseSubnet(subnet);
    this.subnet = subnet;
  }

  /**
   * For run(): an address for a new machine, and its way to the others.
   * start(place) starts its thread, place being plain data for its router.
   */
  add(name, start) {
    const { base, prefix, size } = this.#range;
    for (const member of this.#members.values())
      if (member.name === name) throw new JerboaError("NAME_IN_USE", `name: another machine of the network is called ${name}`, { machine: name });
    // The first ones are the network's, its router's and its names'.
    let host = 4;
    while (this.#members.has(dotted(base + host))) host++;
    if (host > size - 2) throw new JerboaError("NETWORK_FULL", `${this.subnet} has no address left for ${name}`, { subnet: this.subnet });
    const addr = dotted(base + host);
    const thread = start({ addr, prefix, gateway: dotted(base + 2), dns: dotted(base + 3) });
    for (const [other, member] of this.#members) {
      const { port1, port2 } = new MessageChannel();
      thread.postMessage({ type: "peer", value: { addr: other, name: member.name, port: port1 } }, [port1]);
      member.thread.postMessage({ type: "peer", value: { addr, name, port: port2 } }, [port2]);
    }
    this.#members.set(addr, { name, thread });
    return { addr, thread, leave: () => this.#members.delete(addr) };
  }
}
