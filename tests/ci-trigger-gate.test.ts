import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/database-ci.yml", import.meta.url), "utf8"));
const gate = workflow.jobs["dispatch-scope"];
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
    if (id === "browser-preview-scope" || id === "browser-preview-producer" || id === "browser-preview-consumer" || id === "browser-preview-aggregate") continue;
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
