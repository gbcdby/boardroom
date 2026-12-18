#!/usr/bin/env node
/** 干净 CI 检出 npm ci 后：真实 npm start/prestart、HTTP/MCP、正常停止及同库重启。无模型。 */
import { openSdkPgFixture, beginSdkReport, requireSdkPgUrlForReport, sdkFailureMessages, sdkProcessGroupAbsent } from "./pg-sdk-fixture.mjs";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir, release } from "node:os";
import path from "node:path";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { EXPECTED_MCP_TOOL_NAMES } from "../tests/helpers/mcp-contract.ts";

const exec = promisify(execFile), root = path.resolve(import.meta.dirname, "..");
const engine = "postgres";
const output = path.join(root, ".agent-output/install-e2e/postgres.json");
const publish = await beginSdkReport(output, { engine });
const pgUrl = await requireSdkPgUrlForReport(publish);
let failureStage = "setup";
let directory, configPath, dataDir, port, origin, env, portProbe;
let database, child, client, bootAttempts = 0, confirmedStops = 0;
const report = { status: "FAIL", at: new Date().toISOString(), engine, node: process.version,
  os: { platform: process.platform, arch: process.arch, release: release() },
  scope: "real npm start / production HTTP and MCP SDK / owned temporary data / no model",
  dependencyInstall: "npm ci is a separate clean-checkout CI prerequisite; this script does not claim to install dependencies",
  checks: [], starts: [], errors: [] };
const digest = value => createHash("sha256").update(value).digest("hex");

