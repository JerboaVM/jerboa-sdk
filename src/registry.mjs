// Images of a Jerboa registry, read as they are published: a tag names a
// recipe (or an index of one per platform), and a recipe lists the disk as
// chunks of 1 MiB, each one named by the SHA-256 of its bytes and stored
// compressed inside a pack.
//
// Everything after the tag is checked against the digest that names it, so
// only the tag's answer is taken on the CDN's word: name an image by digest
// (name@sha256:...) to pin it. Signatures are not checked here.

import { JerboaError } from "./errors.mjs";

export const REGISTRY = "https://registry.jerboa.dev";
export const PLATFORM = "linux/arm64";
export const CHUNK = 1 << 20;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HOST = /^(?:[a-z0-9]+(?:[.-]+[a-z0-9]+)*|\[[0-9a-f:.]+\])(?::\d+)?$/i;
const NAME = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
/** How long what a tag named is used: without asking the registry, and
 * without waiting for its answer. */
const FRESH_MS = 3600 * 1000;
const TAG_MS = 24 * 3600 * 1000;
const DISK_MAX = 64 * 2 ** 30;

const hex = (digest) => digest.slice(7);
const isDigest = (value) => typeof value === "string" && DIGEST.test(value);
const isMap = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const corrupt = (message, facts) => new JerboaError("IMAGE_CORRUPT", message, facts);

export async function sha256(bytes) {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" + Array.from(sum, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** "redis", "jerboa/redis:7.2", "host/ns/name@sha256:..." as its parts. */
export function parseRef(text) {
  const bad = (why) => new JerboaError("INVALID_IMAGE_NAME", `${JSON.stringify(text)} ${why}. Write "redis", "jerboa/redis:7.2.16" or "jerboa/redis@sha256:..."`, { image: text });
  if (typeof text !== "string") throw bad("is not an image name");
  let rest = text;
  let digest;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) throw bad("has no valid sha256 digest");
  }
  let tag = "latest";
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const parts = rest.split("/");
  if (parts.length === 1) parts.unshift("jerboa");
  let registry = REGISTRY;
  if (parts.length === 3) {
    registry = `https://${parts[0]}`;
    if (!HOST.test(parts.shift()) || !URL.canParse(registry)) throw bad("does not start with the address of a registry");
  }
  const [namespace, repository] = parts;
  if (parts.length !== 2 || !NAME.test(namespace) || !NAME.test(repository) || !TAG.test(tag))
    throw bad("is not an image name");
  return { registry, namespace, repository, tag, digest, name: `${namespace}/${repository}`, official: registry === REGISTRY && namespace === "jerboa" };
}

/** fetch, tried again when the network or the server fails for a moment. */
async function get(url, { headers = {}, want = 200, tries = 4 } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 250 * 4 ** (attempt - 1)));
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
      if (response.status === want) return new Uint8Array(await response.arrayBuffer());
      await response.body?.cancel();
      last = new JerboaError("REGISTRY_UNAVAILABLE", `the registry answers HTTP ${response.status} at ${url}`, { url, status: response.status });
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      last = new JerboaError("REGISTRY_UNAVAILABLE", `the registry cannot be reached at ${url}: ${error.cause?.message ?? error.message}`, { url });
    }
  }
  throw last;
}
/** An object in JSON; what is not one is `wrong()`. */
function json(bytes, wrong) {
  try {
    const value = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes));
    if (isMap(value)) return value;
  } catch {}
  throw wrong();
}
/** What no digest names: a proxy or the page of a Wi-Fi may answer instead. */
async function getJson(url, options) {
  return json(
    await get(url, options),
    () => new JerboaError("REGISTRY_UNAVAILABLE", `something that is not the registry answers at ${url}: a proxy, or a network to sign in to`, { url }),
  );
}

async function named(url, digest) {
  const bytes = await get(url);
  if ((await sha256(bytes)) !== digest) throw corrupt(`${url}: not what its digest says`, { url });
  return bytes;
}

/** The chunks of a disk in order: a digest, or null for one of zeros. */
export function parseDisk(recipe) {
  if (recipe.toolset?.version !== "jerboa-disk/1")
    throw new JerboaError("IMAGE_PLATFORM", "the image is for Jerboa's old kernel: use a newer version of it");
  const size = recipe.diskSize;
  if (!Number.isSafeInteger(size) || size <= 0 || size > DISK_MAX) throw corrupt("the image's recipe: bad disk size");
  const manifest = json(String(recipe.manifest), () => corrupt("the image's recipe: it does not say what the disk holds"));
  if (manifest.chunkSize !== CHUNK) throw corrupt("the image's recipe: unknown chunk size");
  if (!Array.isArray(manifest.chunks)) throw corrupt("the image's recipe: no list of chunks");
  const total = Math.ceil(size / CHUNK);
  const chunks = [];
  for (const entry of manifest.chunks) {
    const zeros = /^zero:([1-9][0-9]*)$/.exec(entry);
    if (zeros) {
      const n = Number(zeros[1]);
      if (n > total - chunks.length) throw corrupt("the image's recipe: more chunks than the disk has");
      for (let i = 0; i < n; i++) chunks.push(null);
    } else if (isDigest(entry)) chunks.push(entry);
    else throw corrupt("the image's recipe: bad chunk");
  }
  if (chunks.length !== total) throw corrupt("the image's recipe: the chunks do not make the disk");
  return chunks;
}

