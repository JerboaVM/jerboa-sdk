// The options of run(), checked before anything starts.

import { JerboaError } from "./errors.mjs";

const KNOWN = ["cache", "data", "env", "files", "memory", "name", "network", "onlog", "outbound", "ports", "timeout"];
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MOUNTS_MAX = 16;
export const VOLUME_SIZE = 16 * 2 ** 30;

/** Where the images of jerboa/ keep their data, as their README files say. */
const DATA = {
  "adguard-home": "/opt/adguardhome/conf",
  alertmanager: "/var/lib/alertmanager",
  etcd: "/etcd-data",
  gotify: "/app/data",
  loki: "/var/lib/loki",
  mailpit: "/data",
  mongodb: "/data/db",
  mysql: "/var/lib/mysql",
  nats: "/data",
  ntfy: "/var/cache/ntfy",
  openbao: "/var/lib/openbao",
  pocketbase: "/pb_data",
  postgres: "/var/lib/postgresql/data",
  prometheus: "/var/lib/prometheus",
  pushgateway: "/data",
  qdrant: "/var/lib/qdrant/storage",
  registry: "/var/lib/registry",
  seaweedfs: "/data",
  "victoria-metrics": "/data",
  zot: "/var/lib/registry",
};

const invalid = (option, message) => new JerboaError("INVALID_OPTION", message, { option });
const isMap = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && !ArrayBuffer.isView(value);

/** "512M" or "1G" in bytes. */
function amount(option, value) {
  const [, number, unit] = (typeof value === "string" && /^([1-9]\d*)\s*([MG])(?:i?B)?$/i.exec(value)) || [];
  if (number) return Number(number) * 2 ** (unit.toUpperCase() === "G" ? 30 : 20);
  const bare = /^\d+$/.test(String(value));
  throw invalid(
    option,
    bare ? `${option}: ${JSON.stringify(value)} has no unit. Write "${value}M" or "1G"` : `${option}: ${JSON.stringify(value)} is not a size. Write "512M" or "1G"`,
  );
}

/** A path of the machine, without "." or repeated slashes. */
function guestPath(option, path) {
  const parts = path.split("/").filter((p) => p && p !== ".");
  if (!path.startsWith("/") || !parts.length || parts.includes("..") || path.includes("\0"))
    throw invalid(option, `${option}: ${JSON.stringify(path)} is not a path of the machine. Write a whole one, as "/etc/app.conf"`);
  if (parts[0] === ".jerboa") throw invalid(option, `${option}: ${path} is Jerboa's own`);
  return `/${parts.join("/")}`;
}

/** [6379], { 6379: 16379 } or { "53/udp": "0.0.0.0:5353" } as a list. */
function parsePorts(ports) {
  if (!Array.isArray(ports) && !isMap(ports)) throw invalid("ports", "ports: write [6379], or { 6379: 16379 } to choose the port of this computer");
  const entries = Array.isArray(ports) ? ports.map((p) => [p, 0]) : Object.entries(ports);
  const seen = new Set();
  return entries.map(([guest, host]) => {
    const [, port, protocol = "tcp"] = /^(\d+)(?:\/(tcp|udp))?$/.exec(guest) ?? [];
    const [, addr = "127.0.0.1", number] = /^(?:\[?([^\]]+?)\]?:)?(\d+)$/.exec(host) ?? [];
    if (!port || !Number(port) || port > 65535) throw invalid("ports", `ports: ${JSON.stringify(guest)} is not a port. Write 6379 or "53/udp"`);
    if (!number || number > 65535) throw invalid("ports", `ports: ${JSON.stringify(host)} is not where to publish ${guest}. Write 16379 or "0.0.0.0:16379"`);
    const key = `${Number(port)}/${protocol}`;
    if (seen.has(key)) throw invalid("ports", `ports: ${key} is there twice`);
    seen.add(key);
    return { key, host: Number(number), addr };
  });
}

