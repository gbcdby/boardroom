// Opt-in MB1-10 native getter evidence only. NOT a profile, qualification,
// promotion, preservation-window or business release. Ordinary *.test.ts
// discovery must not execute this live guest probe.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, statfsSync, symlinkSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type {
  SourceFileContextFact, SourceFileKernelReadValue, SourceFileNativeCall,
  SourceFileRootContext,
} from "../src/server/storage/maintenance/source-file-native.ts";

const PIN = Object.freeze({
  release: "7.0.0-1017-azure",
  version: "#17~24.04.1-Ubuntu SMP PREEMPT Thu Sep 24 18:46:57 UTC 2026",
  notesSha256: "d0dbc2744ebce79f09543c87f4659b3ca605c626d4295531212207a5ad5f5960",
  notesBytes: 476,
});
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error("MB1-10: " + label);
}
function observed<T>(fact: SourceFileContextFact<T>, label: string): T {
  check(fact.status === "observed", label + "-unavailable");
  return fact.value;
}
type ReadFact = SourceFileContextFact<SourceFileKernelReadValue>;
const readTemplate = ["open-kernel-read", "fstat-kernel-before", "fstatfs-kernel-before",
  "read-kernel", "fstatfs-kernel-after", "fstat-kernel-after", "close-kernel-read"] as const;
function receiptRead(fact: ReadFact, name: string, magic: bigint, phases: 1 | 2, variableLength = false) {
  const value = observed(fact, name);
  check(value.filesystemType === magic && value.inode > 0n && value.device > 0n &&
    (value.mode & 0o170000n) === 0o100000n, name + "-identity");
  check(value.bytes.length > 0 && value.bytes.length <= 16384, name + "-length");
  const lengths: number[] = [];
  let offset = 0, reads = 0;
  for (let phase = 0; phase < phases; phase++) {
    const suffix = phase ? "-after" : "";
    function call(operation: string, predicate: (rc: bigint) => boolean) {
      const entry = fact.calls[offset++];
      check(entry && entry.operation === operation + suffix && entry.errno === 0n &&
        entry.rc !== null && predicate(entry.rc), name + "-call-" + operation + suffix);
      return entry.rc;
    }
    call(readTemplate[0], rc => rc >= 0n);
    call(readTemplate[1], rc => rc === 0n);
    call(readTemplate[2], rc => rc === 0n);
    let length = 0;
    while (true) {
      check(++reads <= 256, name + "-read-budget");
      const rc = call(readTemplate[3], rc => rc >= 0n && rc <= 16384n);
      if (rc === 0n) break;
      length += Number(rc);
      check(length <= 16384, name + "-read-length");
    }
    check(length > 0 && (phase === 1 && variableLength || length === value.bytes.length), name + "-retained-length");
    call(readTemplate[4], rc => rc === 0n);
    call(readTemplate[5], rc => rc === 0n);
    call(readTemplate[6], rc => rc === 0n);
    lengths.push(length);
  }
  check(offset === fact.calls.length, name + "-extra-call");
  return { firstRawHex: value.bytes.toString("hex"), firstRawSha256: sha(value.bytes),
    device: value.device, inode: value.inode, mode: value.mode, filesystemType: value.filesystemType,
    phaseLengths: lengths, calls: fact.calls };
}
function canonicalUInt(value: string, max = 0xffffffffn): bigint {
  check(/^(0|[1-9][0-9]*)$/.test(value), "decimal");
  const n = BigInt(value);
  check(n <= max, "decimal-range");
  return n;
}
function mb1Receipt(summary: ReadFact, options: ReadFact) {
  const summaryReceipt = receiptRead(summary, "summary", 0x9fa0n, 2, true);
  const optionsReceipt = receiptRead(options, "options", 0x9fa0n, 2);
  const a = observed(summary, "summary"), o = observed(options, "options");
  check(a.device === o.device && a.inode !== o.inode, "same-procfs-distinct-leaves");
  const lines = a.bytes.toString("ascii").split("\n");
  check(a.bytes.every(byte => byte < 128) && lines.length === 32 && lines[31] === "" &&
    /^optimize_scan: [01]$/.test(lines[0]!) && lines[1] === "max_free_order_lists:" &&
    lines[16] === "avg_fragment_size_lists:", "summary-grammar");
  function group(start: number) {
    return Array.from({ length: 14 }, (_, order) => {
      const prefix = "\tlist_order_" + order + "_groups: ";
      const line = lines[start + order]!;
      check(line.startsWith(prefix), "summary-order");
      return canonicalUInt(line.slice(prefix.length));
    });
  }
  const bit = lines[0]!.at(-1)!;
  const orderGroups = group(2), fragmentGroups = group(17);
  check(o.bytes.every(byte => byte < 128) && o.bytes.at(-1) === 10, "options-grammar");
  const tokens = o.bytes.toString("ascii").slice(0, -1).split("\n");
  check(tokens.length <= 256, "option-count");
  const keys = new Set<string>();
  for (const token of tokens) {
    check(token.length <= 1024 && /^[A-Za-z0-9_.-]+(?:=[A-Za-z0-9_.:-]+)?$/.test(token), "option-token");
    const [key, value] = token.split("=");
    check(key && !keys.has(key), "option-duplicate");
    keys.add(key);
    if (key === "mb_optimize_scan") check(value === bit, "option-bit-conflict");
  }
  return { bit, orderGroups, fragmentGroups, summary: summaryReceipt, options: optionsReceipt };
}
const auxOps = ["open-proc-root", "fstat-proc-root", "fstatfs-proc-root", "close-proc-root",
  "open-ext4-proc-directory", "fstat-ext4-proc-directory-before", "fstatfs-ext4-proc-directory-before",
  "fstat-ext4-proc-directory-after", "fstatfs-ext4-proc-directory-after",
  "stat-ext4-proc-directory-link-after", "close-ext4-proc-directory"] as const;