/**
 * Finds an image. cache: { get(key), put(key, bytes) } for what never
 * changes; unzstd: decompresses a frame to at most a number of bytes.
 * Resolves with { ref, digest, config, size, diskDigest, chunks, chunk(i) }.
 */
export async function resolve(text, { cache, unzstd }) {
  const ref = parseRef(text);
  const nonsense = (what) => () => corrupt(`${text}: the registry gave ${what}`, { image: text });
  const kept = async (key, load) => {
    const held = await cache.get(key);
    if (held) return held;
    const bytes = await load();
    await cache.put(key, bytes);
    return bytes;
  };
  let cdn;
  const base = async (options) => (cdn ??= (await getJson(`${ref.registry}/v2/`, options)).cdn);

  let digest = ref.digest;
  if (!digest) {
    // What the tag named the last time. Asking again takes longer than the
    // machine does to start, so within a day that is what runs, and the
    // answer is for the next time.
    const key = `name-${new URL(ref.registry).host}-${ref.namespace}-${ref.repository}-${ref.tag}`;
    const ask = async (options) => {
      const path = `/tags/${ref.namespace}/${ref.repository}/${encodeURIComponent(ref.tag)}`;
      const named = await getJson((await base(options)) + path, options);
      let digest = named.recipe;
      if (named.index) {
        if (!isDigest(named.index)) throw nonsense("a bad digest")();
        const index = json(await kept(hex(named.index), async () => namedAt(`/indexes/${hex(named.index)}.json`, named.index)), nonsense("a bad index"));
        if (!Array.isArray(index.manifests)) throw nonsense("an index with nothing in it")();
        digest = index.manifests.find((m) => m?.platform === PLATFORM)?.digest;
        if (!digest) throw new JerboaError("IMAGE_PLATFORM", `${text} is not published for ${PLATFORM}`, { image: text });
      }
      if (!isDigest(digest)) throw nonsense("a bad digest")();
      await cache.put(key, new TextEncoder().encode(JSON.stringify({ digest, at: Date.now() })));
      return digest;
    };
    const held = await cache.get(key).then((bytes) => bytes && JSON.parse(new TextDecoder().decode(bytes)));
    const age = held ? Date.now() - held.at : Infinity;
    if (age >= 0 && age < TAG_MS) {
      digest = held.digest;
      if (age > FRESH_MS) ask({ tries: 1 }).catch(() => {}); // the next time asks again
    } else
      try {
        digest = await ask({ tries: held ? 1 : 4 });
      } catch (error) {
        if (error.status === 404) throw missing();
        // Offline, the last one is better than none.
        if (error.code !== "REGISTRY_UNAVAILABLE" || error.status !== undefined || !held) throw error;
        digest = held.digest;
      }
  }
  function missing() {
    return new JerboaError("IMAGE_NOT_FOUND", `${text}: the registry has no such image`, { image: text });
  }
  async function namedAt(path, digest) {
    return named((await base()) + path, digest);
  }

  const recipe = json(
    await kept(hex(digest), () =>
      namedAt(`/recipes/${hex(digest)}.json`, digest).catch((error) => {
        throw error.status === 404 ? missing() : error;
      }),
    ),
    nonsense("a bad recipe"),
  );
  if (recipe.platform !== PLATFORM) throw new JerboaError("IMAGE_PLATFORM", `${text} is for ${recipe.platform}, not ${PLATFORM}`, { image: text });
  const chunks = parseDisk(recipe);

  let places;
  const locations = () =>
    (places ??= (async () => (await getJson(`${await base()}/locations/${hex(digest)}.json`)).blobs)().catch((error) => {
      places = undefined;
      throw error;
    }));
  const download = async (name, length) => {
    const at = (await locations())?.[name];
    if (!isDigest(at?.pack) || !Number.isSafeInteger(at.offset) || at.offset < 0 || !Number.isSafeInteger(at.length) || at.length <= 0 || at.length > 2 * CHUNK)
      throw corrupt(`${text}: the registry does not say where part ${name} is`, { image: text });
    const range = { Range: `bytes=${at.offset}-${at.offset + at.length - 1}` };
    const packed = await get(`${await base()}/packs/${hex(at.pack)}`, { headers: range, want: 206 });
    const bytes = await unzstd(packed, length).catch(() => undefined);
    if (bytes?.length !== length || (await sha256(bytes)) !== name)
      throw corrupt(`${text}: part ${name} is not what its digest says`, { image: text });
    return bytes;
  };
  return {
    ref,
    digest,
    config: isMap(recipe.config) ? recipe.config : {},
    size: recipe.diskSize,
    diskDigest: recipe.diskDigest,
    chunks,
    /** The bytes of chunk i, which is not one of zeros. */
    async chunk(i) {
      const name = chunks[i];
      const length = Math.min(CHUNK, recipe.diskSize - i * CHUNK);
      const held = await cache.get(hex(name));
      if (held?.length === length && (await sha256(held)) === name) return held;
      const bytes = await download(name, length);
      await cache.put(hex(name), bytes);
      return bytes;
    },
  };
}
