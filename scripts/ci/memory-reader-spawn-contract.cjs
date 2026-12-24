"use strict";
// Fixed test-only instrumentation policy. Never accepts user-entered command text.
const path = require("node:path");
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
function exactKeys(o, keys) {
  return !!o && Object.getPrototypeOf(o) === Object.prototype &&
    same(Object.keys(o).sort(), [...keys].sort());
}
function cleanReader(root, args, env) {
  const [script, argv, opts] = args;
  const expectedEnv = {};
  for (const k of ["PATH", "SystemRoot"]) if (env[k]) expectedEnv[k] = env[k];
  return args.length === 3 && script === path.join(root,"src/server/memory/injection-reader-child.ts") &&
    same(argv,[]) && exactKeys(opts, ["execArgv","stdio","env"]) && same(opts.execArgv,[]) &&
    same(opts.stdio,["ignore","ignore","ignore","ipc"]) && exactKeys(opts.env,Object.keys(expectedEnv)) &&
    Object.keys(expectedEnv).every(k => opts.env[k] === expectedEnv[k]);
}
function stdioLaunch(root, args, env, checkPreload) {
  const [command, argv, opts] = args;
  if (args.length !== 3 || command !== process.execPath || !Array.isArray(argv) ||
      argv.length !== 3 || argv[0] !== "--import" || argv[2] !== path.join(root,"src/server/mcp/stdio.ts") ||
      !exactKeys(opts, ["cwd","env","stdio"]) || !same(opts.stdio,["pipe","pipe","pipe"]) ||
      typeof opts.cwd !== "string" || path.dirname(opts.cwd) !== env.TMPDIR ||
      !/^boardroom-memory-stdio-[A-Za-z0-9]{6}$/.test(path.basename(opts.cwd)) ||
      argv[1] !== path.join(opts.cwd,"owned-stdio-reader.mjs") ||
      !exactKeys(opts.env,["PATH","AGENT_STUDIO_DATA_DIR","AGENT_STUDIO_DB_DRIVER","AGENT_STUDIO_LOG_LEVEL","AGENT_STUDIO_PG_CONNECTION_STRING","BOARDROOM_HOME"])) return false;
  if (opts.env.PATH !== env.PATH || opts.env.AGENT_STUDIO_DATA_DIR !== opts.cwd ||
      opts.env.AGENT_STUDIO_DB_DRIVER !== "postgres" || opts.env.AGENT_STUDIO_LOG_LEVEL !== "warn" ||
      opts.env.BOARDROOM_HOME !== path.join(opts.cwd,"home")) return false;
  const expected = new URL("postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_memory_reader_pg");
  let actual;
  try { actual = new URL(opts.env.AGENT_STUDIO_PG_CONNECTION_STRING); } catch { return false; }
  const search = actual.searchParams.get("options");
  if ([...actual.searchParams].length !== 1 || !/^-c search_path=memory_stdio_[a-f0-9]{32}$/.test(search || "")) return false;
  expected.searchParams.set("options",search);
  return actual.href === expected.href && checkPreload(opts.cwd,argv[1]);
}
const roots = ["memory-reader-postgres.test.ts.log","memory-runtime-postgres.test.ts.log","memory-stdio-postgres.test.ts.log"];
const canaryExpressions = Object.freeze({
  "canary-cjs.log":"require('better-sqlite3')",
  "canary-esm.log":"import('node:sqlite')",
  "canary-native.log":"process.dlopen({},'/nonexistent/fixture.node')",
  "canary-child.log":"require('node:child_process').spawn('/nonexistent/fixture')",
});
function topRole(root, name, argv, execArgv, env) {
  if (env.GITHUB_JOB !== "postgres-memory-reader-data" ||
      env.BOARDROOM_MEMORY_READER_GUARD_ROLE !== undefined ||
      env.NODE_TEST_CONTEXT !== undefined ||
      env.NODE_OPTIONS !== "--no-experimental-sqlite --require=" + path.join(root,"scripts/ci/memory-reader-pg-no-engine.cjs") ||
      argv[0] !== process.execPath) return null;
  if (roots.includes(name)) return same(execArgv,["--test-reporter=tap"]) &&
    same(argv,[process.execPath,path.join(root,"tests",name.slice(0,-4))]) ? "test" : null;
  if (Object.hasOwn(canaryExpressions,name)) return same(argv,[process.execPath]) &&
    same(execArgv,["-e",canaryExpressions[name]]) ? "runner" : null;
  const phase = name.slice(0,-4);
  if (/^(reader|runtime|stdio)-(before|after)\.log$/.test(name)) return same(execArgv,[]) &&
    same(argv,[process.execPath,path.join(root,"scripts/ci/verify-memory-reader-private-service.mjs"),phase,
      ".agent-output/linux-ci-isolation/memory-reader-data/service/"+phase+".json"]) ? "runner" : null;
  return null;
}
module.exports = { cleanReader, stdioLaunch, topRole, roots, canaryExpressions };