function procBindingReceipt(calls: readonly SourceFileNativeCall[]) {
  return auxOps.map(operation => {
    const entries = calls.filter(c => c.operation === operation);
    const entry = entries[0];
    check(entries.length === 1 && entry && entry.errno === 0n && entry.rc !== null &&
      (operation.startsWith("open-") ? entry.rc >= 0n : entry.rc === 0n), "proc-binding-" + operation);
    return entry;
  });
}
function kernelReceipt(kernel: SourceFileRootContext["environment"]["kernel"]) {
  const raw = observed(kernel.uname, "uname");
  check(raw.length === 390, "uname-length");
  const fields = Array.from({ length: 6 }, (_, i) => {
    const field = raw.subarray(i * 65, (i + 1) * 65), end = field.indexOf(0);
    check(end > 0 && field.subarray(end).every(byte => byte === 0), "uname-field");
    return field.subarray(0, end).toString("ascii");
  });
  pinUname(fields[0]!, fields[4]!, fields[2]!, fields[3]!);
  const notes = receiptRead(kernel.notes, "notes", 0x62656572n, 1);
  pinNotes(observed(kernel.notes, "notes").bytes);
  return { unameRawHex: raw.toString("hex"), unameCalls: kernel.uname.calls, notes };
}
function ordinaryStatus(raw: Buffer, uid: bigint, gid: bigint, pid: bigint, tid: bigint) {
  const fields = new Map<string, string>();
  check(raw.at(-1) === 10, "status-length");
  for (const line of raw.toString("utf8").slice(0, -1).split("\n")) {
    const split = line.indexOf(":");
    check(split > 0 && !fields.has(line.slice(0, split)), "status-grammar");
    fields.set(line.slice(0, split), line.slice(split + 1).trim());
  }
  check(uid > 0n && gid > 0n, "status-ordinary");
  for (const [name, id] of [["Uid", uid], ["Gid", gid]] as const) {
    const values = fields.get(name)?.split(/\s+/);
    check(values?.length === 4 && values.every(v => canonicalUInt(v) === id), "status-" + name);
  }
  check(fields.get("Groups") === "" && fields.get("NoNewPrivs") === "1" &&
    fields.get("Tgid") === String(pid) && fields.get("Pid") === String(tid), "status-identity");
  for (const name of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    const value = fields.get(name);
    check(value && /^[0-9a-fA-F]{1,16}$/.test(value) && BigInt("0x" + value) === 0n, "status-" + name);
  }
}
function pinUname(sysname: string, machine: string, release: string, version: string) {
  check(sysname === "Linux" && machine === "x86_64" && release === PIN.release && version === PIN.version, "pinned-uname");
}
function pinNotes(raw: Buffer) {
  check(raw.length === PIN.notesBytes && sha(raw) === PIN.notesSha256, "pinned-notes");
}
function absent(name: string) {
  try { lstatSync(name); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("MB1-10: existing-build-object");
}
function identity(name: string, kind: "file" | "directory", uid: bigint) {
  const s = lstatSync(name, { bigint: true });
  check((kind === "file" ? s.isFile() && s.nlink === 1n : s.isDirectory()) &&
    s.uid === uid && realpathSync(name) === name, "owned-object");
  return { dev: s.dev, ino: s.ino, kind, uid };
}
function sameObject(name: string, expected: ReturnType<typeof identity>) {
  const actual = identity(name, expected.kind, expected.uid);
  check(actual.dev === expected.dev && actual.ino === expected.ino, "object-replaced");
}
function exactTrackedBlob(disk: string, head: string, entry: string) {
  check(/^[0-9a-f]{40}$/.test(head) && disk === head && /^100(644|755) blob /.test(entry), "tracked-blob-mismatch");
}
function preflight(uid: bigint, gid: bigint) {
  // External authorization of the disposable isolated guest/clone is a precondition,
  // not something env=1 or uname can prove. Refuse wrong kernel before proc/sys reads.
  pinUname(os.type(), os.machine(), os.release(), os.version());
  check(statfsSync("/proc", { bigint: true }).type === 0x9fa0n &&
    statfsSync("/sys/kernel/notes", { bigint: true }).type === 0x62656572n, "preflight-filesystems");
  ordinaryStatus(readFileSync("/proc/self/status"), uid, gid, BigInt(process.pid), BigInt(process.pid));
  pinNotes(readFileSync("/sys/kernel/notes"));
}
function ordinaryReceipt(p: SourceFileRootContext["environment"]["process"], uid: bigint, gid: bigint) {
  const identity = observed(p.identity, "process-identity");
  check(identity.pid === BigInt(process.pid) && identity.tid > 0n && uid > 0n && gid > 0n &&
    identity.uid.length === 4 && identity.gid.length === 4 && identity.uid.every(n => n === uid) &&
    identity.gid.every(n => n === gid) && identity.groups.length === 0 && identity.noNewPrivileges === 1n,
  "ordinary-identity");
  const status = observed(p.threadStatus, "thread-status"), stat = observed(p.processStat, "process-stat");
  check(status.filesystemType === 0x9fa0n && stat.filesystemType === 0x9fa0n &&
    status.device === stat.device, "process-procfs");
  ordinaryStatus(status.bytes, uid, gid, identity.pid, identity.tid);
  const raw = stat.bytes.toString("utf8"), start = raw.indexOf(" ("), end = raw.lastIndexOf(") ");
  check(start > 0 && end > start && raw.endsWith("\n") && raw.slice(0, start) === String(identity.pid), "process-stat");
  const tail = raw.slice(end + 2).trimEnd().split(" ");
  check(tail.length >= 20 && /^[A-Za-z]$/.test(tail[0]!) && canonicalUInt(tail[19]!, 0xffffffffffffffffn) > 0n, "process-lifetime");
  return { identity, identityCalls: p.identity.calls, statusRawHex: status.bytes.toString("hex"), statusCalls: p.threadStatus.calls,
    statRawHex: stat.bytes.toString("hex"), statCalls: p.processStat.calls,
    namespaces: observed(p.namespaces, "process-namespaces"), namespaceCalls: p.namespaces.calls };
}
function inspectGenerated(source: string) {
  const meta = lstatSync(source, { bigint: true }), fs = statfsSync(source, { bigint: true });
  check(meta.isDirectory() && (meta.mode & 0o777n) === 0o700n && fs.type === 0xef53n && fs.bsize === 4096n,
    "owned-ext4-4k");
  return { dev: meta.dev, ino: meta.ino, uid: meta.uid, gid: meta.gid, fsType: fs.type, blockSize: fs.bsize };
}
function contextReceipt(c: SourceFileRootContext, scratch: ReturnType<typeof inspectGenerated>) {
  const e = c.environment;
  check(c.info.abiVersion === 1 && c.info.kind === "directory" && c.info.stage === "readable" &&
    e.abiVersion === 2 && e.rootKind === "directory" && e.rootStage === "readable" && e.source.filesystemCarrier.role === "root", "root-scope");
  const roots = [c.info.metadata, c.root.before, c.root.after, e.source.before, e.source.after,
    e.source.filesystemCarrier.before, e.source.filesystemCarrier.after];
  check(roots.every(r => r.kind === "directory" && r.dev === scratch.dev && r.ino === scratch.ino &&
    r.uid === scratch.uid && r.gid === scratch.gid && r.fsType === scratch.fsType), "root-identity");
  const l = c.legacyStatx, u = c.uniqueStatx;
  check(l.kind === "directory" && u.kind === "directory" && l.ino === scratch.ino && u.ino === l.ino &&
    l.devMajor === u.devMajor && l.devMinor === u.devMinor && l.mountId !== null && l.mountId > 0n &&
    u.uniqueMountId !== null && u.uniqueMountId > 0n, "statx-root");
  const encodedDev = ((l.devMajor & 0xfffn) << 8n) | (l.devMinor & 0xffn) |
    ((l.devMinor & ~0xffn) << 12n) | ((l.devMajor & ~0xfffn) << 32n);
  check(encodedDev === scratch.dev, "statx-device");
  const b = observed(e.device.binding, "device-binding");
  check(b.sourceDevMajor === l.devMajor && b.sourceDevMinor === l.devMinor && b.kernelName.equals(b.sbId) &&
    /^[A-Za-z0-9_.!:-]+$/.test(b.kernelName.toString("ascii")) &&
    b.sysfs.filesystemType === 0x62656572n && (b.sysfs.mode & 0o170000n) === 0o040000n && b.sysfs.inode > 0n, "device-identity");
  const dev = observed(e.device.dev, "device-dev"), ue = observed(e.device.uevent, "device-uevent");
  const devRead = receiptRead(e.device.dev, "device-dev", 0x62656572n, 2);
  const ueRead = receiptRead(e.device.uevent, "device-uevent", 0x62656572n, 2);
  const lines = ue.bytes.toString("ascii").split("\n");
  check(dev.device === b.sysfs.device && ue.device === b.sysfs.device &&
    dev.filesystemType === b.sysfs.filesystemType && ue.filesystemType === b.sysfs.filesystemType &&
    dev.bytes.toString("ascii") === String(l.devMajor) + ":" + String(l.devMinor) + "\n" &&
    lines.filter(s => s.startsWith("DEVNAME=")).length === 1 && lines.includes("DEVNAME=" + b.kernelName.toString("ascii")),
  "device-leaves");
  const mb = mb1Receipt(e.configuration.mbStructsSummary, e.configuration.options);
  const groups = receiptRead(e.configuration.mbGroups, "mb-groups", 0x9fa0n, 2);
  check(groups.device === mb.summary.device && groups.inode !== mb.summary.inode && groups.inode !== mb.options.inode,
    "mb-groups-identity");
  return { scratch, nativeRoot: roots, statx: { legacy: l, unique: u }, environmentAbi: e.abiVersion,
    kernel: kernelReceipt(e.kernel), ordinary: ordinaryReceipt(e.process, scratch.uid, scratch.gid),
    binding: { value: b, calls: e.device.binding.calls, dev: devRead, uevent: ueRead },
    procBinding: procBindingReceipt(e.auxiliaryCalls), mb, groups };
}
function syntheticRead(raw: Buffer, inode: bigint, phases: number): ReadFact {
  const calls: SourceFileNativeCall[] = [];
  for (let i = 0; i < phases; i++) {
    const suffix = i ? "-after" : "";
    for (const [name, rc] of [[readTemplate[0], 7n], [readTemplate[1], 0n], [readTemplate[2], 0n],
      [readTemplate[3], BigInt(raw.length)], [readTemplate[3], 0n], [readTemplate[4], 0n],
      [readTemplate[5], 0n], [readTemplate[6], 0n]] as const)
      calls.push({ operation: name + suffix, rc, errno: 0n });
  }
  return { status: "observed", reason: null, value: { bytes: raw, device: 42n, inode, mode: 0o100444n, filesystemType: 0x9fa0n }, calls };
}
test("MB1 evaluator synthetic controls (NOT native evidence)", () => {
  const rows = Array.from({ length: 14 }, (_, i) => "\tlist_order_" + i + "_groups: 0\n").join("");
  const raw = Buffer.from("optimize_scan: 1\nmax_free_order_lists:\n" + rows + "avg_fragment_size_lists:\n" + rows);
  const summary = syntheticRead(raw, 10n, 2), options = syntheticRead(Buffer.from("mb_optimize_scan=1\n"), 11n, 2);
  assert.equal(mb1Receipt(summary, options).bit, "1");
  assert.equal(mb1Receipt(summary, syntheticRead(Buffer.from("rw\n"), 11n, 2)).bit, "1");
  assert.throws(() => mb1Receipt(summary, syntheticRead(Buffer.from("mb_optimize_scan=0\n"), 11n, 2)), /option-bit-conflict/);
  assert.throws(() => mb1Receipt(summary, syntheticRead(Buffer.from("rw\nrw\n"), 11n, 2)), /option-duplicate/);
  assert.throws(() => mb1Receipt(summary, syntheticRead(Buffer.from("rw\n"), 10n, 2)), /distinct-leaves/);
  assert.throws(() => mb1Receipt(syntheticRead(Buffer.from(raw.toString().replace("list_order_0_groups: 0", "list_order_0_groups: 00")), 10n, 2), options), /decimal/);
  assert.throws(() => mb1Receipt({ status: "unavailable", reason: "identity", value: null, calls: summary.calls }, options), /unavailable/);
  assert.throws(() => mb1Receipt({ ...summary, calls: summary.calls.slice(0, -1) }, options), /close-kernel-read-after/);
  assert.throws(() => mb1Receipt({ ...summary, calls: summary.calls.filter((c, i) => i !== 12) }, options), /read-kernel-after/);
  assert.throws(() => mb1Receipt({ ...summary, calls: [...summary.calls, summary.calls[0]!] }, options), /extra-call/);
  check(summary.status === "observed", "synthetic");
  assert.throws(() => mb1Receipt({ ...summary, value: { ...summary.value, filesystemType: 0xef53n } }, options), /identity/);
  assert.throws(() => mb1Receipt({ ...summary, value: { ...summary.value, device: 43n } }, options), /same-procfs/);
  const lengthChanged = summary.calls.map((c, i) => i === 11 ? { ...c, rc: BigInt(raw.length + 1) } : c);
  assert.deepEqual(mb1Receipt({ ...summary, calls: lengthChanged }, options).summary.phaseLengths, [raw.length, raw.length + 1]);
  check(options.status === "observed", "synthetic");
  assert.throws(() => mb1Receipt(summary, { ...options, calls: options.calls.map((c, i) =>
    i === 11 ? { ...c, rc: BigInt(options.value.bytes.length + 1) } : c) }), /retained-length/);
  const aux = auxOps.map(operation => ({ operation, rc: operation.startsWith("open-") ? 7n : 0n, errno: 0n }));
  assert.equal(procBindingReceipt(aux).length, auxOps.length);
  assert.throws(() => procBindingReceipt(aux.slice(0, -1)), /close-ext4-proc-directory/);
  assert.throws(() => procBindingReceipt([...aux, aux[0]!]), /open-proc-root/);
});

test("MB1 preflight pure rejection controls (NOT guest proof)", () => {
  const raw = Buffer.from("Uid:\t1000 1000 1000 1000\nGid:\t1000 1000 1000 1000\nGroups:\nTgid:\t12\nPid:\t12\nNoNewPrivs:\t1\n" +
    ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map(n => n + ":\t0000000000000000\n").join(""));
  ordinaryStatus(raw, 1000n, 1000n, 12n, 12n);
  for (const [before, after] of [["Groups:", "Groups: 1000"], ["NoNewPrivs:\t1", "NoNewPrivs:\t0"],
    ["CapEff:\t0000000000000000", "CapEff:\t0000000000000001"], ["Uid:\t1000", "Uid:\t0"],
    ["Tgid:\t12", "Tgid:\t13"]]) {
    assert.throws(() => ordinaryStatus(Buffer.from(raw.toString().replace(before!, after!)), 1000n, 1000n, 12n, 12n), /status-/);
  }
  assert.throws(() => pinUname("Linux", "aarch64", PIN.release, PIN.version), /pinned-uname/);
  assert.throws(() => pinUname("Linux", "x86_64", "other", PIN.version), /pinned-uname/);
  assert.throws(() => pinNotes(Buffer.alloc(PIN.notesBytes)), /pinned-notes/);
});

test("MB1 source and cleanup rejection controls (synthetic objects only)", {
  skip: process.getuid === undefined,
}, () => {
  const a = "a".repeat(40), b = "b".repeat(40);
  exactTrackedBlob(a, a, "100644 blob " + a);
  assert.throws(() => exactTrackedBlob(a, b, "100644 blob " + b), /tracked-blob-mismatch/);
  assert.throws(() => exactTrackedBlob(a, a, "120000 blob " + a), /tracked-blob-mismatch/);
  const uid = BigInt(process.getuid!()), root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "mb1-synthetic-"));
  const link = path.join(root, "link"), original = path.join(root, "original"), moved = path.join(root, "moved");
  try {
    absent(link);
    symlinkSync(path.join(root, "missing"), link);
    assert.throws(() => absent(link), /existing-build-object/);
    assert.throws(() => identity(link, "file", uid), /owned-object/);
    mkdirSync(original);
    const first = identity(original, "directory", uid);
    renameSync(original, moved);
    mkdirSync(original);
    assert.throws(() => sameObject(original, first), /object-replaced/);
    sameObject(moved, first);
  } finally {
    // These are only synthetic objects created in this test.
    unlinkSync(link); rmdirSync(original); rmdirSync(moved); rmdirSync(root);
  }
});