/** Which folder of this computer keeps which directory of the machine. */
function parseData(data, ref) {
  if (typeof data === "string") {
    const path = ref.official && DATA[ref.repository];
    if (!path)
      throw invalid(
        "data",
        ref.official
          ? `data: ${ref.name} is not known to keep data. If it does, say where: { "/path/in/the/machine": ${JSON.stringify(data)} }`
          : `data: say which directory of ${ref.name} to keep: { "/path/in/the/machine": ${JSON.stringify(data)} }`,
      );
    data = { [path]: data };
  }
  if (!isMap(data)) throw invalid("data", 'data: write "./folder", or { "/path/in/the/machine": "./folder" }');
  const mounts = Object.entries(data).map(([path, to]) => {
    const { folder, size, ...rest } = typeof to === "string" ? { folder: to } : isMap(to) ? to : {};
    if (typeof folder !== "string" || !folder || Object.keys(rest).length)
      throw invalid("data", `data: ${path}: write a folder, or { folder, size: "20G" }`);
    return { path: guestPath("data", path), folder, size: size === undefined ? VOLUME_SIZE : amount("data", size) };
  });
  if (mounts.length > MOUNTS_MAX) throw invalid("data", `data: at most ${MOUNTS_MAX} directories`);
  // What holds another is mounted before it.
  return mounts.sort((a, b) => a.path.length - b.path.length);
}

function parseFiles(files, mounts) {
  if (!isMap(files)) throw invalid("files", 'files: write { "/path/in/the/machine": contents }');
  return Object.entries(files).map(([given, value]) => {
    const path = guestPath("files", given);
    const within = mounts.find((m) => path === m.path || path.startsWith(`${m.path}/`));
    if (within) throw invalid("files", `files: ${path} is in ${within.path}, which data keeps`);
    if (typeof value === "string") return { path, bytes: new TextEncoder().encode(value) };
    if (value instanceof ArrayBuffer) return { path, bytes: new Uint8Array(value) };
    if (ArrayBuffer.isView(value)) return { path, bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice() };
    if (isMap(value) && typeof value.from === "string" && value.from && Object.keys(value).length === 1) return { path, from: value.from };
    throw invalid("files", `files: ${path}: write a text, bytes, or { from: "./file-or-folder" }`);
  });
}

/** ref: from parseRef. Resolves to plain data that can cross to a thread. */
export function parseOptions(options, ref) {
  if (!isMap(options)) throw invalid(undefined, "the options are an object: run(image, { ports: [6379] })");
  for (const key of Object.keys(options)) {
    if (key === "internet") throw invalid(key, "internet is now called outbound");
    if (!KNOWN.includes(key)) throw invalid(key, `${key} is not an option. There are ${KNOWN.join(", ")}`);
  }
  const { env = {}, ports, network, name, memory, data, files, outbound = false, cache, timeout = 120_000, onlog } = options;
  if (!isMap(env)) throw invalid("env", 'env: write { NAME: "value" }');
  for (const [key, value] of Object.entries(env)) {
    if (!key || /[=\0]/.test(key)) throw invalid("env", `env: ${JSON.stringify(key)} is not the name of a variable`);
    if (!["string", "number", "boolean"].includes(typeof value)) throw invalid("env", `env: ${key} is not a text`);
  }
  if (name !== undefined && !(typeof name === "string" && NAME.test(name)))
    throw invalid("name", `name: ${JSON.stringify(name)}: use lowercase letters, digits and dashes`);
  if (typeof outbound !== "boolean") throw invalid("outbound", "outbound: true or false");
  if (!Number.isFinite(timeout) || timeout <= 0) throw invalid("timeout", "timeout: a number of milliseconds");
  if (onlog !== undefined && typeof onlog !== "function") throw invalid("onlog", "onlog: a function");
  if (cache !== undefined && (typeof cache !== "string" || !cache)) throw invalid("cache", "cache: a folder");
  const publish = ports === undefined ? [] : parsePorts(ports);
  if (!publish.length && !network)
    throw new JerboaError(
      "PORTS_REQUIRED",
      `${ref.name}: nothing could reach it. Give it ports, as { ports: [6379] }, or a network with others`,
      { image: ref.name },
    );
  const mounts = data === undefined ? [] : parseData(data, ref);
  return {
    env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
    ports: publish,
    memory: memory === undefined ? undefined : amount("memory", memory),
    data: mounts,
    files: files === undefined ? [] : parseFiles(files, mounts),
    outbound,
    cache,
    timeout,
  };
}
