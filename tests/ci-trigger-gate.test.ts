import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/database-ci.yml", import.meta.url), "utf8"));
const gate = workflow.jobs["dispatch-scope"];
const candidateScopeIf = "${{ github.event_name == 'workflow_dispatch' && inputs.candidate_mode == true && inputs.postgres_web_only != true && inputs.postgres_regressions != true && inputs.mb1_isolation != true }}";
const candidatePgIf = "${{ github.event_name == 'workflow_dispatch' && inputs.candidate_mode == true && inputs.postgres_web_only != true && inputs.postgres_regressions != true && inputs.mb1_isolation != true && needs.candidate-scope.result == 'success' }}";

test("only the designated owner close event can allocate a runner through the Issue entry", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["issues", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.issues.types, ["closed"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const issuePredicate = /\(github\.event_name == 'issues' .*?github\.triggering_actor == 'gbcdby'\)/.exec(gate.if.replace(/\s+/g, " "))?.[0];
  assert.ok(issuePredicate, "allowlisted Issue predicate");
  assert.ok(workflow.concurrency.group.replace(/\s+/g, " ").includes(issuePredicate), "only the same authorized Issue request may share the CI queue");
  assert.match(workflow.concurrency.group, /'boardroom-manual-ci-main' \|\| format\('boardroom-ignored-\{0\}', github\.run_id\)/);
  assert.equal(workflow.concurrency["cancel-in-progress"], false);

  for (const requirement of [
    "github.repository_id == '1428690613'",
    "github.event.issue.number == 390",
    "format('{0}', github.event.issue.id) == '7078908726'",
    "github.event.issue.state_reason == 'completed'",
    "github.event.sender.id == 137158171",
    "github.event.sender.login == 'gbcdby'",
    "github.triggering_actor == 'gbcdby'",
  ]) assert.ok(gate.if.includes(requirement), requirement);
  for (const [id, job] of Object.entries(workflow.jobs) as [string, { needs?: string | string[]; if?: string }][]) {
    if (id === "dispatch-scope") continue;
    if (id === "mb1-isolation") {
      assert.equal(job.needs, undefined);
      assert.equal(job.if, "${{ github.event_name == 'workflow_dispatch' && inputs.mb1_isolation == true }}");
      continue;
    }
    if (id === "browser-preview-scope" || id === "browser-preview-producer" || id === "browser-preview-consumer" || id === "browser-preview-aggregate") continue;
    // The independent PG candidate lane is not an Issue path. Allow only these
    // exact two jobs with fixed manual-mode conditions; no generic exception.
    if (id === "candidate-scope") {
      assert.equal(job.needs, undefined, id);
      assert.equal(job.if, candidateScopeIf, id);
      continue;
    }
    if (id === "candidate-pg") {
      assert.equal(job.needs, "candidate-scope", id);
      assert.equal(job.if, candidatePgIf, id);
      continue;
    }
    assert.ok([job.needs].flat().includes("dispatch-scope"), id);
    if (job.if?.includes("always()") || job.if?.includes("!cancelled()")) {
      assert.ok(job.if.includes("needs.dispatch-scope.result == 'success'"), id);
    }
  }
  assert.equal(workflow.jobs["browser-preview-scope"].needs, undefined);
  assert.equal(workflow.jobs["browser-preview-producer"].needs, "browser-preview-scope");
  assert.deepEqual(workflow.jobs["browser-preview-consumer"].needs, ["browser-preview-scope", "browser-preview-producer"]);
  assert.deepEqual(workflow.jobs["browser-preview-aggregate"].needs, ["browser-preview-scope", "browser-preview-producer", "browser-preview-consumer"]);
  assert.match(workflow.jobs["macos-native"].if, /event_name == 'workflow_dispatch'/);
  assert.ok(workflow.jobs["candidate-scope"]);
  assert.ok(workflow.jobs["candidate-pg"]);
  assert.match(gate.if, /github.event_name == 'workflow_dispatch' && inputs.browser_preview != true && inputs.candidate_mode != true/);
  assert.match(workflow.concurrency.group, /inputs.browser_preview != true && inputs.candidate_mode != true/);
  for (const id of ["browser-preview-scope", "browser-preview-producer", "browser-preview-consumer", "browser-preview-aggregate"]) {
    assert.match(workflow.jobs[id].if, /github.event_name == 'workflow_dispatch' && inputs.browser_preview == true && inputs.candidate_mode != true/, id);
  }
});

test("scope script accepts the explicit owner request and rejects altered platform events", t => {
  if (spawnSync("jq", ["--version"]).error) return t.skip("jq unavailable on this host");
  const valid = {
    repository: { id: 1428690613 }, action: "closed",
    issue: { number: 390, id: 7078908726, state: "closed", state_reason: "completed", body: "$(exit 1)" },
    sender: { id: 137158171, login: "gbcdby" },
  };
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-trigger-"));
  try {
    const path = join(root, "event.json");
    for (const [event, ref, payload, accepted] of [
      ["issues", "refs/heads/main", valid, true],
      ["issues", "refs/heads/main", { ...valid, issue: { ...valid.issue, id: 1 } }, false],
      ["issues", "refs/heads/main", { ...valid, issue: { ...valid.issue, state_reason: "not_planned" } }, false],
      ["issues", "refs/heads/main", { ...valid, sender: { ...valid.sender, id: 1 } }, false],
      ["issues", "refs/heads/main", { ...valid, action: "reopened" }, false],
      ["issues", "refs/heads/main", { ...valid, repository: { id: 2 } }, false],
      ["issues", "refs/heads/other", valid, false],
      ["issue_comment", "refs/heads/main", valid, false],
      ["workflow_dispatch", "refs/heads/main", {}, true],
      ["workflow_dispatch", "refs/heads/other", {}, false],
    ] as const) {
      writeFileSync(path, JSON.stringify(payload));
      const result = spawnSync("bash", ["-c", gate.steps[0].run], {
        env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path, GITHUB_REF: ref,
          GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "100" },
        encoding: "utf8", timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(result.status === 0, accepted, JSON.stringify({ event, ref, payload, stderr: result.stderr }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// This small truth table describes only the exact, typed predicates fixed above.
// It is a local workflow contract, not a claim that hosted jobs were allocated.
test("candidate selection requires typed manual mode and a successful independent scope", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.candidate_mode.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.candidate_mode.default, false);
  const scope = /^\$\{\{ github\.event_name == '([^']+)' && inputs\.candidate_mode == (true|false) && inputs\.postgres_web_only != true && inputs\.postgres_regressions != true && inputs\.mb1_isolation != true \}\}$/.exec(workflow.jobs["candidate-scope"].if);
  const pg = /^\$\{\{ github\.event_name == '([^']+)' && inputs\.candidate_mode == (true|false) && inputs\.postgres_web_only != true && inputs\.postgres_regressions != true && inputs\.mb1_isolation != true && needs\.candidate-scope\.result == '([^']+)' \}\}$/.exec(workflow.jobs["candidate-pg"].if);
  assert.ok(scope && pg);
  for (const [event, mode, result, allowScope, allowPg] of [
    ["workflow_dispatch", true, "success", true, true],
    ["workflow_dispatch", true, "failure", true, false],
    ["workflow_dispatch", true, "skipped", true, false],
    ["workflow_dispatch", true, "cancelled", true, false],
    ["workflow_dispatch", false, "success", false, false],
    ["workflow_dispatch", undefined, "success", false, false],
    ["issues", true, "success", false, false],
    ["issues", undefined, "success", false, false],
    ["issue_comment", true, "success", false, false],
  ] as const) {
    assert.equal(event === scope[1] && mode === (scope[2] === "true"), allowScope);
    assert.equal(event === pg[1] && mode === (pg[2] === "true") && result === pg[3], allowPg);
  }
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

test("PostgreSQL-only web mode is explicit, mutually exclusive and owner/main bound", () => {
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.postgres_web_only, {
    description: '仅所有者手动运行主线 PostgreSQL Chromium（关闭 full_matrix）',
    type: 'boolean', required: false, default: false,
  });
  assert.match(gate.if, /github.event_name == 'workflow_dispatch' && \(inputs.postgres_web_only == true \|\| inputs.postgres_regressions == true\)/);
  for (const id of ["smoke", "docker-native", "database-partitions", "database-integration", "database-tests", "macos-native", "candidate-scope", "candidate-pg", "browser-preview-scope", "browser-preview-producer", "browser-preview-consumer", "browser-preview-aggregate"]) {
    assert.match(workflow.jobs[id].if, /inputs.postgres_web_only != true/, id);
  }
  for (const id of ["browser-dependencies", "managed-web-browser"]) {
    assert.match(workflow.jobs[id].if, /github.event_name == 'issues' \|\| inputs.full_matrix \|\| inputs.postgres_web_only/, id);
  }
  assert.match(workflow.concurrency.group, /boardroom-postgres-web-main/);
  assert.match(workflow.concurrency.group, /inputs.postgres_web_only != true/);
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-pg-web-"));
  const validEnv = {
    ...process.env, PG_WEB_ONLY: "true", PG_REGRESSIONS: "false", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "gbcdby/boardroom", GITHUB_REPOSITORY_ID: "1428690613",
    GITHUB_REF: "refs/heads/main", GITHUB_ACTOR_ID: "137158171", GITHUB_ACTOR: "gbcdby",
    GITHUB_TRIGGERING_ACTOR: "gbcdby", GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "100",
    GITHUB_EVENT_PATH: join(root, "event.json"),
  };
  const validInputs = { postgres_web_only: "true", full_matrix: "false", macos_native: "false",
    browser_preview: "false", candidate_mode: "false" };
  const cases = [
    [{}, {}, true],
    [{ GITHUB_REPOSITORY: "other/boardroom" }, {}, false],
    [{ GITHUB_REPOSITORY_ID: "1" }, {}, false],
    [{ GITHUB_EVENT_NAME: "issues" }, {}, false],
    [{ GITHUB_REF: "refs/heads/other" }, {}, false],
    [{ GITHUB_ACTOR_ID: "1" }, {}, false],
    [{ GITHUB_ACTOR: "other" }, {}, false],
    [{ GITHUB_TRIGGERING_ACTOR: "other" }, {}, false],
    [{ GITHUB_SHA: "main" }, {}, false],
    [{ GITHUB_SHA: "a".repeat(39) + "\n" }, {}, false],
    [{}, { full_matrix: "true" }, false],
    [{}, { macos_native: "true" }, false],
    [{}, { browser_preview: "true" }, false],
    [{}, { candidate_mode: "true" }, false],
    [{}, { browser_preview_candidate: "foo" }, false],
    [{}, { candidate_pr: "1" }, false],
    [{}, { full_matrix: true }, false],
    [{}, { full_matrix: undefined }, false],
    [{}, { macos_native: false }, false],
    [{}, { candidate_head: "a".repeat(40) }, false],
    [{}, { candidate_preset: "maintenance-ready-readonly" }, false],
    [{}, { arbitrary_command: "echo hi" }, false],
  ] as const;
  try {
    for (const [overrides, fields, accepted] of cases) {
      writeFileSync(validEnv.GITHUB_EVENT_PATH, JSON.stringify({
        repository: { id: 1428690613 }, sender: { id: 137158171, login: "gbcdby" },
        inputs: { ...validInputs, ...fields },
      }));
      const result = spawnSync("bash", ["-c", gate.steps[0].run], {
        env: { ...validEnv, ...overrides }, encoding: "utf8", timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(result.status === 0, accepted, JSON.stringify({ overrides, fields, stderr: result.stderr }));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("C1 private regression mode is exclusive and fail-closed before any other job allocation", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.postgres_regressions.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.postgres_regressions.default, false);
  const job = workflow.jobs["postgres-regressions"];
  assert.equal(job.needs, "dispatch-scope");
  assert.deepEqual(job.strategy.matrix.entry, ["c1-private-commit", "c1-private-cleanup", "c1-private-prefix"]);
  assert.equal(job.strategy["fail-fast"], false);
  assert.deepEqual(job.services.postgres.ports, ["55432:5432"]);
  assert.equal(job.services.postgres.env.POSTGRES_DB, "boardroom_c1");
  for (const [id, row] of Object.entries(workflow.jobs) as [string, { if?: string }][]) {
    if (!["dispatch-scope", "postgres-regressions", "mb1-isolation"].includes(id))
      assert.match(row.if ?? "", /inputs.postgres_regressions != true/, id);
  }
  const root = mkdtempSync(join(tmpdir(), "boardroom-ci-c1-gate-"));
  const env = { ...process.env, PG_WEB_ONLY: "false", PG_REGRESSIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "gbcdby/boardroom", GITHUB_REPOSITORY_ID: "1428690613",
    GITHUB_REF: "refs/heads/main", GITHUB_ACTOR_ID: "137158171", GITHUB_ACTOR: "gbcdby",
    GITHUB_TRIGGERING_ACTOR: "gbcdby", GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "100",
    GITHUB_EVENT_PATH: join(root, "event.json") };
  try {
    for (const [overrides, fields, pass] of [
      [{}, {}, true], [{ GITHUB_ACTOR: "other" }, {}, false], [{ GITHUB_REF: "refs/heads/dev" }, {}, false],
      [{ GITHUB_EVENT_NAME: "issues" }, {}, false], [{}, { postgres_web_only: "true" }, false],
      [{}, { full_matrix: "true" }, false], [{}, { candidate_mode: "true" }, false],
      [{}, { browser_preview: "true" }, false], [{}, { macos_native: "true" }, false],
      [{}, { mb1_isolation: "true" }, false],
      [{}, { candidate_head: "a".repeat(40) }, false], [{}, { command: "arbitrary" }, false],
      [{}, { postgres_regressions: false }, false], [{ PG_WEB_ONLY: "true" }, { postgres_web_only: "true" }, false],
    ] as const) {
      writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({
        repository: { id: 1428690613 }, sender: { id: 137158171, login: "gbcdby" },
        inputs: { postgres_regressions: "true", full_matrix: "false", ...fields },
      }));
      const result = spawnSync("bash", ["-c", gate.steps[0].run], { env: { ...env, ...overrides }, encoding: "utf8", timeout: 5000 });
      assert.ifError(result.error);
      assert.equal(result.status === 0, pass, JSON.stringify({ overrides, fields, output: result.stderr }));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
