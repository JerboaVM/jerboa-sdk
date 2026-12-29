// The types of the SDK, as a program written in TypeScript meets them. It is
// compiled and never run: each line marked has to be an error.

import { JerboaError, Network, list, run, type Ending, type ErrorCode, type Machine, type RunOptions } from "@jerboa/sdk";

const network = new Network({ subnet: "10.5.0.0/24" });
const subnet: string = network.subnet;

export async function right(): Promise<string> {
  await using db: Machine = await run("jerboa/postgres", {
    ports: [5432],
    env: { POSTGRES_PASSWORD: "secret", PGPORT: 5432, DEBUG: true },
    data: "./db",
    memory: "512M",
    timeout: 5000,
    onlog: (text) => console.log(text.length),
  });
  await run("redis", { network, name: "cache", ports: { 6379: 16379, "53/udp": "0.0.0.0:53" } });
  await run("nginx", {
    network,
    outbound: true,
    files: { "/a": "text", "/b": Uint8Array.of(1), "/c": Buffer.from("x"), "/d": { from: "./folder" } },
    data: { "/e": "./e", "/f": { folder: "./f", size: "20G" } },
  });
  await db.serves(5432, 1000);
  const port: number | undefined = db.port;
  const published = db.ports[0];
  if (published) console.log(published.protocol satisfies "tcp" | "udp", published.port + 1);
  const ending: Ending = await db.stop(1000);
  for (const vm of list()) await vm.kill();
  return `${db.address(5432)} ${port} ${ending.code} ${ending.error?.code} ${subnet}`;
}

export function told(error: unknown): string {
  if (!(error instanceof JerboaError)) throw error;
  const code: ErrorCode = error.code;
  if (error.code === "PORT_IN_USE") return `${error.port}`;
  // @ts-expect-error a code that does not exist
  if (error.code === "PORT_TAKEN") return "";
  return `${code} ${error.logs} ${error.option}`;
}

export const options: RunOptions[] = [
  {},
  // @ts-expect-error an option that does not exist
  { prots: [5432] },
  // @ts-expect-error a size needs its unit, in a text
  { memory: 512 },
  // @ts-expect-error a value that is not one
  { env: { A: { b: 1 } } },
  // @ts-expect-error neither a text, nor bytes, nor a file
  { files: { "/a": 7 } },
  // @ts-expect-error it is a Network
  { network: "10.5.0.0/24" },
];
// @ts-expect-error a machine is not made by hand
export const machine = new Machine();
export const wrong = async () => {
  const vm = await run("redis", { ports: [6379] });
  // @ts-expect-error what a machine says cannot be changed
  vm.state = "stopped";
};
