import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import test from "node:test";
import { parseDocument } from "yaml";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  name: string;
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, string>;
  steps: Step[];
};

// 云端 CI 已于 2026-12-12 移除。本文件验证的是 workflow 的 browser 依赖 job/artifact 契约；
// workflow 不存在时，这些断言的验证对象消失，逐测试 skip（不伪造通过）。保留文件与权重表引用。
const workflowPath = new URL("../.github/workflows/database-ci.yml", import.meta.url);
const workflowPresent = existsSync(workflowPath);
const document = workflowPresent ? parseDocument(readFileSync(workflowPath, "utf8")) : undefined;
if (document) assert.deepEqual(document.errors, [], "CI workflow must remain valid YAML");
const jobs = (document ? (document.toJS() as { jobs: Record<string, Job> }).jobs : {}) as Record<string, Job>;
const artifactOutput = "${{ needs.browser-dependencies.outputs.browser_dependencies_id }}";
const fullMatrixBrowserCheckIf = "${{ !cancelled() && ((github.event_name == 'workflow_dispatch' && inputs.full_matrix) || (github.event_name == 'pull_request' && contains(github.event.pull_request.labels.*.name, 'ci-full'))) }}";

function ancestors(jobId: string, found = new Set<string>()): Set<string> {
  const job = jobs[jobId];
  assert.ok(job, `missing workflow job: ${jobId}`);
  for (const dependency of [job.needs ?? []].flat()) {
    assert.notEqual(dependency, jobId, "a job cannot depend on itself");
    if (!found.has(dependency)) {
      found.add(dependency);
      ancestors(dependency, found);
    }
  }
  return found;
}

test("Linux and Chromium retain separate required checks without waiting for each other's test suite", t => {
  if (!workflowPresent) return t.skip('云端 CI 已移除，browser job 依赖断言的验证对象不存在');
  assert.equal(jobs["database-tests"]?.name, "Node 24 · SQLite / PostgreSQL");
  assert.ok(!jobs["macos-tests"], "macOS runner jobs were removed; macOS verification runs locally via ci:local");
  assert.ok(!jobs["macos-partitions"], "macOS partitions no longer run on cloud runners");
  assert.equal(jobs["managed-web-browser"]?.name, "Chromium · 工作台与托管 Agent 页面");
  assert.ok(jobs["browser-dependencies"], "browser dependency preparation must be independently schedulable");
  assert.equal(ancestors("managed-web-browser").has("database-tests"), false);
  assert.equal(ancestors("database-tests").has("managed-web-browser"), false);
  assert.ok(ancestors("managed-web-browser").has("browser-dependencies"));
});

test("every browser dependency consumer uses the producer's artifact ID, including failed-job retries", t => {
  if (!workflowPresent) return t.skip('云端 CI 已移除，browser artifact 交接断言的验证对象不存在');
  const producer = jobs["browser-dependencies"];
  assert.ok(producer, "dependency producer must exist");
  assert.equal(producer.outputs?.browser_dependencies_id, "${{ steps.browser_dependencies.outputs.artifact-id }}");
  assert.ok(producer.steps.some(step => step.id === "browser_dependencies" && step.uses?.startsWith("actions/upload-artifact@")));
  const browser = jobs["managed-web-browser"]!;
  const download = browser.steps.find(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.ok(download, "browser must download the exact successful producer artifact");
  assert.equal(download.with?.["artifact-ids"], artifactOutput);
  assert.equal(download.with?.["digest-mismatch"], "error");
  const consumers = browser.steps.filter(step => step.env?.RESOURCE_BROWSER_ARTIFACT_ID !== undefined);
  assert.ok(consumers.length > 0, "runtime binding must receive the producer artifact ID");
  for (const consumer of consumers) assert.equal(consumer.env?.RESOURCE_BROWSER_ARTIFACT_ID, artifactOutput);
});

test("the Chromium check stays eligible under the full-matrix condition and fails when preparation fails or produces no usable artifact ID", t => {
  if (!workflowPresent) return t.skip('云端 CI 已移除，Chromium 检查条件断言的验证对象不存在');
  const browser = jobs["managed-web-browser"]!;
  assert.equal(browser.if, fullMatrixBrowserCheckIf, "full-matrix Chromium check must not be skipped when preparation fails");
  assert.ok(browser.if?.startsWith("${{ !cancelled() && "), "only cancellation may skip the triggered check");
  assert.match(browser.if!, /github\.event_name == 'workflow_dispatch' && inputs\.full_matrix/);
  assert.match(browser.if!, /github\.event_name == 'pull_request' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci-full'\)/);
  assert.doesNotMatch(browser.if!, /success\(\)|needs\.browser-dependencies\.result/, "preparation outcome must not gate the check");
  const gate = browser.steps[0];
  assert.ok(gate?.run, "check the dependency outcome before browser setup");
  assert.equal(gate.name, "核对依赖准备成功且产物身份存在");
  assert.equal(gate.env?.DEPENDENCIES_RESULT, "${{ needs.browser-dependencies.result }}");
  assert.equal(gate.env?.BROWSER_DEPENDENCIES_ID, artifactOutput);
  for (const [result, artifactId, succeeds] of [
    ["success", "800001", true],
    ["failure", "800001", false],
    ["failure", "", false],
    ["skipped", "", false],
    ["cancelled", "800001", false],
    ["success", "", false],
    ["success", "0", false],
    ["success", "-1", false],
    ["success", "01", false],
    ["success", " 800001", false],
    ["success", "1e3", false],
    ["success", "not-an-id", false],
  ] as const) {
    const actual: SpawnSyncReturns<string> = spawnSync("bash", ["-e", "-c", gate.run], {
      encoding: "utf8", timeout: 5_000,
      env: { PATH: process.env.PATH, DEPENDENCIES_RESULT: result, BROWSER_DEPENDENCIES_ID: artifactId },
    });
    assert.ifError(actual.error);
    assert.equal(actual.status === 0, succeeds, `${result}/${artifactId}: ${actual.stdout}${actual.stderr}`);
  }
});
