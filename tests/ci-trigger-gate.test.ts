import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/database-ci.yml", import.meta.url), "utf8"));
const gate = workflow.jobs["dispatch-scope"];
const retired = ["smoke", "database-partitions", "database-integration", "database-tests", "docker-native", "macos-native"];
const candidateScopeIf = "${{ needs.dispatch-scope.result == 'success' && github.event_name == 'workflow_dispatch' && inputs.candidate_mode == true && inputs.postgres_web_only != true && inputs.postgres_regressions != true && inputs.mb1_isolation != true }}";
const candidatePgIf = "${{ github.event_name == 'workflow_dispatch' && inputs.candidate_mode == true && inputs.postgres_web_only != true && inputs.postgres_regressions != true && inputs.mb1_isolation != true && needs.candidate-scope.result == 'success' }}";

test("historical jobs remain defined but unconditionally retired; #390 cannot allocate test jobs", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["issues", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.issues.types, ["closed"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.on.workflow_dispatch.inputs.full_matrix.default, false);
  assert.equal(workflow.on.workflow_dispatch.inputs.macos_native.default, false);
  for (const id of retired) assert.equal(workflow.jobs[id].if, "${{ false }}", id);
  for (const marker of ["github.repository_id == '1428690613'", "github.event.issue.number == 390",
    "format('{0}', github.event.issue.id) == '7078908726'", "github.event.issue.state_reason == 'completed'",
    "github.event.sender.id == 137158171", "github.event.sender.login == 'gbcdby'", "github.triggering_actor == 'gbcdby'"])
    assert.ok(gate.if.includes(marker), marker);
  const expectedAdmission = "${{ (github.event_name == 'workflow_dispatch' && inputs.mb1_isolation != true) || " +
    "(github.repository_id == '1428690613' && github.event_name == 'issues' && github.ref == 'refs/heads/main' && " +
    "github.event.action == 'closed' && github.event.issue.state == 'closed' && github.event.issue.state_reason == 'completed' && " +
    "github.event.sender.id == 137158171 && github.event.sender.login == 'gbcdby' && " +
    "github.actor_id == '137158171' && github.actor == 'gbcdby' && github.triggering_actor == 'gbcdby' && " +
    "((github.event.issue.number == 390 && format('{0}', github.event.issue.id) == '7078908726') || " +
    "(github.run_attempt == '1' && ((github.event.issue.number == 519 && format('{0}', github.event.issue.id) == '7248061001') || " +
    "(github.event.issue.number == 520 && format('{0}', github.event.issue.id) == '7248061300') || " +
    "(github.event.issue.number == 521 && format('{0}', github.event.issue.id) == '7248062404') || " +
    "(github.event.issue.number == 529 && format('{0}', github.event.issue.id) == '7250578916') || " +
    "(github.event.issue.number == 532 && format('{0}', github.event.issue.id) == '7251325114') || " +
    "(github.event.issue.number == 538 && format('{0}', github.event.issue.id) == '7255678466'))))) }}";
  assert.equal(gate.if.replace(/\s+/g, " ").trim(), expectedAdmission, "unrelated Issue closures must pre-skip");
  assert.doesNotMatch(workflow.concurrency.group, /boardroom-manual-ci-main|github.event_name == 'issues'/);
  assert.match(workflow.concurrency.group, /format\('boardroom-ignored-\{0\}', github\.run_id\)/);
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

test("every non-MB1 executable job is behind the explicit dispatch gate, with exact candidate and preview guards", () => {
  const ancestry = (id: string, seen = new Set<string>()): Set<string> => {
    for (const dep of [workflow.jobs[id].needs ?? []].flat()) {
      assert.ok(workflow.jobs[dep], dep);
      assert.notEqual(dep, id, "no self dependency");
      if (!seen.has(dep)) { seen.add(dep); ancestry(dep, seen); }
    }
    return seen;
  };
  assert.deepEqual(Object.keys(workflow.jobs).sort(), [...retired, "mb1-isolation", "dispatch-scope",
    "candidate-scope", "candidate-pg", "browser-preview-scope", "browser-preview-producer",
    "browser-preview-consumer", "browser-preview-aggregate", "browser-dependencies",
    "managed-web-browser", "postgres-regressions", "postgres-memory-data", "postgres-memory-reader-data", "postgres-transaction-data", "postgres-decision-data"].sort());
  for (const id of Object.keys(workflow.jobs)) {
    if ([...retired, "dispatch-scope", "mb1-isolation"].includes(id)) continue;
    assert.ok(ancestry(id).has("dispatch-scope"), id);
    assert.doesNotMatch(workflow.jobs[id].if, /github.event_name == 'issues'|inputs.full_matrix(?:\s*\|\||\s*\))/);
  }
  assert.equal(workflow.jobs["mb1-isolation"].needs, undefined);
  assert.equal(workflow.jobs["mb1-isolation"].if, "${{ github.event_name == 'workflow_dispatch' && inputs.mb1_isolation == true }}");
  assert.equal(workflow.jobs["candidate-scope"].needs, "dispatch-scope");
  assert.equal(workflow.jobs["candidate-scope"].if, candidateScopeIf);
  assert.equal(workflow.jobs["candidate-pg"].needs, "candidate-scope");
  assert.equal(workflow.jobs["candidate-pg"].if, candidatePgIf);
  assert.equal(workflow.jobs["browser-preview-scope"].needs, "dispatch-scope");
  assert.match(workflow.jobs["browser-preview-scope"].if, /needs.dispatch-scope.result == 'success'/);
  assert.equal(workflow.jobs["browser-preview-producer"].needs, "browser-preview-scope");
  assert.deepEqual(workflow.jobs["browser-preview-consumer"].needs, ["browser-preview-scope", "browser-preview-producer"]);
  assert.deepEqual(workflow.jobs["browser-preview-aggregate"].needs, ["dispatch-scope", "browser-preview-scope", "browser-preview-producer", "browser-preview-consumer"]);
  assert.match(workflow.jobs["browser-preview-aggregate"].if, /!cancelled\(\) && needs.dispatch-scope.result == 'success'/);
  for (const id of ["browser-preview-scope", "browser-preview-producer", "browser-preview-consumer", "browser-preview-aggregate"])
    assert.match(workflow.jobs[id].if, /github.event_name == 'workflow_dispatch' && inputs.browser_preview == true && inputs.candidate_mode != true/, id);
  for (const id of ["browser-dependencies", "managed-web-browser"])
    assert.match(workflow.jobs[id].if, /needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'postgres-web-only'/, id);
});

test("C1 private regression retains exact three groups and owned PostgreSQL service", () => {
  const c1 = workflow.jobs["postgres-regressions"];
  assert.equal(c1.needs, "dispatch-scope");
  assert.match(c1.if, /needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'c1-private'/);
  assert.deepEqual(c1.strategy.matrix.entry, ["c1-private-commit", "c1-private-cleanup", "c1-private-prefix"]);
  assert.equal(c1.strategy["fail-fast"], false);
  assert.deepEqual(c1.services.postgres.ports, ["127.0.0.1:55432:5432"]);
  assert.equal(c1.services.postgres.env.POSTGRES_DB, "boardroom_c1");
});

test("fixed memory data mode is disjoint from default C1 and runs only trusted exact owner main", () => {
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(inputs.postgres_regression_preset.options, ["c1-private","memory-data","memory-reader-data","transaction-data","decision-data"]);
  assert.equal(inputs.postgres_regression_preset.default, "c1-private");
  const c1 = workflow.jobs["postgres-regressions"];
  assert.match(c1.if, /needs.dispatch-scope.outputs.mode == 'c1-private'/);
  const job = workflow.jobs["postgres-memory-data"];
  assert.equal(job.needs, "dispatch-scope");
  assert.match(job.if, /needs.dispatch-scope.outputs.mode == 'memory-data' && github.run_attempt == '1'/);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job["cache-mode"], "none");
  assert.equal(job.strategy, undefined);
  assert.deepEqual(job.services.postgres.ports, ["127.0.0.1:55432:5432"]);
  assert.equal(job.services.postgres.env.POSTGRES_DB, "boardroom_memory_pg");
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.equal(job.steps[1].uses, "./.github/actions/assert-cache-mode");
  assert.equal(job.steps[2].with["package-manager-cache"], false);
  assert.equal(job.steps.find((s: any) => s.id === "memory_run").run,
    "python3 -I -B scripts/ci/linux_isolation.py memory-data");
  assert.doesNotMatch(JSON.stringify(job), /npm run build|prepare-ci-pg16-tools|candidate_head|AGENT_STUDIO_PG_CONNECTION_STRING/);
});

