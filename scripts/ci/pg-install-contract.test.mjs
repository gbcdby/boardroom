import assert from "node:assert/strict";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const source = (path) => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const manifest = JSON.parse(source("package.json"));
const lock = JSON.parse(source("package-lock.json"));

// Explicit declaration-only package retained to compile historical source.
// All executable SQLite packages and alias targets remain prohibited.
const engineName = (name) => /^(?:@(?:libsql|sqlite\.org)\/|(?:better-)?sqlite(?:3)?$|(?:wa-)?sqlite(?:-wasm)?$|sql\.js$|libsql$)/i.test(name);
function assertPgInstall(manifest, lock) {
  assert.equal(lock.lockfileVersion, 3);
  const root = lock.packages[""];
  assert.deepEqual(root.dependencies, manifest.dependencies);
  assert.deepEqual(root.devDependencies, manifest.devDependencies);
  for (const [path, pkg] of Object.entries(lock.packages)) {
    const name = path.split("node_modules/").at(-1);
    assert.ok(!engineName(name) && (!pkg.name || !engineName(pkg.name)), "SQLite engine in lock: " + path);
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [dependency, specifier] of Object.entries(pkg[field] ?? {})) {
        assert.ok(!engineName(dependency), "SQLite engine dependency: " + dependency);
        if (typeof specifier === "string" && specifier.startsWith("npm:")) {
          const alias = specifier.slice(4).replace(/@[^@/]*$/, "");
          assert.ok(!engineName(alias), "SQLite engine alias: " + alias);
        }
      }
    }
  }
  const declaration = lock.packages["node_modules/@types/better-sqlite3"];
  assert.equal(declaration.dev, true);
  assert.notEqual(declaration.hasInstallScript, true);
}

test("ordinary install lock is engine-free; historical declarations remain dev-only", () => {
  assertPgInstall(manifest, lock);
  const forged = structuredClone(lock);
  forged.packages["node_modules/wrapper"] = { dependencies: { sqlite3: "1" } };
  assert.throws(() => assertPgInstall(manifest, forged), /SQLite engine dependency/);
  forged.packages["node_modules/wrapper"].dependencies = { harmless: "npm:better-sqlite3@1" };
  assert.throws(() => assertPgInstall(manifest, forged), /SQLite engine alias/);
});

test("ordinary native build retains non-SQLite platform capabilities only", () => {
  assert.equal(manifest.scripts.postinstall, "node scripts/build-maintenance-platform.mjs");
  const builder = source("scripts/build-maintenance-platform.mjs");
  assert.doesNotMatch(builder, /sqlite/i);
  for (const name of ["maintenance-darwin.c", "postgres-public-directory.c",
    "maintenance-restore-directory.c", "maintenance-source-files.c"]) assert.ok(builder.includes(name), name);
});

test("Darwin host admission is independent of historical extension and rejects unsafe observer files", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pg-darwin-admission-"));
  try {
    const sourceDir = join(root, "src/server/storage/maintenance");
    const buildDir = join(root, "build/maintenance-platform");
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(buildDir, { recursive: true });
    for (const name of ["darwin.ts", "error.ts"]) {
      copyFileSync(fileURLToPath(new URL("../../src/server/storage/maintenance/" + name, import.meta.url)), join(sourceDir, name));
    }
    symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
    const { assertDarwinMaintenanceAvailable, bindDarwinSqliteSource } = await import(pathToFileURL(join(sourceDir, "darwin.ts")).href);
    const binary = join(buildDir, "maintenance-darwin-" + process.arch);
    const unavailable = { code: "unsupported_durability" };
    // Synthetic inert regular file only: never executed, no extension or DB.
    assert.throws(assertDarwinMaintenanceAvailable, unavailable);
    writeFileSync(binary, "synthetic observer identity only", { mode: 0o700 });
    if (process.platform !== "darwin") {
      assert.throws(assertDarwinMaintenanceAvailable, unavailable);
      return;
    }
    assert.doesNotThrow(assertDarwinMaintenanceAvailable);
    let loadAttempt = false;
    assert.throws(() => bindDarwinSqliteSource({ loadExtension() { loadAttempt = true; } }), unavailable);
    assert.equal(loadAttempt, false);
    chmodSync(binary, 0o755);
    assert.throws(assertDarwinMaintenanceAvailable, unavailable);
    chmodSync(binary, 0o700);
    const alias = join(buildDir, "alias");
    linkSync(binary, alias);
    assert.throws(assertDarwinMaintenanceAvailable, unavailable);
    rmSync(alias);
    assert.doesNotThrow(assertDarwinMaintenanceAvailable);
    rmSync(binary);
    writeFileSync(alias, "synthetic observer identity only", { mode: 0o700 });
    symlinkSync(alias, binary);
    assert.throws(assertDarwinMaintenanceAvailable, unavailable);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
