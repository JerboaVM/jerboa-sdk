// The types of the SDK. index.mjs says what each thing does.

/** A directory of this computer, and how much it may hold: "20G" (16G if not given). */
export type DataFolder = string | { folder: string; size?: string };

/** What a file of the machine holds: a text, bytes, or a file or folder of this computer. */
export type FileContents = string | ArrayBuffer | ArrayBufferView | { from: string };

/** A TCP port of the machine, or "53/udp". */
export type GuestPort = number | string;

export interface RunOptions {
  /**
   * What to publish on this computer: `[6379]` in a free port of 127.0.0.1,
   * `{ 6379: 16379 }` in that one, `{ "53/udp": "0.0.0.0:53" }` for others
   * to reach. Needed unless there is a `network`.
   */
  ports?: readonly GuestPort[] | Readonly<Record<GuestPort, number | string>>;
  /** Machines of one network reach each other by `name`. */
  network?: Network;
  /** What the others of its network call it. */
  name?: string;
  /** Lets the program call public addresses. It never lets anybody in. Off by default. */
  outbound?: boolean;
  /** The image's settings and the program's environment. */
  env?: Readonly<Record<string, string | number | boolean>>;
  /** Put in the machine before it starts, by their path there. */
  files?: Readonly<Record<string, FileContents>>;
  /**
   * What to keep for the next run: `{ "/path/there": "./folder" }`, or only
   * `"./folder"` for the data of an image of jerboa/.
   */
  data?: string | Readonly<Record<string, DataFolder>>;
  /** "512M" or "1G"; the image's own if not given. */
  memory?: string;
  /** A folder for downloads. */
  cache?: string;
  /** Milliseconds to wait until it serves: 120000 if not given. */
  timeout?: number;
  /** Called with each piece of its output. */
  onlog?: (text: string) => void;
}

export interface PublishedPort {
  guest: number;
  protocol: "tcp" | "udp";
  host: string;
  port: number;
}

/** How a machine ended. `error` is there if nobody asked it to and it went wrong. */
export interface Ending {
  code: number;
  error?: JerboaError;
  stats?: Record<string, unknown>;
}

/** A running machine, from `run`. `await using` stops it at the end of the block. */
export interface Machine extends AsyncDisposable {
  /** Its own: no other machine of this program has it. */
  readonly id: string;
  readonly name: string;
  readonly image: { readonly name: string; readonly tag?: string; readonly digest?: string };
  readonly state: "starting" | "running" | "stopping" | "stopped";
  readonly startedAt: Date;
  /** How many milliseconds it took to serve. */
  readonly bootMs?: number;
  readonly ports: readonly PublishedPort[];
  readonly network: { readonly ip: string; readonly subnet: string };
  /** In bytes. */
  readonly memory?: number;
  readonly data: readonly { readonly path: string; readonly folder: string }[];
  /** Where this computer reaches its first published port. */
  readonly host: string | undefined;
  readonly port: number | undefined;
  /** "127.0.0.1:53211" for a published port of the machine: 5432, or "53/udp". */
  address(guest: GuestPort): string;
  /** Waits until the program takes connections on a port, published or not. */
  serves(port: GuestPort, ms?: number): Promise<void>;
  /** The last of what it printed. */
  readonly logs: string;
  /** Resolves once it ends, however it does. */
  readonly exited: Promise<Ending>;
  /** Asks the program to end, and ends it after the grace (30000 ms). */
  stop(graceMs?: number): Promise<Ending>;
  /** Ends it at once, without telling the program. */
  kill(): Promise<Ending>;
}

/** Machines that reach each other by name, over TCP and UDP. */
export class Network {
  constructor(options?: { /** "10.0.2.0/24" if not given. */ subnet?: string });
  readonly subnet: string;
}

export type ErrorCode =
  | "DATA_INCOMPATIBLE"
  | "DATA_IN_USE"
  | "DISK_FULL"
  | "ENV_INVALID"
  | "ENV_REQUIRED"
  | "FILE_NOT_FOUND"
  | "FILE_UNREADABLE"
  | "FOLDER_UNUSABLE"
  | "IMAGE_CORRUPT"
  | "IMAGE_NOT_FOUND"
  | "IMAGE_PLATFORM"
  | "INTERNAL"
  | "INVALID_IMAGE_NAME"
  | "INVALID_OPTION"
  | "KERNEL_CRASH"
  | "NAME_IN_USE"
  | "NETWORK_FULL"
  | "OUT_OF_MEMORY"
  | "PORTS_REQUIRED"
  | "PORT_IN_USE"
  | "PORT_NOT_PUBLISHED"
  | "REGISTRY_UNAVAILABLE"
  | "SERVICE_EXITED"
  | "START_TIMEOUT"
  | "STOPPED"
  | "UNSUPPORTED_RUNTIME";

/** Every error of the SDK: a `code` that does not change, and the facts of the case. */
export class JerboaError extends Error {
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>);
  readonly name: "JerboaError";
  readonly code: ErrorCode;
  /** Of which image. */
  readonly image?: string;
  /** The last of what the machine printed. */
  readonly logs?: string;
  readonly exitCode?: number;
  readonly port?: number | string;
  readonly path?: string;
  readonly folder?: string;
  /** Which option of `run` is wrong. */
  readonly option?: string;
  /** Which variable of `env` is wrong. Its value is never told. */
  readonly variable?: string;
  readonly url?: string;
  /** What the registry answered. */
  readonly status?: number;
}

/**
 * Runs an image and resolves when it serves. `image` is what `jerboa run`
 * takes: `redis`, `jerboa/redis:7.2.16`, `jerboa/redis@sha256:...`.
 */
export function run(image: string, options?: RunOptions): Promise<Machine>;

/** The machines of this program that have not stopped. */
export function list(): Machine[];