test("fixed Memory reader mode has separate immutable service and owner Issue-only dispatch", () => {
  const job = workflow.jobs["postgres-memory-reader-data"];
  assert.equal(job.needs,"dispatch-scope");
  assert.equal(job.if, "${{ needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'memory-reader-data' && github.run_attempt == '1' }}");
  assert.deepEqual(job.services.postgres.ports, ["127.0.0.1:55432:5432"]);
  assert.equal(job.services.postgres.env.POSTGRES_DB,"boardroom_memory_reader_pg");
  assert.equal(job.steps.find((s:any)=>s.id==="memory_run").run,"python3 -I -B scripts/ci/linux_isolation.py memory-reader-data");
  assert.match(job.steps.find((s:any)=>s.id==="memory_cleanup").if,/always\(\)/);
  assert.ok(gate.steps[0].run.includes('if preset == "memory-reader-data":'));
  assert.ok(gate.steps[0].run.includes('(538, 7255678466): ("memory-reader-data", "memory-reader-data")'));
});

test("fixed transaction data mode is independent, strict, and uses no native or historical lane", () => {
  const job = workflow.jobs["postgres-transaction-data"];
  assert.equal(job.needs, "dispatch-scope");
  assert.equal(job.if, "${{ needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'transaction-data' && github.run_attempt == '1' }}");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job["cache-mode"], "none");
  assert.equal(job.strategy, undefined);
  assert.deepEqual(job.services.postgres.ports, ["127.0.0.1:55432:5432"]);
  assert.equal(job.services.postgres.env.POSTGRES_DB, "boardroom_transaction_pg");
  assert.equal(job.services.postgres.image, workflow.jobs["postgres-memory-data"].services.postgres.image);
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.equal(job.steps[1].uses, "./.github/actions/assert-cache-mode");
  assert.equal(job.steps[2].with["package-manager-cache"], false);
  assert.equal(job.steps.find((s: any) => s.id === "transaction_run").run,
    "python3 -I -B scripts/ci/linux_isolation.py transaction-data");
  assert.match(job.steps.find((s: any) => s.id === "transaction_cleanup").if, /always\(\)/);
  assert.match(job.steps.find((s: any) => s.run?.includes("--verify-transaction-result")).run, /test "\$TRANSACTION_RUN" = success[\s\S]*test "\$TRANSACTION_CLEANUP" = success/);
  assert.doesNotMatch(JSON.stringify(job), /npm run build|prepare-ci-pg16-tools|candidate_head|AGENT_STUDIO_PG_CONNECTION_STRING|boardroom_memory_pg/);
});

