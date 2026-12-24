/** No-database process contract. Run: node --test scripts/ci/migration-entry-retirement.test.mjs */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const scripts = new URL("../", import.meta.url);
const cases = [
  ["migrate-data.ts", []],
  ["migrate-data.ts", ["--command", "migrate", "--src-driver", "sqlite", "--dst-driver", "postgres"]],
  ["migrate-data.ts", ["--command", "validate", "--src-driver", "postgres", "--dst-driver", "postgres"]],
  ["migrate-data.ts", ["--command", "rollback", "--dst-driver", "postgres", "--drop-schema"]],
  ["migrate-data.ts", ["--command", "migrate", "--src-driver", "postgres", "--dst-driver", "postgres"]],
  ["migrate-data.ts", ["--src-driver", "unknown", "--dst-driver", "postgres"]],
  ["migrate-data.ts", ["--dst-driver", "unknown"]],
  ["migrate-data.ts", ["--command", "unknown"]],
  ["migrate-data.ts", ["--src-driver"]],
  ["migrate-data.ts", ["--command", "rollback", "--dst-driver", "postgres", "--dst-pg-url", "postgres://PRIVATE_SENTINEL@invalid.invalid/unused"]],
  ["migrate-data.ts", ["--help"]],
  ["migrate-other-to-dsh.ts", []],
  ["migrate-other-to-dsh.ts", ["--dry-run"]],
  ["migrate-other-to-dsh.ts", ["--data-dir", "unopened", "--dry-run"]],
  ["migrate-other-to-dsh.ts", ["--unknown"]],
  ["migrate-other-to-dsh.ts", ["--data-dir", "PRIVATE_SENTINEL"]],
];

for (const [name, args] of cases) {
  test(name + " " + args.join(" "), () => {
    const dir = mkdtempSync(path.join(tmpdir(), "boardroom-retired-migration-"));
    try {
      const entry = path.join(dir, name);
      copyFileSync(new URL(name, scripts), entry);
      // Only the actual copied entrypoint can resolve. No server, package,
      // builtin or database import is allowed, including dynamic ESM imports.
      const real = realpathSync(entry);
      const allowed = [entry, real, pathToFileURL(entry).href, pathToFileURL(real).href];
      const hook = "import { registerHooks } from 'node:module';\n" +
        "registerHooks({resolve(specifier, context, nextResolve) {" +
        "if (" + JSON.stringify(allowed) + ".includes(specifier)) return nextResolve(specifier, context);" +
        "throw new Error('DENIED_IMPORT'); }});";
      const preload = "data:text/javascript," + encodeURIComponent(hook);
      const env = { PATH: process.env.PATH ?? "", HOME: dir,
        AGENT_STUDIO_DATA_DIR: path.join(dir, "unopened"),
        AGENT_STUDIO_PG_CONNECTION_STRING: "postgres://invalid.invalid/unused" };
      assert.equal(existsSync(path.join(dir, "node_modules")), false);
      const probe = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "--eval", "await import('node:fs')"], { cwd: dir, env, encoding: "utf8", timeout: 5000 });
      assert.equal(probe.status, 1);
      assert.match(probe.stderr, /DENIED_IMPORT/);
      const result = spawnSync(process.execPath, ["--import", preload, entry, ...args], { cwd: dir, env, encoding: "utf8", timeout: 5000 });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^\[MIGRATION_RETIRED\] /);
      assert.doesNotMatch(result.stderr, /DENIED_IMPORT|ERR_MODULE_NOT_FOUND|PRIVATE_SENTINEL|invalid\.invalid/);
      assert.deepEqual(readdirSync(dir), [name]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