async function json(method, route, body, expected = 200) {
  const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(10000),
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json();
  assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(value)}`);
  return value;
}
async function start() {
  assert.equal(child, undefined);
  const startedAt = performance.now();
  const token = randomUUID();
  const receipt = path.join(directory, `pg-identity-${token}.json`);
  const options = `--import=${pathToFileURL(path.join(root, "scripts/pg-sdk-install-proof.mjs")).href}`;
  bootAttempts += 1;
  const processHandle = spawn("npm", ["start"], { cwd: root,
    env: { ...env, NODE_OPTIONS: options, BOARDROOM_SDK_PG_PROOF: JSON.stringify({ expected: database.expected, token, receipt }) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let text = "", launchError;
  processHandle.stdout.on("data", data => { text = (text + data).slice(-200000); });
  processHandle.stderr.on("data", data => { text = (text + data).slice(-200000); });
  processHandle.on("error", error => { launchError = error; });
  const closed = new Promise(resolve => processHandle.once("close", (code, signal) => resolve({ code, signal })));
  child = { handle: processHandle, closed, logs: () => text };
  for (let attempt = 0; attempt < 300; attempt++) {
    if (launchError) throw launchError;
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) throw new Error("npm start exited before the owned service became ready");
    let settings;
    try { settings = (await json("GET", "/api/settings")).settings; } catch { await delay(100); continue; }
    // 绑定端口交接的竞态不能让测试误写另一服务：所有业务操作之前核对独占配置与目录。
    assert.equal(settings.storage.dataDirectory, dataDir);
    assert.equal(settings.configuration.filePath, configPath);
    assert.equal(settings.service.port, port);
    assert.equal(settings.storage.driver, engine);
    assert.match(text, /build:web/);
    const proof = JSON.parse(await readFile(receipt, "utf8"));
    assert.equal(proof.token, token, "npm PostgreSQL proof belongs to this boot");
    assert.ok(Number.isSafeInteger(proof.pid) && proof.pid > 0);
    assert.equal(proof.pgIdentityVerified, true);
    const group = (await exec("ps", ["-o", "pgid=", "-p", String(proof.pid)], { timeout: 2000 })).stdout.trim();
    assert.match(group, /^[0-9]+$/);
    assert.equal(Number(group), processHandle.pid, "verified application must belong to the owned npm process group");
    child.provedGroup = Number(group);
    report.starts.push({ elapsedMs: Number((performance.now() - startedAt).toFixed(3)), port,
      actualEntrypoint: "npm start (including prestart -> build:web)", pgIdentityVerified: true, startedAt: settings.configuration.startedAt });
    return settings;
  }
  throw new Error("npm start did not expose the owned settings endpoint within 30 seconds");
}
async function closeWithin(closed, milliseconds) {
  let timer;
  try {
    return await Promise.race([closed, new Promise(resolve => { timer = setTimeout(() => resolve(null), milliseconds); })]);
  } finally { clearTimeout(timer); }
}

function signalOwnedSdkGroup(group, signal) {
  if (!Number.isSafeInteger(group) || group < 2) throw new Error("invalid owned SDK process group");
  try { process.kill(-group, signal); }
  catch (error) { if (error?.code !== "ESRCH") throw new Error("could not signal owned SDK process group"); }
}

async function stop() {
  if (!child) return;
  const owned = child;
  // Retain ownership through the entire shutdown attempt. The finalizer must not
  // signal a reused or unverified group if an earlier shutdown attempt failed.
  return owned.stopping ??= (async () => {
    const group = owned.handle.pid;
    signalOwnedSdkGroup(group, "SIGTERM");
    const result = await closeWithin(owned.closed, 10000);
    if (!result) {
      signalOwnedSdkGroup(group, "SIGKILL");
      await closeWithin(owned.closed, 3000);
      throw new Error("graceful shutdown exceeded 10 seconds; fixture cleanup remains deferred");
    }
    // npm close alone does not prove that the bound application group is gone.
    assert.equal(owned.provedGroup, group, "shutdown could not bind the application process group");
    const deadline = performance.now() + 5000;
    while (!sdkProcessGroupAbsent(group)) {
      if (performance.now() >= deadline) throw new Error("owned application process group still exists");
      await delay(50);
    }
    assert.match(owned.logs(), /收到退出信号/);
    confirmedStops += 1;
    child = undefined;
    report.checks.push("owned npm process closed and its verified application process group exited");
  })();
}

try {
  directory = await mkdtemp(path.join(tmpdir(), "boardroom-install-"));
  configPath = path.join(directory, "config.json"); dataDir = path.join(directory, "data");
  portProbe = net.createServer();
  await new Promise((resolve, reject) => { portProbe.once("error", reject); portProbe.listen(0, "127.0.0.1", resolve); });
  port = portProbe.address().port;
  await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
  portProbe = undefined;
  origin = `http://127.0.0.1:${port}`;
  env = { ...process.env, AGENT_STUDIO_CONFIG: configPath, AGENT_STUDIO_DATA_DIR: dataDir,
    AGENT_STUDIO_PORT: String(port), AGENT_STUDIO_DB_DRIVER: engine, AGENT_STUDIO_LOG_LEVEL: "info" };
  delete env.AGENT_STUDIO_PG_CONNECTION_STRING;
  delete env.AGENT_STUDIO_PG_TEST_URL;
  report.commit = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  report.tree = (await exec("git", ["rev-parse", "HEAD^{tree}"], { cwd: root })).stdout.trim();
  report.worktree = (await exec("git", ["status", "--porcelain"], { cwd: root })).stdout.trim();
  report.scriptSha256 = digest(await readFile(new URL(import.meta.url)));
  report.npm = (await exec("npm", ["--version"], { cwd: root })).stdout.trim();
  database = await openSdkPgFixture(pgUrl);
  env.AGENT_STUDIO_PG_CONNECTION_STRING = database.config.pgConnectionString;
  await writeFile(configPath, JSON.stringify({ port, dataDir, heartbeat: { intervalMs: 1000, timeoutMs: 30000 } }), { mode: 0o600 });
  const configDigest = digest(await readFile(configPath));
  failureStage = "npm startup";
  await start(); await json("GET", "/api/health");
  failureStage = "SDK protocol";
  const project = (await json("POST", "/api/projects", { name: "安装与重启验收" }, 201)).project;
  const member = (await json("POST", `/api/projects/${project.id}/members`, { kind: "human", displayName: "用户" }, 201)).member;
  const group = (await json("POST", `/api/projects/${project.id}/groups`, { name: "真实协议", participantMemberIds: [member.id] }, 201)).group;
  for (const route of ["/", "/settings", `/projects/${project.id}/tasks`, `/projects/${project.id}/memory`, `/projects/${project.id}/audit`]) {
    const response = await fetch(origin + route); assert.equal(response.status, 200); assert.match(await response.text(), /<div id="app"/);
  }
  report.checks.push("production health, resolved settings and five built WebUI deep links");
  client = new Client({ name: "installation-protocol-check", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
  const tools = await client.listTools(); report.toolNames = tools.tools.map(tool => tool.name).sort();
  assert.deepEqual(report.toolNames, EXPECTED_MCP_TOOL_NAMES, "production MCP tools must exactly match the independent public contract");
  for (const tool of ["join", "wait_for_messages", "create_task", "read_memory"]) assert.ok(report.toolNames.includes(tool));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const payload = JSON.parse(result.content.find(part => part.type === "text").text);
    assert.equal(payload.ok, true, JSON.stringify(payload)); return payload;
  };
  const joined = await call("join", { projectId: project.id, groupId: group.id, displayName: "安装验收 Agent", hostType: "other" });
  const waiting = call("wait_for_messages", { timeoutMs: 5000 });
  const text = `重启后保留-${randomUUID()}`;
  const message = (await json("POST", `/api/groups/${group.id}/messages`, { senderMemberId: member.id, text, mentions: [joined.memberId] }, 201)).message;
  const delivered = await waiting; assert.ok(delivered.messages.some(entry => entry.id === message.id));
  await call("acknowledge_message", { messageId: message.id });
  report.checks.push(`${report.toolNames.length} actual MCP tools match the independent contract, join, live HTTP message -> SDK wait -> durable ACK`);
  failureStage = "shutdown";
  await client.close(); client = undefined; await stop();
  failureStage = "same-data restart";
  await start();
  const history = (await json("GET", `/api/groups/${group.id}/messages`)).messages;
  const retained = history.find(entry => entry.id === message.id);
  assert.equal(retained.text, text); assert.equal(retained.seq, message.seq); assert.equal(retained.senderDisplayName, "用户");
  assert.equal((await json("GET", `/api/projects/${project.id}/members`)).members.length, 2);
  assert.equal(digest(await readFile(configPath)), configDigest);
  report.checks.push("normal restart keeps the same project, members, message identity/order/author and configuration bytes");
  failureStage = "shutdown";
  await stop(); report.status = "PASS";
} catch (error) {
  report.errors.push(...sdkFailureMessages(error, "npm start, application identity, or SDK protocol verification failed", failureStage));
} finally {
  if (portProbe?.listening) {
    try { await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve())); }
    catch { report.errors.push("owned setup probe cleanup failed"); }
  }
  try { await client?.close(); } catch { report.errors.push("SDK client cleanup failed"); }
  try { await stop(); } catch { report.errors.push("application shutdown failed"); }
  const stopped = bootAttempts === confirmedStops;
  if (!stopped) report.errors.push("application shutdown unconfirmed; fixture cleanup deferred");
  try { await database?.close({ dropSchema: stopped }); }
  catch { report.errors.push("owned PostgreSQL fixture cleanup failed"); }
  if (stopped && directory !== undefined) {
    try { await rm(directory, { recursive: true, force: true }); }
    catch { report.errors.push("owned temporary directory cleanup failed"); }
  }
  if (report.errors.length) report.status = "FAIL";
  await publish(report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
if (report.status !== "PASS") process.exitCode = 1;