test("fixed Decision data mode is independent, strict, and uses no historical or arbitrary lane", () => {
  const job = workflow.jobs["postgres-decision-data"];
  assert.equal(job.needs, "dispatch-scope");
  assert.equal(job.if, "${{ needs.dispatch-scope.result == 'success' && needs.dispatch-scope.outputs.mode == 'decision-data' && github.run_attempt == '1' }}");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job["cache-mode"], "none");
  assert.equal(job.strategy, undefined);
  assert.deepEqual(job.services.postgres.ports, ["127.0.0.1:55432:5432"]);
  assert.equal(job.services.postgres.env.POSTGRES_DB, "boardroom_decision_pg");
  assert.equal(job.services.postgres.env.POSTGRES_INITDB_ARGS, "--set=autovacuum=off --set=max_prepared_transactions=8");
  assert.equal(job.services.postgres.image, workflow.jobs["postgres-transaction-data"].services.postgres.image);
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.equal(job.steps[1].uses, "./.github/actions/assert-cache-mode");
  assert.equal(job.steps[2].with["package-manager-cache"], false);
  assert.equal(job.steps.find((s: any) => s.id === "decision_run").run,
    "python3 -I -B scripts/ci/linux_isolation.py decision-data");
  assert.equal(job.steps.find((s: any) => s.id === "decision_run").env.AGENT_STUDIO_PG_TEST_URL,
    "postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_decision_pg");
  assert.match(job.steps.find((s: any) => s.id === "decision_cleanup").if, /always\(\)/);
  assert.match(job.steps.find((s: any) => s.run?.includes("--verify-decision-result")).run, /test "\$DECISION_RUN" = success[\s\S]*test "\$DECISION_CLEANUP" = success/);
  assert.doesNotMatch(JSON.stringify(job), /npm run build|prepare-ci-pg16-tools|candidate_head|AGENT_STUDIO_PG_CONNECTION_STRING|boardroom_memory_pg|boardroom_transaction_pg/);
});

