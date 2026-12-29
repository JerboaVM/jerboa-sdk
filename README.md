# Jerboa SDK (experimental)

Runs the images of the [Jerboa](https://github.com/JerboaVM/jerboa) registry
inside a Node program (24.20 or later), on
[its kernel](https://github.com/JerboaVM/jerboa-kernel) built as WebAssembly.
No daemon, no virtualization, nothing converted. Its API still changes, and
the package is not published yet: `npm run package` makes the file to install,
of 1 MB and without dependencies.

```js
import { run } from "@jerboa/sdk";

await using db = await run("jerboa/postgres", {
  ports: [5432],                          // a free port of 127.0.0.1
  env: { POSTGRES_PASSWORD: "secret" },
  data: "./db",                           // kept for the next run
});
db.host; db.port;                         // "127.0.0.1", 53211
// It stops by itself at the end of the block.
```

`src/index.d.ts` has the types of every option of `run` and every member of a
machine, and every `code` of the one kind of error there is, `JerboaError`.

- **ports** are needed unless the machine is on a network.
- **network**: machines of one `new Network({ subnet })` reach each other by
  `name`, over TCP and UDP. `outbound: true` lets one call the Internet; it
  never lets anybody in, and a machine never reaches this computer.
- **files**: `{ "/path": text or bytes, "/path": { from: "./folder" } }`,
  copied into the machine's disk before it starts.
- **data**: `{ "/path/in/the/machine": "./folder" }`. Only that directory is
  kept, on a volume of its own, so another version of the image goes on with
  it. For the images of `jerboa/` a folder is enough.
- The usual clients need nothing special: pg, postgres.js, Drizzle, Prisma,
  redis and ioredis are tested. mysql2 wants `allowPublicKeyRetrieval: true`,
  as with any MySQL 8 without TLS.
- The Redis image keeps its data in memory. To keep it, give it a
  configuration of your own in `files` (`/etc/redis/redis.conf`, with
  `dir /data` and `appendonly yes`) and `data: { "/data": "./redis" }`.
- A tag means what it did the last time, for up to a day; the registry is
  asked again behind. `name@sha256:...` pins an image.

It also runs on Bun 1.5, as an experiment, if Bun is started with
`BUN_JSC_useWasmMemory64=1` in its environment.

Limits: signatures of images are not checked, only digests; no browser; no
IPv6; datagrams over 1472 bytes do not leave a network; `files` have to fit
in what the image's disk has free.

## Working on it

```sh
git clone --recurse-submodules --shallow-submodules https://github.com/JerboaVM/jerboa-sdk.git
cd jerboa-sdk
npm ci && npm run build       # needs rustup; the rest comes by itself
npm run mirror                # a copy of the images the tests use, once
npm test                      # real machines; or npm test -- NAME...
npm run test:units            # the pieces, and what seldom goes wrong
npm run test:faults           # a registry that fails
npm run test:package          # the package, installed in a project
```

`kernel/` is the kernel's repository at the commit the SDK works with. To
move it, `git -C kernel fetch origin && git -C kernel checkout COMMIT`,
build, run the tests and commit it.

CI does the same on Linux, macOS and Windows and on Bun, and adds up the coverage
of all but the last (`scripts/coverage.mjs`). It has to be of every line, branch
and function. `example/` is a shop on Postgres, Redis and
Mailpit.

Every night, for longer than a change can wait (`nightly.yml`):

```sh
node test/run.mjs .work/mirror test/package.mjs clients   # the usual clients of databases
node test/images.mjs ../jerboa-images      # every version of every image, from the live registry
node test/power.mjs postgres 5             # power cuts while it writes, for 5 minutes
node test/run.mjs .work/mirror test/starts.mjs traefik 500
node test/run.mjs .work/mirror test/leaks.mjs 60
node test/run.mjs .work/mirror test/ends.mjs 60   # machines ended while they download
node test/fuzz.mjs 10                      # anything at all, given to what reads things from outside
```

It also runs the SDK's tests on the Node to come and on ARM64 Macs, which GitHub
has too few of to make every change wait for one.

What fails says how to have it again: a seed, or the number of a case.

## License

Apache-2.0. The kernel is linked with
[kwemu](https://github.com/pithings/unkernel), which is GPL-2.0-or-later: it
is downloaded and built, unmodified, and is no part of this repository. The
package has both in one file, which is under the GPL as a whole (`NOTICE`).
