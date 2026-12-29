// How an image is set up from the environment of a run, as Jerboa's daemon
// does it (internal/imageconfig, internal/dbinit): an image that takes
// settings says so in /.jerboa/templates.json, which holds the names of its
// configuration files, the variables they take and how its database starts.

import { JerboaError } from "./errors.mjs";

const DIR = "/.jerboa";
export const SPEC = `${DIR}/templates.json`;
export const CONFIG = `${DIR}/config`;
const TEMPLATE_MAX = 256 << 10;
const VALUE_MAX = 64 << 10;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Where each database keeps its own, and says which version wrote it. */
export const ENGINE_DATA = { postgres: "/var/lib/postgresql/data", mysql: "/var/lib/mysql" };
export const POSTGRES_VERSION = "pgdata/PG_VERSION";
const ENGINE = {
  postgres: ["POSTGRES_PASSWORD", "POSTGRES_USER", "POSTGRES_DB"],
  mysql: ["MYSQL_ROOT_PASSWORD", "MYSQL_DATABASE", "MYSQL_USER", "MYSQL_PASSWORD"],
};

const isMap = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value) => value === undefined || typeof value === "string";
function isPattern(value) {
  try {
    return isText(value) && Boolean(new RegExp(`^(?:${value})$`));
  } catch {
    return false;
  }
}

export function parseSpec(bytes) {
  const corrupt = (why) => new JerboaError("IMAGE_CORRUPT", `the image's ${SPEC}: ${why}`);
  let spec;
  try {
    spec = JSON.parse(new TextDecoder().decode(bytes));
  } catch {}
  if (!isMap(spec)) throw corrupt("it is not a list of settings");
  if (spec.version !== 1) throw corrupt(`version ${JSON.stringify(spec.version)} is not known`);
  spec.files ??= [];
  spec.vars ??= {};
  if (!Array.isArray(spec.files) || !isMap(spec.vars)) throw corrupt("bad files or variables");
  if (spec.files.length > 64 || Object.keys(spec.vars).length > 128) throw corrupt("too large");
  for (const file of spec.files)
    if (typeof file !== "string" || !file.startsWith("/") || file.split("/").includes("..") || file.startsWith(`${DIR}/`)) throw corrupt(`bad file ${JSON.stringify(file)}`);
  for (const [name, rule] of Object.entries(spec.vars))
    if (!NAME.test(name) || name === "__proto__" || !isMap(rule) || !isText(rule.default) || !isPattern(rule.pattern)) throw corrupt(`bad variable ${name}`);
  const { init } = spec;
  if (init && !(isMap(init) && typeof init.engine === "string" && Object.hasOwn(ENGINE, init.engine) && [init.user, init.password, init.database].every(isText)))
    throw corrupt("it does not say how to start its database");
  return spec;
}

/** Errors name the variable and never its value, which may be a secret. */
function check(name, value, { multiline, pattern }) {
  if (new TextEncoder().encode(value).length > VALUE_MAX) throw wrong(name, `${name}: longer than ${VALUE_MAX} bytes`);
  if (value.includes("\0")) throw wrong(name, `${name}: holds a zero byte`);
  if (!multiline && /[\r\n]/.test(value)) throw wrong(name, `${name}: holds a line break, which the image does not allow`);
  if (pattern && !new RegExp(`^(?:${pattern})$`).test(value))
    throw wrong(name, `${name}: does not match what the image takes for it, ${pattern}`);
}

/** The value of every variable, and the environment the program gets. */
export function resolveValues(spec, env) {
  const values = {};
  const missing = [];
  for (const [name, rule] of Object.entries(spec.vars)) {
    const given = Object.hasOwn(env, name);
    if (!given && rule.required) {
      missing.push(name);
      continue;
    }
    values[name] = given ? env[name] : (rule.default ?? "");
    check(name, values[name], rule);
  }
  if (missing.length) throw wrong(missing[0], `the image needs ${missing.join(", ")}: give it in env`, "ENV_REQUIRED");
  const engine = spec.init ? ENGINE[spec.init.engine] : [];
  const program = Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) => !spec.vars[name]?.secret && !/PASSWORD$/.test(engine.includes(name) ? name : "") && !/[\r\n]/.test(value),
    ),
  );
  return { values, program };
}