const owner = {
  GITHUB_REPOSITORY: "gbcdby/boardroom", GITHUB_REPOSITORY_ID: "1428690613", GITHUB_REF: "refs/heads/main",
  GITHUB_ACTOR_ID: "137158171", GITHUB_ACTOR: "gbcdby", GITHUB_TRIGGERING_ACTOR: "gbcdby",
  GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "100", GITHUB_RUN_ATTEMPT: "1", GITHUB_EVENT_NAME: "workflow_dispatch",
};
const payloadBase = { repository: { id: 1428690613 }, sender: { id: 137158171, login: "gbcdby" } };

test("actual MB1 raw gate accepts omitted/default regression preset only, rejects fixed data preset conflicts", () => {
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-mb1-default-"));
  const file = join(root, "event.json");
  try {
    for (const [extra, expected] of [[{}, true], [{postgres_regression_preset: "c1-private"}, true],
      [{postgres_regression_preset: "memory-data"}, false], [{postgres_regression_preset: "memory-reader-data"}, false], [{postgres_regression_preset: "transaction-data"}, false], [{postgres_regression_preset: "decision-data"}, false], [{postgres_regression_preset: ""}, false],
      [{postgres_regression_preset: null}, false]] as const) {
      writeFileSync(file, JSON.stringify({...payloadBase, inputs: {mb1_isolation: "true", full_matrix: "false", ...extra}}));
      const result = spawnSync("bash", ["-c", workflow.jobs["mb1-isolation"].steps[0].run],
        { env: {...process.env, ...owner, GITHUB_EVENT_PATH: file}, encoding: "utf8", timeout: 5000 });
      assert.ifError(result.error);
      assert.equal(result.status === 0, expected, result.stderr);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actual #390 gate fails RETIRED/NOT_RUN only for the exact authorized historical closure", () => {
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-retired-"));
  const path = join(root, "event.json");
  const valid = { ...payloadBase, action: "closed", issue: { number: 390, id: 7078908726,
    state: "closed", state_reason: "completed", body: "$(exit 1)" } };
  try {
    for (const [changes, payload, retired] of [
      [{}, valid, true],
      [{}, { ...valid, issue: { ...valid.issue, id: 1 } }, false],
      [{}, { ...valid, issue: { ...valid.issue, state_reason: "not_planned" } }, false],
      [{}, { ...valid, sender: { ...valid.sender, id: 1 } }, false],
      [{}, { ...valid, action: "reopened" }, false],
      [{ GITHUB_REF: "refs/heads/other" }, valid, false],
      [{ GITHUB_TRIGGERING_ACTOR: "other" }, valid, false],
      [{ GITHUB_EVENT_NAME: "issue_comment" }, valid, false],
    ] as const) {
      writeFileSync(path, JSON.stringify(payload));
      const result = spawnSync("bash", ["-c", gate.steps[0].run], { env: { ...process.env, ...owner,
        GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: path, ...changes }, encoding: "utf8", timeout: 5000 });
      assert.ifError(result.error);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout.includes("RETIRED/NOT_RUN: #390"), retired, JSON.stringify({ changes, payload, stderr: result.stderr }));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actual #532 closure admits only the exact owner-bound Decision data mode", () => {
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-decision-control-"));
  const path = join(root, "event.json"), output = join(root, "output");
  const valid = { ...payloadBase, action: "closed", issue: { number: 532, id: 7251325114,
    state: "closed", state_reason: "completed", body: "$(exit 1)" } };
  const run = (payload: unknown, changes: NodeJS.ProcessEnv = {}, raw?: string) => {
    writeFileSync(path, raw ?? JSON.stringify(payload));
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", gate.steps[0].run], { env: { ...process.env, ...owner,
      GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: path, GITHUB_OUTPUT: output, ...changes },
      encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    return { ...result, modeOutput: readFileSync(output, "utf8") };
  };
  try {
    const positive = run(valid);
    assert.equal(positive.status, 0, positive.stderr);
    assert.equal(positive.modeOutput, "mode=decision-data\n");
    assert.match(positive.stdout, /control_issue=532\/7251325114/);
    for (const invalid of [
      { ...valid, issue: { ...valid.issue, number: 533 } },
      { ...valid, issue: { ...valid.issue, number: 536 } },
      { ...valid, issue: { ...valid.issue, id: 7251325115 } },
      { ...valid, issue: { ...valid.issue, id: "7251325114" } },
      { ...valid, issue: { ...valid.issue, state: "open" } },
      { ...valid, issue: { ...valid.issue, state_reason: "not_planned" } },
      { ...valid, sender: { ...valid.sender, id: 1 } },
      { ...valid, sender: { ...valid.sender, login: "other" } },
      { ...valid, repository: { id: 1 } }, { ...valid, action: "reopened" },
      { ...valid, inputs: { postgres_regressions: "true", postgres_regression_preset: "decision-data" } },
    ]) {
      const result = run(invalid);
      assert.notEqual(result.status, 0);
      assert.equal(result.modeOutput, "");
    }
    for (const changes of [{ GITHUB_REF: "refs/heads/other" }, { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_TRIGGERING_ACTOR: "other" }, { GITHUB_ACTOR_ID: "1" }, { GITHUB_ACTOR: "other" },
      { GITHUB_REPOSITORY_ID: "1" }, { GITHUB_EVENT_NAME: "issue_comment" }]) {
      const result = run(valid, changes);
      assert.notEqual(result.status, 0);
      assert.equal(result.modeOutput, "");
    }
    const raw = JSON.stringify(valid).replace('"id":7251325114', '"id":1,"id":7251325114');
    const malformed = run(valid, {}, raw);
    assert.notEqual(malformed.status, 0);
    assert.equal(malformed.modeOutput, "");
    // Other authorized controls remain distinct, and cannot select Decision.
    for (const [number, id, mode] of [[519, 7248061001, "c1-private"], [520, 7248061300, "memory-data"],
      [521, 7248062404, "postgres-web-only"], [529, 7250578916, "transaction-data"], [538, 7255678466, "memory-reader-data"]] as const) {
      const other = run({ ...valid, issue: { ...valid.issue, number, id } });
      assert.equal(other.status, 0, other.stderr);
      assert.equal(other.modeOutput, "mode=" + mode + "\n");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actual #538 owner closure only maps to fixed Memory reader lane", () => {
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-memory-reader-control-"));
  const path = join(root,"event.json"), output = join(root,"output");
  const valid = {...payloadBase,action:"closed",issue:{number:538,id:7255678466,state:"closed",state_reason:"completed",body:"untrusted"}};
  function run(payload:unknown,changes:NodeJS.ProcessEnv={}) {
    writeFileSync(path,JSON.stringify(payload)); writeFileSync(output,"");
    const result=spawnSync("bash",["-c",gate.steps[0].run],{env:{...process.env,...owner,GITHUB_EVENT_NAME:"issues",GITHUB_EVENT_PATH:path,GITHUB_OUTPUT:output,...changes},encoding:"utf8",timeout:5000});
    assert.ifError(result.error);
    return {status:result.status,mode:readFileSync(output,"utf8")};
  }
  try {
    assert.deepEqual(run(valid),{status:0,mode:"mode=memory-reader-data\n"});
    for(const invalid of [{...valid,issue:{...valid.issue,number:537}},{...valid,issue:{...valid.issue,id:7255678467}},
      {...valid,issue:{...valid.issue,state:"open"}},{...valid,sender:{id:1,login:"gbcdby"}},{...valid,inputs:{postgres_regressions:"true"}}]) {
      const result=run(invalid); assert.notEqual(result.status,0);assert.equal(result.mode,"");
    }
    for(const changes of [{GITHUB_RUN_ATTEMPT:"2"},{GITHUB_TRIGGERING_ACTOR:"other"},{GITHUB_EVENT_NAME:"workflow_dispatch"},{GITHUB_REF:"refs/heads/other"}]) {
      const result=run(valid,changes);assert.notEqual(result.status,0);assert.equal(result.mode,"");
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("actual dispatch gate truth table rejects no mode, conflicting modes and every retired flag, accepts only fixed engine-free preparation modes", () => {
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-mode-"));
  const path = join(root, "event.json");
  const output = join(root, "output");
  const base = { full_matrix: "false", macos_native: "false", mb1_isolation: "false", postgres_web_only: "false",
    postgres_regressions: "false", browser_preview: "false", candidate_mode: "false",
    browser_preview_candidate: "", candidate_preset: "maintenance-pg-regressions", candidate_pr: "", candidate_head: "", candidate_base: "", candidate_tree: "" };
  const modes = ["postgres_web_only", "postgres_regressions", "browser_preview", "candidate_mode"];
  const run = (fields: Record<string, unknown>, overrides: NodeJS.ProcessEnv = {}, raw?: string) => {
    const inputs = { ...base, ...fields };
    writeFileSync(path, raw ?? JSON.stringify({ ...payloadBase, inputs }));
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", gate.steps[0].run], { env: { ...process.env, ...owner,
      GITHUB_EVENT_PATH: path, GITHUB_OUTPUT: output, PG_WEB_ONLY: String(inputs.postgres_web_only ?? "false"),
      PG_REGRESSIONS: String(inputs.postgres_regressions ?? "false"),
      PG_REGRESSION_PRESET: String((inputs as Record<string, unknown>).postgres_regression_preset ?? "c1-private"),
      BROWSER_PREVIEW: String(inputs.browser_preview ?? "false"), CANDIDATE_MODE: String(inputs.candidate_mode ?? "false"), ...overrides },
      encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    return { ...result, modeOutput: readFileSync(output, "utf8") };
  };
  try {
    for (let bits = 0; bits < 16; bits++) {
      const fields: Record<string, unknown> = Object.fromEntries(modes.map((mode, i) => [mode, bits & (1 << i) ? "true" : "false"]));
      if (fields.browser_preview === "true") fields.browser_preview_candidate = "approved-candidate";
      if (fields.candidate_mode === "true") Object.assign(fields, { candidate_pr: "42", candidate_head: "b".repeat(40), candidate_base: "a".repeat(40), candidate_tree: "c".repeat(40) });
      const result = run(fields);
      const pass = [1, 2, 4, 8].includes(bits);
      if (bits === 8) assert.match(result.stdout, /scope=candidate-pg/);
      assert.equal(result.status === 0, pass, JSON.stringify({ fields, stderr: result.stderr }));
      assert.equal(result.modeOutput, pass ? `mode=${({1:"postgres-web-only",2:"c1-private",4:"browser-preview",8:"candidate-pg"} as Record<number,string>)[bits]}\n` : "");
      if (!pass) assert.match(result.stdout, /NOT_RUN/);
      for (const flag of ["full_matrix", "macos_native"]) {
        const retired = run({ ...fields, [flag]: "true" });
        assert.notEqual(retired.status, 0);
        assert.match(retired.stdout, /RETIRED\/NOT_RUN/);
      }
    }
    const candidate = { candidate_mode: "true", candidate_pr: "42", candidate_head: "b".repeat(40),
      candidate_base: "a".repeat(40), candidate_tree: "c".repeat(40) };
    const reader = { postgres_regressions: "true", postgres_regression_preset: "memory-reader-data" };
    for (const fields of [reader, {...reader, mb1_isolation:"true"}, {...reader, postgres_web_only:"true"}, {...candidate,postgres_regressions:"false",postgres_regression_preset:"memory-reader-data"}]) {
      const dormant = run(fields);
      assert.notEqual(dormant.status,0);
      assert.equal(dormant.modeOutput,"");
    }
    const memory = { postgres_regressions: "true", postgres_regression_preset: "memory-data" };
    const memoryResult = run(memory);
    assert.equal(memoryResult.status, 0, memoryResult.stderr);
    assert.match(memoryResult.stdout, /scope=memory-data/);
    assert.equal(memoryResult.modeOutput, "mode=memory-data\n");
    assert.match(run({ postgres_regressions: "true" }).stdout, /scope=PARTIAL_PG/);
    assert.match(run({ postgres_regressions: "true", postgres_regression_preset: "c1-private" }).stdout, /scope=PARTIAL_PG/);
    for (const bad of [
      { postgres_regression_preset: "other" }, { postgres_regression_preset: "" },
      { postgres_regression_preset: null }, { postgres_regression_preset: false },
      { postgres_regressions: "false" }, { postgres_web_only: "true" },
      { mb1_isolation: "true" }, { browser_preview: "true", browser_preview_candidate: "approved-candidate" },
      candidate,
    ]) assert.notEqual(run({ ...memory, ...bad }).status, 0);
    for (const bad of [{ GITHUB_RUN_ATTEMPT: "2" }, { PG_REGRESSION_PRESET: "c1-private" },
      { GITHUB_TRIGGERING_ACTOR: "other" }, { GITHUB_ACTOR_ID: "1" }, { GITHUB_REF: "refs/heads/dev" }])
      assert.notEqual(run(memory, bad).status, 0);
    assert.notEqual(run({ ...candidate, postgres_regression_preset: "memory-data" }).status, 0);
    assert.notEqual(run({ postgres_web_only: "true", postgres_regression_preset: "memory-data" }).status, 0);
    assert.notEqual(run({ browser_preview: "true", browser_preview_candidate: "approved-candidate", postgres_regression_preset: "memory-data" }).status, 0);
    const decision = { postgres_regressions: "true", postgres_regression_preset: "decision-data" };
    const decisionResult = run(decision);
    assert.equal(decisionResult.status, 0, decisionResult.stderr);
    assert.equal(decisionResult.modeOutput, "mode=decision-data\n");
    assert.match(decisionResult.stdout, /scope=decision-data/);
    for (const conflict of [{ postgres_regressions: "false" }, { postgres_web_only: "true" },
      { mb1_isolation: "true" }, { browser_preview: "true", browser_preview_candidate: "approved-candidate" }, candidate])
      assert.notEqual(run({ ...decision, ...conflict }).status, 0);
    for (const denied of [{ GITHUB_RUN_ATTEMPT: "2" }, { PG_REGRESSION_PRESET: "transaction-data" },
      { GITHUB_TRIGGERING_ACTOR: "other" }, { GITHUB_ACTOR_ID: "1" }, { GITHUB_REF: "refs/heads/dev" }])
      assert.notEqual(run(decision, denied).status, 0);
    const c3 = run({ ...candidate, candidate_preset: "maintenance-ready-readonly" });
    assert.equal(c3.status, 0, c3.stderr);
    assert.match(c3.stdout, /scope=candidate-pg/);
    for (const invalid of [{candidate_preset: "unknown"}, {candidate_mode: false}, {candidate_base: ""}, {candidate_tree: "main"}])
      assert.notEqual(run({ ...candidate, ...invalid }).status, 0);
    const web = { postgres_web_only: "true" };
    for (const fields of [{ mb1_isolation: "true" }, { candidate_pr: "1" }, { candidate_head: "a".repeat(40) },
      { browser_preview_candidate: "foo" }, { candidate_preset: "maintenance-ready-readonly" }, { arbitrary_command: "echo hi" },
      { full_matrix: true }, { full_matrix: undefined }, { macos_native: false }, { postgres_regressions: false }])
      assert.notEqual(run({ ...web, ...fields }).status, 0, JSON.stringify(fields));
    for (const overrides of [{ GITHUB_REPOSITORY: "other/boardroom" }, { GITHUB_REPOSITORY_ID: "1" },
      { GITHUB_REF: "refs/heads/other" }, { GITHUB_ACTOR_ID: "1" }, { GITHUB_ACTOR: "other" },
      { GITHUB_TRIGGERING_ACTOR: "other" }, { GITHUB_SHA: "main" }, { GITHUB_SHA: "a".repeat(39) + "\n" },
      { PG_WEB_ONLY: "false" }, { PG_REGRESSIONS: "true" }])
      assert.notEqual(run(web, overrides).status, 0, JSON.stringify(overrides));
    const validRaw = JSON.stringify({ ...payloadBase, inputs: { ...base, ...web } });
    for (const raw of [
      validRaw.replace('"full_matrix":"false"', '"full_matrix":"true","full_matrix":"false"'),
      validRaw.replace('"postgres_web_only":"true"', '"postgres_web_only":"false","postgres_web_only":"true"'),
      validRaw.replace('"macos_native":"false"', '"macos_native":NaN'),
      "not-json", " ".repeat(1048577),
    ]) assert.notEqual(run(web, {}, raw).status, 0, "malformed event must fail closed");
    assert.notEqual(run({ browser_preview: "true" }).status, 0);
    assert.notEqual(run({ candidate_mode: "true" }).status, 0);
    assert.notEqual(run({ candidate_mode: "true", candidate_pr: "1", candidate_head: "main" }).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actual candidate scope identity shell rejects wrong owner, repository, ref or event before cache observation", () => {
  const valid = {
    GITHUB_REPOSITORY: "gbcdby/boardroom",
    GITHUB_REPOSITORY_ID: "1428690613", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_ACTOR_ID: "137158171",
    GITHUB_ACTOR: "gbcdby", GITHUB_TRIGGERING_ACTOR: "gbcdby",
  };
  const steps = workflow.jobs["candidate-scope"].steps;
  const scopeStep = steps[0].run;
  assert.doesNotMatch(scopeStep, /ACTIONS_CACHE_MODE/);
  assert.equal(steps[1].with.path, "ci-controller");
  assert.equal(steps[2].uses, "./ci-controller/.github/actions/assert-cache-mode");
  assert.equal(steps[3].id, "admission");
  for (const [changes, accepted] of [
    [{}, true],
    [{ GITHUB_REPOSITORY: "elsewhere/boardroom" }, false],
    [{ GITHUB_REPOSITORY_ID: "1" }, false],
    [{ GITHUB_EVENT_NAME: "issues" }, false],
    [{ GITHUB_REF: "refs/heads/candidate" }, false],
    [{ GITHUB_ACTOR_ID: "1" }, false],
    [{ GITHUB_ACTOR: "other-owner" }, false],
    [{ GITHUB_TRIGGERING_ACTOR: "other-owner" }, false],
  ] as const) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...valid, ...changes };
    delete env.ACTIONS_CACHE_MODE;
    const result = spawnSync("bash", ["-c", scopeStep], {
      env,
      encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, accepted, JSON.stringify({ changes, stderr: result.stderr }));
  }
});
