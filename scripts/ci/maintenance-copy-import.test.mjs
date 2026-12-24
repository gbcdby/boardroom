/** Pure import-only contract for the actual C1 module-copy layout. No DB or native build. */
import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import net from "node:net";
import childProcess from "node:child_process";

const root = realpathSync(fileURLToPath(new URL("../../",import.meta.url)));
const original = name => path.join(root,"src/server/storage/maintenance",name);
const url = file => pathToFileURL(file).href;
const forbidden = value => /(?:^|[\\/])(?:better-sqlite3|sqlite3|sqlite\.ts|libsql|sql\.js)(?:[\\/]|$)|(?:^|[\\/])[^\\/]*\.node(?:$|[?#])/i.test(value)
  || value === "node:sqlite" || value === "sqlite";

test("real C1 copied modules import with canonical parent ConfigError and no DB/native/engine activity", async () => {
  assert(!existsSync(path.join(root,"node_modules/better-sqlite3")),"actual engine forbidden");
  const denied = [];
  const deny = label => {denied.push(label);throw new Error("fixture import-only denied: "+label);};
  const hooks = registerHooks({resolve(specifier,context,nextResolve) {
    if (forbidden(specifier)) return deny("engine-or-native");
    const resolved = nextResolve(specifier,context);
    if (forbidden(resolved.url)) return deny("engine-or-native");
    return resolved;
  }});
  const connect = net.Socket.prototype.connect, dlopen = process.dlopen;
  const methods = ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"];
  const originals = new Map(methods.map(name=>[name,childProcess[name]]));
  net.Socket.prototype.connect = ()=>deny("network");
  process.dlopen = ()=>deny("native");
  for (const name of methods) childProcess[name] = ()=>deny("child-process");
  syncBuiltinESMExports();
  const directories=[];
  try {
    const {writeCaptureControllerCopies} = await import(url(path.join(root,"tests/fixtures/maintenance-capture.ts")));
    const {relocateFixtureImports,fixtureCopyUrls} = await import(url(path.join(root,"tests/fixtures/maintenance-module-copy.ts")));
    const directory = await mkdtemp(path.join(root,".agent-output-c1-copy-"));
    directories.push(directory);
    const copies = await writeCaptureControllerCopies(directory);
    const canonicalConfig = url(path.join(root,"src/server/config-error.ts"));
    const ownerSource = await readFile(fileURLToPath(copies.owners),"utf8");
    assert(ownerSource.includes("from "+JSON.stringify(canonicalConfig)));
    assert(!ownerSource.includes('from "../../config-error.ts"'));
    const owner = await import(copies.owners);
    const canonicalOwner = await import(url(original("controller-owner.ts")));
    assert.equal(typeof owner.createControllerOwner,"function");
    assert.notEqual(owner.createControllerOwner,canonicalOwner.createControllerOwner,
      "copy retains its separate owner state rather than using the original factory");
    const source = await import(copies.source);
    assert.equal(typeof source.captureSourceFiles,"function");
    const capture = await import(copies.capture);
    assert.equal(typeof capture.captureMaintenance,"function");
    // Import the enter copy against the actual product plan source, relocated
    // into the expected graph. No attachPreviewModules/native/profile call.
    const planSource = original("plan.ts");
    await writeFile(path.join(directory,"plan.ts"),
      relocateFixtureImports(await readFile(planSource,"utf8"),planSource),{mode:0o600,flag:"wx"});
    const enter = await import(copies.enter);
    assert.equal(typeof enter.enterMaintenance,"function");

    // The old regex omitted every parent-relative import. Reproduce the
    // exact missing path by restoring only the faulty literal in a copy.
    const old = path.join(directory,"old-controller-owner.ts");
    await writeFile(old,ownerSource.replace(JSON.stringify(canonicalConfig),'"../../config-error.ts"'),{mode:0o600});
    await assert.rejects(import(url(old)),error=>error.code==="ERR_MODULE_NOT_FOUND" &&
      error.url===url(path.resolve(directory,"../../config-error.ts")));

    // History/service include copied verified-maintenance + restoration
    // modules. Their literal dynamic import must stay in that local graph.
    const guardSource=original("verified-maintenance.ts");
    const mapped=relocateFixtureImports(await readFile(guardSource,"utf8"),guardSource,
      fixtureCopyUrls(directory,["restore-authorization.ts"]));
    assert(mapped.includes('import('+JSON.stringify(url(path.join(directory,"restore-authorization.ts")))+')'));
    // Exercise both actual PG-only write graphs, not a reimplemented list.
    const history = await mkdtemp(path.join(root,".agent-output-c3-writer-"));
    directories.push(history);
    const {writeControllerWriterCopies}=await import(url(path.join(root,"tests/fixtures/maintenance-controller-history.ts")));
    await writeControllerWriterCopies("postgres",history);
    assert(!existsSync(path.join(history,"sqlite.ts")));
    assert.equal(typeof (await import(url(path.join(history,"controller-owner.ts")))).createControllerOwner,"function");
    assert.equal(typeof (await import(url(path.join(history,"controller-write.ts")))).beginControllerCommand,"function");
    await import(url(path.join(history,"verified-maintenance.ts")));

    const service = await mkdtemp(path.join(root,".agent-output-c3-service-"));
    directories.push(service);
    const {writeServiceControllerCopies,writeServiceControllerEntry}=await import(url(path.join(root,"tests/fixtures/maintenance-service.ts")));
    await writeServiceControllerCopies("postgres",service);
    assert(!existsSync(path.join(service,"sqlite.ts")));
    await writeFile(path.join(service,"plan.ts"),
      relocateFixtureImports(await readFile(planSource,"utf8"),planSource),{mode:0o600,flag:"wx"});
    await writeServiceControllerEntry(service);
    assert.equal(typeof (await import(url(path.join(service,"controller-owner.ts")))).createControllerOwner,"function");
    assert.equal(typeof (await import(url(path.join(service,"service.ts")))).runMaintenanceServiceCommand,"function");
    assert.equal(typeof (await import(url(path.join(service,"enter.ts")))).enterMaintenance,"function");
    assert.equal(typeof (await import(url(path.join(service,"inspect.ts")))).inspectMaintenance,"function");
    const verifiedCode=await readFile(path.join(service,"verified-maintenance.ts"),"utf8");
    assert(verifiedCode.includes('import('+JSON.stringify(url(path.join(service,"restore-authorization.ts")))+')'));
    assert.deepEqual(denied,[],"no DB, engine, native load or process attempt");
  } finally {
    hooks.deregister();
    net.Socket.prototype.connect=connect;
    process.dlopen=dlopen;
    for(const [name,method] of originals)childProcess[name]=method;
    syncBuiltinESMExports();
    for(const directory of directories.reverse())await rm(directory,{recursive:true,force:true});
  }
});

test("relocation rewrites literal parent/dynamic targets only; invalid or computed targets fail closed", async()=>{
  const {relocateFixtureImports,fixtureCopyUrls}=await import(url(path.join(root,"tests/fixtures/maintenance-module-copy.ts")));
  const source=original("controller-owner.ts");
  const canonical=url(path.join(root,"src/server/config-error.ts"));
  const text='// from "../../config-error.ts"\nconst example = \'from "../../config-error.ts"\';\nimport { ConfigError } from "../../config-error.ts";\nconst other=()=>import("../../config-error.ts");';
  const actual=relocateFixtureImports(text,source);
  assert(actual.startsWith('// from "../../config-error.ts"\nconst example = \'from "../../config-error.ts"\';'));
  assert(actual.includes("from "+JSON.stringify(canonical)));
  assert(actual.includes("import("+JSON.stringify(canonical)+")"));
  for(const code of ['import("./missing-fixture.ts")','import("./config-error.ts?unsafe")','import("https://example.invalid/module.ts")','import("../../../../../../outside.ts")',
    'import(variable)','import(`./${variable}.ts`)','import("./canonical.ts", {with:{type:"json"}})']){
    assert.throws(()=>relocateFixtureImports(code,source),undefined,code);
  }
  assert.throws(()=>relocateFixtureImports('import "./canonical.ts";',source,new Map(),
    new Map([["./missing.ts",canonical]])),/missing explicit/);
  assert.throws(()=>relocateFixtureImports('import "./canonical.ts";',source,new Map(),
    new Map([["./canonical.ts","https://example.invalid/canonical.ts"]])),/invalid explicit/);
  assert.throws(()=>fixtureCopyUrls(root,["../outside.ts"]),/directory must be canonical and private/);
  const privateDir=await mkdtemp(path.join(root,".agent-output-copy-negative-"));
  try { assert.throws(()=>fixtureCopyUrls(privateDir,["../outside.ts"]),/unexpected fixture copy name/); }
  finally { await rm(privateDir,{recursive:true,force:true}); }
});
