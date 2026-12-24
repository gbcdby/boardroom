import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const source = fileURLToPath(new URL("../..", import.meta.url));
const scripts = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).scripts;
const retired = ["test", "test:ci:linux", ...Array.from({ length: 8 }, (_, i) => `test:ci:macos:${i + 1}of8`),
  ...Array.from({ length: 16 }, (_, i) => `test:ci:linux:${i + 1}of16`), "ci:local:full", "ci:local:shard", "ci:local:linux"];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "boardroom-local-retire-"));
  mkdirSync(join(root, "scripts/ci"), { recursive: true });
  for (const name of ["local-ci.mjs", "local-linux.mjs", "run-linux-partition.mjs", "retired-local-ci.mjs"])
    copyFileSync(join(source, "scripts/ci", name), join(root, "scripts/ci", name));
  const marker = join(root, "ran"), summary = join(root, ".agent-output/local-ci/summary.json");
  // A copied synthetic fixture only, never a real product/test/build runner.
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: "C.UTF-8" };
  const run = (args, changes = {}) => spawnSync(process.execPath, args, {
    cwd: root, env: { ...env, ...changes }, encoding: "utf8", timeout: 5000,
  });
  return { root, marker, summary, run, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("all 29 retired package aliases and direct arbitrary launchers fail closed without side effects", () => {
  const f = fixture();
  try {
    const fake = join(f.root, "tests", "fixture.test.ts");
    mkdirSync(dirname(fake), { recursive: true });
    writeFileSync(fake, 'import {writeFileSync} from "node:fs";writeFileSync("ran","test executed");');
    assert.equal(retired.length, 29);
    for (const name of retired) {
      const [node, ...argv] = scripts[name].split(" ");
      assert.equal(node, "node", name);
      const result = f.run([...argv, "tests/fixture.test.ts"]);
      assert.equal(result.status, 2, name + ": " + result.stderr);
      assert.match(result.stderr, /RETIRED\/NOT_RUN/);
    }
    for (const argv of [[], ["--focus=tests/fixture.test.ts"], ["--shard=1/8"], ["--full"], ["--darwin-host-preflight"],
      ["--no-web", "--no-native"], ["--type-build", "--focus=tests/fixture.test.ts"]]) {
      const result = f.run(["scripts/ci/local-ci.mjs", ...argv]);
      assert.equal(result.status, 2, JSON.stringify(argv));
      assert.match(result.stderr, /RETIRED\/NOT_RUN/);
    }
    assert.equal(f.run(["scripts/ci/local-ci.mjs", "--type-build"], { NODE_OPTIONS: "--no-warnings" }).status, 2);
    assert.equal(existsSync(f.marker), false);
    assert.equal(existsSync(f.summary), false);
  } finally { f.close(); }
});

test("explicit type-build executes only the three fixed neutral CLI paths and reports no database test success", () => {
  const f = fixture();
  try {
    const tools = ["node_modules/typescript/bin/tsc", "node_modules/vue-tsc/bin/vue-tsc.js", "node_modules/vite/bin/vite.js"];
    for (const tool of tools) {
      const file = join(f.root, tool);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'require("node:fs").appendFileSync("ran",JSON.stringify({tool:' + JSON.stringify(tool) +
        ',args:process.argv.slice(2),app:process.env.AGENT_STUDIO_PG_CONNECTION_STRING,pg:process.env.PGHOST})+"\\n");');
    }
    const result = f.run(["scripts/ci/local-ci.mjs", "--type-build"], { AGENT_STUDIO_PG_CONNECTION_STRING: "synthetic", PGHOST: "synthetic" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(f.marker, "utf8").trim().split("\n").map(JSON.parse), [
      { tool: tools[0], args: ["--noEmit", "-p", "tsconfig.json"] },
      { tool: tools[1], args: ["--noEmit", "-p", "src/web/tsconfig.json"] },
      { tool: tools[2], args: ["build", "--config", "src/web/vite.config.ts"] },
    ]);
    let summary = JSON.parse(readFileSync(f.summary, "utf8"));
    assert.equal(summary.scope, "BUILD_ONLY");
    assert.equal(summary.status, "PASS");
    assert.equal(summary.pgAcceptance, "NOT_RUN");
    assert.equal(summary.historical, "NOT_RUN");
    assert.equal(summary.results.length, 3);
    // Failure must stay red, no subsequent synthetic tool execution.
    rmSync(f.marker);
    writeFileSync(join(f.root, tools[1]), "process.exitCode=7;");
    const failed = f.run(["scripts/ci/local-ci.mjs", "--type-build"]);
    assert.equal(failed.status, 1, failed.stderr);
    summary = JSON.parse(readFileSync(f.summary, "utf8"));
    assert.equal(summary.status, "FAIL");
    assert.equal(summary.results.length, 2);
    assert.equal(summary.results[1].exitCode, 7);
    assert.equal(readFileSync(f.marker, "utf8").trim().split("\n").length, 1);
  } finally { f.close(); }
});
