#!/usr/bin/env node
// The coverage of every system, version of Node and thread, as one:
//
//   node coverage.mjs keep RAW FILE     what NODE_V8_COVERAGE=RAW left about the
//                                       SDK, with no path of this computer
//   node coverage.mjs report FILE...    adds them up, and fails if it is less than
//                                       coverage.json says
//
// coverage.json only goes up: it ends in 100. What cannot be tested is told
// to c8 with a comment that says why, and `ignored` counts those comments.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = import.meta.dirname;
const root = path.resolve(here, "..");
const [what, ...args] = process.argv.slice(2);

const sources = fs.readdirSync(path.join(root, "src")).map((name) => `src/${name}`);

if (what === "keep") {
  const [raw, out] = args;
  const result = [];
  for (const name of fs.readdirSync(raw))
    for (const script of JSON.parse(fs.readFileSync(path.join(raw, name), "utf8")).result) {
      if (!script.url.startsWith("file:")) continue;
      const file = path.relative(root, fileURLToPath(script.url)).split(path.sep).join("/");
      if (sources.includes(file)) result.push({ ...script, url: file });
    }
  if (!result.length) throw new Error(`nothing about the SDK in ${raw}`);
  fs.writeFileSync(out, JSON.stringify({ result }));
  console.log(`${result.length} scripts of ${fs.readdirSync(raw).length} threads`);
} else if (what === "report" && args.length) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "jerboa-coverage-"));
  args.forEach((file, i) => {
    const { result } = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const script of result) script.url = pathToFileURL(path.join(root, script.url)).href;
    fs.writeFileSync(path.join(temporary, `coverage-${i}.json`), JSON.stringify({ result }));
  });
  const { ignored, ...least } = JSON.parse(fs.readFileSync(path.join(here, "coverage.json"), "utf8"));
  const marks = sources.flatMap((file) => fs.readFileSync(path.join(root, file), "utf8").split("\n").flatMap((line, i) => (/(c8|v8|istanbul) ignore/.test(line) ? [`${file}:${i + 1}`] : [])));
  if (marks.length !== ignored) {
    console.error(`${marks.length} places are left out and coverage.json says ${ignored}: ${marks.join(", ")}`);
    process.exitCode = 1;
  }
  const c8 = path.join(root, "node_modules/c8/bin/c8.js");
  try {
    execFileSync(
      process.execPath,
      [c8, "report", "--all", "--temp-directory", temporary, "--reports-dir", path.join(root, ".work/report"), "-r", "text", "-r", "html", "-r", "json-summary",
        ...sources.flatMap((file) => ["--include", file]),
        "--check-coverage", ...Object.entries(least).flatMap(([k, v]) => [`--${k}`, String(v)])],
      { cwd: root, stdio: "inherit" },
    );
  } catch {
    process.exitCode = 1; // c8 said why
  }
  fs.rmSync(temporary, { recursive: true, force: true });
} else {
  console.error("usage: coverage.mjs keep RAW FILE | report FILE...");
  process.exit(2);
}
