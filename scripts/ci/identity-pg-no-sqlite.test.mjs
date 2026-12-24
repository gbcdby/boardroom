import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

test("identity fixed preload never resolves or loads the actual SQLite package; ESM/CJS attempts fatal", () => {
  const root = mkdtempSync(join(tmpdir(), "identity-deny-contract-"));
  try {
    for (const name of ["identity-pg-no-sqlite.cjs", "identity-pg-denied-export.cjs"])
      copyFileSync(fileURLToPath(new URL("./" + name, import.meta.url)), join(root, name));
    const real = join(root, "node_modules/better-sqlite3");
    mkdirSync(real, { recursive: true });
    const marker = join(root, "real-loaded");
    writeFileSync(join(real, "index.js"), 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "loaded"); throw Error("REAL PACKAGE LOADED");');
    const fixture = join(root, "actual.mjs");
    const dir = join(root, "logs");
    mkdirSync(dir, { mode: 0o700 });
    const run = (label, body) => {
      writeFileSync(fixture, body);
      const log = join(dir, label + ".log");
      writeFileSync(log, "", { mode: 0o600 });
      const result = spawnSync(process.execPath, ["--require", join(root, "identity-pg-no-sqlite.cjs"), fixture], {
        env: { PATH: process.env.PATH, BOARDROOM_IDENTITY_GUARD_LOG: log }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(existsSync(marker), false, "the fake real module must never execute");
      return { result, log: readFileSync(log, "utf8") };
    };
    const positive = run("positive", 'import DB from "better-sqlite3";import {createRequire} from "node:module";import assert from "node:assert/strict";assert.equal(DB,createRequire(import.meta.url)("better-sqlite3"));assert.equal(typeof DB,"function");');
    assert.equal(positive.result.status, 0, positive.result.stderr);
    assert.doesNotMatch(positive.log, /attempt:/);
    for (const [label, body] of [
      ["new", 'import DB from "better-sqlite3";try{new DB(":memory:")}catch{}'],
      ["call", 'import{createRequire}from"node:module";try{createRequire(import.meta.url)("better-sqlite3")(":memory:")}catch{}'],
      ["member", 'import DB from "better-sqlite3";try{void DB.prototype}catch{}'],
      ["subpath", 'try{await import("better-sqlite3/lib/index.js")}catch{}'],
      ["absolute", 'try{await import(' + JSON.stringify(pathToFileURL(join(real, "index.js")).href) + ')}catch{}'],
      ["require-absolute", 'import{createRequire}from"node:module";try{createRequire(import.meta.url)(' + JSON.stringify(join(real, "index.js")) + ')}catch{}'],
      ["native", 'try{await import("node:sqlite")}catch{}'],
      ["dlopen", 'try{process.dlopen({}, "/nonexistent/better_sqlite3.node")}catch{}'],
    ]) {
      const denied = run(label, body);
      assert.equal(denied.result.status, 97, denied.result.stderr);
      assert.match(denied.log, /attempt:\d+/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