test("MB1-10 exact pinned Linux guest live native getter", {
  skip: process.env.BOARDROOM_MB1_LIVE_ACCEPTANCE === undefined ? "NOT_RUN: exact pinned guest opt-in required" : false,
  timeout: 120_000,
}, async t => {
  check(process.env.BOARDROOM_MB1_LIVE_ACCEPTANCE === "1" && process.platform === "linux" &&
    process.arch === "x64" && process.getuid && process.getgid && process.getuid() > 0 && process.getgid() > 0,
  "explicit-ordinary-linux-x64");
  check(process.env.BOARDROOM_MB1_DISPOSABLE_GUEST_AND_CLONE === "1", "authorized-disposable-launch-required");
  const uid = BigInt(process.getuid()), gid = BigInt(process.getgid());
  preflight(uid, gid);
  const expected = process.env.BOARDROOM_MB1_SOURCE_COMMIT, parent = process.env.BOARDROOM_MB1_SCRATCH_PARENT;
  const repo = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  check(expected && /^[0-9a-f]{40}$/.test(expected) && parent && path.isAbsolute(parent) &&
    realpathSync(parent) === parent && path.relative(repo, parent).startsWith("../") &&
    path.relative(parent, repo).startsWith("../"), "explicit-disposable-paths");
  const owner = inspectGenerated(parent);
  check(owner.uid === BigInt(process.getuid()) && owner.gid === BigInt(process.getgid()) &&
    readdirSync(parent).length === 0, "empty-owned-ext4-parent");
  const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
  function command(executable: string, args: string[], timeout = 10_000) {
    const result = spawnSync(executable, args, { cwd: repo, env, encoding: "utf8", timeout, maxBuffer: 1_048_576 });
    check(result.status === 0 && !result.error, "trusted-command");
    return result.stdout.trim();
  }
  const git = (...args: string[]) => command("/usr/bin/git", args);
  check(lstatSync(repo, { bigint: true }).uid === uid && (lstatSync(repo, { bigint: true }).mode & 0o777n) === 0o700n &&
    identity(path.join(repo, ".git"), "directory", uid), "private-disposable-clone");
  function clean() {
    check(git("rev-parse", "HEAD") === expected && git("status", "--porcelain", "--untracked-files=normal") === "", "exact-clean-checkout");
  }
  clean();
  const tree = git("rev-parse", "HEAD^{tree}");
  const build = path.join(repo, "build"), platform = path.join(build, "maintenance-platform");
  const output = path.join(platform, "maintenance-source-files-linux-x64.node");
  // Require *entire* build tree absent, including dangling symlinks.
  absent(build);
  const sources = ["native/maintenance-source-files.c", "src/server/storage/maintenance/source-file-native.ts",
    "src/server/storage/maintenance/error.ts", "src/server/storage/maintenance/types.ts", "package.json",
    "scripts/build-maintenance-platform.mjs", "native/node-api/v24.22.1/SOURCES.json", "native/node-api/v24.22.1/LICENSE",
    "native/node-api/v24.22.1/node_api.h", "native/node-api/v24.22.1/node_api_types.h",
    "native/node-api/v24.22.1/js_native_api.h", "native/node-api/v24.22.1/js_native_api_types.h",
    "tests/maintenance-source-file-mb1-live.acceptance.ts"];
  function trackedIdentity() {
    return Object.fromEntries(sources.map(name => {
      const full = path.join(repo, name);
      check(lstatSync(full).isFile() && realpathSync(full) === full, "tracked-regular-file");
      const diskBlob = git("hash-object", "--no-filters", "--", name);
      const headBlob = git("rev-parse", "HEAD:" + name);
      exactTrackedBlob(diskBlob, headBlob, git("ls-tree", "HEAD", "--", name));
      return [name, { blob: headBlob, sha256: sha(readFileSync(full)) }];
    }));
  }
  const sourceHashes = trackedIdentity();
  const native = await import("../src/server/storage/maintenance/source-file-native.ts");
  check(native.sourceFileNativePath === output, "native-output-path");
  let receipt: unknown;
  let buildId: ReturnType<typeof identity> | undefined, platformId: ReturnType<typeof identity> | undefined;
  let outputId: ReturnType<typeof identity> | undefined;
  try {
    mkdirSync(build, { mode: 0o700 }); buildId = identity(build, "directory", uid);
    mkdirSync(platform, { mode: 0o700 }); platformId = identity(platform, "directory", uid);
    command(process.execPath, ["scripts/build-maintenance-platform.mjs", "--source-files"], 65_000);
    outputId = identity(output, "file", uid);
    const binary = lstatSync(output, { bigint: true });
    check(binary.size > 0n && (binary.mode & 0o777n) === 0o700n, "native-output");
    const binarySha256 = sha(readFileSync(output));
    assert.deepEqual(trackedIdentity(), sourceHashes);
    const generated = mkdtempSync(path.join(parent, "mb1-10-"));
    const generatedId = identity(generated, "directory", uid);
    try {
      const before = inspectGenerated(generated);
      const result = await native.withNativeSourceRoot(generated, handle => ({
        context: native.observeSourceFileRootContext(handle), handle,
      }));
      assert.throws(() => native.assertSourceFileRootActive(result.handle));
      const after = inspectGenerated(generated);
      check(before.dev === after.dev && before.ino === after.ino && before.uid === owner.uid &&
        before.gid === owner.gid && before.uid === after.uid && before.gid === after.gid, "scratch-identity-lifetime");
      const evidence = contextReceipt(result.context, before);
      sameObject(output, outputId);
      check(sha(readFileSync(output)) === binarySha256, "build-identity-lifetime");
      assert.deepEqual(trackedIdentity(), sourceHashes);
      receipt = { schemaVersion: 1, scope: "MB1-10 getter only; first raw retained; native validates second identity/grammar/bit; no profile or promotion or M01 mapping",
        sourceCommit: expected, sourceTree: tree, sourceHashes, binarySha256, binaryBytes: binary.size,
        node: process.version, nativeRootClosed: true, ...evidence };
    } finally { sameObject(generated, generatedId); rmdirSync(generated); }
  } finally {
    // Never delete a replaced/unknown object, never recursively remove. Failure
    // leaves the disposable clone for its authorized launcher to dispose of.
    if (buildId) sameObject(build, buildId);
    if (platformId) sameObject(platform, platformId);
    if (outputId) { sameObject(output, outputId); unlinkSync(output); }
    if (platformId) rmdirSync(platform);
    if (buildId) rmdirSync(build);
  }
  absent(build);
  clean();
  assert.deepEqual(trackedIdentity(), sourceHashes);
  assert.deepEqual(inspectGenerated(parent), owner);
  check(receipt && readdirSync(parent).length === 0, "successful-scope-and-scratch-cleanup");
  t.diagnostic("MB1-10_NATIVE_OBSERVED " + JSON.stringify(receipt, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value));
});