/** Replaces ${NAME} of the given names; $${NAME} is the text ${NAME}. */
export function render(source, values) {
  const out = source.replace(/(\$?)\$\{([^}]*)\}/g, (whole, dollar, name) => {
    if (!Object.hasOwn(values, name)) return whole;
    return dollar ? `\${${name}}` : values[name];
  });
  if (out.length > TEMPLATE_MAX) throw new JerboaError("ENV_INVALID", "env: a configuration file of the image is too large once filled in");
  return out;
}

const wrong = (variable, message, code = "ENV_INVALID") => new JerboaError(code, message, { variable });
const orElse = (value, other) => (value ? value : other);

/** What the run asks of the image's database, or null. */
export function planInit(init, env) {
  if (!init || !ENGINE[init.engine].some((name) => Object.hasOwn(env, name))) return null;
  if (init.engine === "postgres") {
    const password = env.POSTGRES_PASSWORD;
    if (!password) throw wrong("POSTGRES_PASSWORD", "POSTGRES_USER and POSTGRES_DB need POSTGRES_PASSWORD in env", "ENV_REQUIRED");
    const user = orElse(env.POSTGRES_USER, init.user);
    return { user, password, database: orElse(env.POSTGRES_DB, user) };
  }
  const root = env.MYSQL_ROOT_PASSWORD;
  const [user, password, database] = [env.MYSQL_USER, env.MYSQL_PASSWORD, env.MYSQL_DATABASE];
  if (!root) throw wrong("MYSQL_ROOT_PASSWORD", "the database needs MYSQL_ROOT_PASSWORD in env", "ENV_REQUIRED");
  if (user === "root") throw wrong("MYSQL_USER", "MYSQL_USER cannot be root: MYSQL_ROOT_PASSWORD sets its password");
  if (!user !== !password) throw wrong(user ? "MYSQL_PASSWORD" : "MYSQL_USER", "MYSQL_USER and MYSQL_PASSWORD go together", "ENV_REQUIRED");
  return { root, user, password, database };
}

/**
 * What a database is told besides what the run asks, as files that go before
 * those of the run, which win. MySQL writes with O_DIRECT if nothing is said,
 * and then never forces to the disk the copy it repairs a page with: after a
 * power cut it may not start. With fsync it does, and is as fast.
 */
export function engineFiles(engine, files) {
  if (engine !== "mysql" || files.some(({ path }) => path === "/etc/my.cnf")) return [];
  // The first by name: any other file of the directory changes it.
  return [{ path: "/etc/mysql/conf.d/00-jerboa.cnf", kind: "f", bytes: new TextEncoder().encode("[mysqld]\ninnodb_flush_method=fsync\n") }];
}

/** What a MySQL server runs before it listens. */
export function mysqlInit({ root, user, password, database }) {
  const text = (s) =>
    `'${s.replace(/[\\'\n\r\x1a]/g, (c) => ({ "\\": "\\\\", "'": "\\'", "\n": "\\n", "\r": "\\r", "\x1a": "\\Z" })[c])}'`;
  const name = (s) => `\`${s.replaceAll("`", "``")}\``;
  let sql = "";
  for (const host of ["%", "localhost"]) sql += `ALTER USER IF EXISTS 'root'@'${host}' IDENTIFIED BY ${text(root)};\n`;
  if (database) sql += `CREATE DATABASE IF NOT EXISTS ${name(database)};\n`;
  if (user) {
    sql += `CREATE USER IF NOT EXISTS ${text(user)}@'%' IDENTIFIED BY ${text(password)};\n`;
    if (database) sql += `GRANT ALL ON ${name(database)}.* TO ${text(user)}@'%';\n`;
  }
  return sql;
}
