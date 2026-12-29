#!/usr/bin/env node
// A copy of the registry with the images the tests use, so that they need
// neither the live one nor its limits:
//
//   node mirror.mjs pin           writes in images.json what each tag names now
//   node mirror.mjs fetch DIR     downloads those images into DIR
//
// and serve(DIR), for run.mjs. It gives what the registry gave, byte by
// byte, and fails on purpose when a test asks for it (see faults).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { unzstd } from "../src/node.mjs";
import { PLATFORM, REGISTRY, resolve } from "../src/registry.mjs";

const PINS = path.join(import.meta.dirname, "images.json");
const nothing = { get: async () => undefined, put: async () => {} };
const json = async (url) => {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url}: HTTP ${answer.status}`);
  return answer.json();
};
/** Where the copy keeps the answer to a request. */
const place = (pathname, range) => path.join(...pathname.split("/").filter(Boolean)) + (range ? `.${range.replace("bytes=", "")}` : "");

async function pin() {
  const { cdn } = await json(`${REGISTRY}/v2/`);
  const pins = JSON.parse(fs.readFileSync(PINS, "utf8"));
  for (const name of Object.keys(pins)) {
    const [repository, tag] = name.split(":");
    const { index, recipe } = await json(`${cdn}/tags/jerboa/${repository}/${tag}`);
    pins[name] = index ? { index } : { recipe };
  }
  fs.writeFileSync(PINS, `${JSON.stringify(pins, null, 2)}\n`);
}

async function download(dir) {
  const pins = JSON.parse(fs.readFileSync(PINS, "utf8"));
  const { cdn } = await json(`${REGISTRY}/v2/`);
  const real = globalThis.fetch;
  // The SDK itself asks, and checks what comes: here it is only kept.
  globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/v2/") return Response.json({ cdn });
    const tag = /^\/tags\/jerboa\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (tag) return Response.json(pins[`${tag[1]}:${tag[2]}`]);
    const file = path.join(dir, place(pathname, init?.headers?.Range));
    const range = Boolean(init?.headers?.Range);
    if (fs.existsSync(file)) return new Response(fs.readFileSync(file), { status: range ? 206 : 200 });
    const answer = await real(url, init);
    if (!answer.ok) return answer;
    const bytes = Buffer.from(await answer.arrayBuffer());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.new`, bytes);
    fs.renameSync(`${file}.new`, file);
    return new Response(bytes, { status: answer.status });
  };
  for (const name of Object.keys(pins)) {
    const image = await resolve(name, { cache: nothing, unzstd });
    const left = [...new Map(image.chunks.map((digest, i) => [digest, i])).entries()].filter(([digest]) => digest).map(([, i]) => i);
    const count = left.length;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (left.length) await image.chunk(left.pop());
      }),
    );
    console.log(`${name} (${PLATFORM}): ${count} parts`);
  }
  globalThis.fetch = real;
}

/**
 * Serves DIR on this computer. Resolves with { url, close() }.
 *
 * POST /faults sets what goes wrong from then on, a list of { path, times,
 * status, body, cut, flip, wait, skip }: requests whose path has `path` in
 * it, the first `times` of them (all if not given) after `skip`, answer `status` or `body`, stop
 * half way (cut), have a byte changed (flip) or come after `wait` ms.
 * GET /asked answers with every path asked for since then.
 */
export async function serve(dir) {
  const pins = JSON.parse(fs.readFileSync(PINS, "utf8"));
  let faults = [];
  let asked = [];
  const answer = (pathname, range) => {
    // Both in one host: preload.mjs sends here what goes to the registry's.
    if (pathname === "/v2/") return Buffer.from(JSON.stringify({ cdn: REGISTRY }));
    const tag = /^\/tags\/jerboa\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (tag) return pins[`${tag[1]}:${tag[2]}`] && Buffer.from(JSON.stringify(pins[`${tag[1]}:${tag[2]}`]));
    if (pathname.includes("..")) return undefined;
    const file = path.join(dir, place(pathname, range));
    return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  };
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://x");
    if (pathname === "/faults") {
      const parts = [];
      for await (const part of request) parts.push(part);
      faults = JSON.parse(Buffer.concat(parts));
      asked = [];
      return response.end();
    }
    if (pathname === "/asked") return response.end(JSON.stringify(asked));
    asked.push(pathname);
    const { range } = request.headers;
    const fault = faults.find((f) => pathname.includes(f.path) && !(f.skip > 0 && f.skip--) && (f.times === undefined || f.times-- > 0)) ?? {};
    if (fault.wait) await new Promise((done) => setTimeout(done, fault.wait));
    let bytes = fault.body === undefined ? answer(pathname, range) : Buffer.from(fault.body);
    if (fault.status || !bytes) return response.writeHead(fault.status ?? 404).end();
    if (fault.flip) (bytes = Buffer.from(bytes))[bytes.length >> 1] ^= 1;
    response.writeHead(range ? 206 : 200, { "content-length": bytes.length });
    if (!fault.cut) return response.end(bytes);
    response.write(bytes.subarray(0, bytes.length >> 1), () => response.destroy());
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

if (import.meta.main) {
  const [what, dir] = process.argv.slice(2);
  if (what === "pin") await pin();
  else if (what === "fetch" && dir) await download(path.resolve(dir));
  else {
    console.error("usage: mirror.mjs pin | fetch DIR");
    process.exit(2);
  }
}
