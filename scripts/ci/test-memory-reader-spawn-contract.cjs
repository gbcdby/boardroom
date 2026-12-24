"use strict";
// Pure source contract checks: do not create a process or connection.
const assert = require("node:assert/strict");
const path = require("node:path");
const {cleanReader,stdioLaunch,topRole,canaryExpressions} = require("./memory-reader-spawn-contract.cjs");
const root=path.resolve(__dirname,"../.."), env={PATH:"/fixed",TMPDIR:"/private/tmp",NODE_OPTIONS:"--require=/hostile",NODE_PATH:"/hostile",SECRET:"secret"};
const reader=path.join(root,"src/server/memory/injection-reader-child.ts");
const opts={execArgv:[],stdio:["ignore","ignore","ignore","ipc"],env:{PATH:env.PATH}};
assert.ok(cleanReader(root,[reader,[],opts],env));
for (const bad of [
  [reader,[],{...opts,env:{...opts.env,NODE_OPTIONS:env.NODE_OPTIONS}}],
  [reader,[],{...opts,env:{...opts.env,NODE_PATH:env.NODE_PATH}}],
  [reader,[],{...opts,env:{...opts.env,SECRET:env.SECRET}}],
  [reader,[],{...opts,env:undefined}],
  [reader,[],{...opts,execArgv:["--require","/hostile"]}],
  ["/unknown/injection-reader-child.ts",[],opts],
  [reader,["secret"],opts],[reader,[],{...opts,stdio:["pipe","pipe","pipe","ipc"]}],
]) assert.equal(cleanReader(root,bad,env),false);
const cwd=path.join(env.TMPDIR,"boardroom-memory-stdio-aBcDeF");
const preload=path.join(cwd,"owned-stdio-reader.mjs");
const argv=["--import",preload,path.join(root,"src/server/mcp/stdio.ts")];
const url=new URL("postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_memory_reader_pg");
url.searchParams.set("options","-c search_path=memory_stdio_"+"a".repeat(32));
const o={cwd,stdio:["pipe","pipe","pipe"],env:{PATH:env.PATH,AGENT_STUDIO_DATA_DIR:cwd,AGENT_STUDIO_DB_DRIVER:"postgres",AGENT_STUDIO_LOG_LEVEL:"warn",BOARDROOM_HOME:path.join(cwd,"home"),AGENT_STUDIO_PG_CONNECTION_STRING:url.href}};
const validate=(a,check=()=>true)=>stdioLaunch(root,a,env,check);
assert.ok(validate([process.execPath,argv,o]));
assert.equal(validate([process.execPath,argv,o],()=>false),false);
for(const bad of [[process.execPath,argv,{...o,env:{...o.env,NODE_OPTIONS:env.NODE_OPTIONS}}],
 [process.execPath,argv,{...o,env:{...o.env,AGENT_STUDIO_PG_CONNECTION_STRING:url.href+"&application_name=foreign"}}],
 [process.execPath,argv,{...o,env:{...o.env,AGENT_STUDIO_DB_DRIVER:"sqlite"}}],
 [process.execPath,["--import","/foreign",argv[2]],o],["/bin/sh",argv,o]])
 assert.equal(validate(bad),false);
const topEnv={GITHUB_JOB:"postgres-memory-reader-data",NODE_OPTIONS:"--no-experimental-sqlite --require="+path.join(root,"scripts/ci/memory-reader-pg-no-engine.cjs")};
const testFlags=["--test-reporter=tap"];
const name="memory-reader-postgres.test.ts.log", topArgv=[process.execPath,path.join(root,"tests",name.slice(0,-4))];
assert.equal(topRole(root,name,topArgv,testFlags,topEnv),"test");
for(const extra of [{BOARDROOM_MEMORY_READER_GUARD_ROLE:"test"},{BOARDROOM_MEMORY_READER_GUARD_ROLE:"runner"},{BOARDROOM_MEMORY_READER_GUARD_ROLE:"reader"},{NODE_TEST_CONTEXT:"child-v8"},{NODE_OPTIONS:"--require=/unsafe"}])
  assert.equal(topRole(root,name,topArgv,testFlags,{...topEnv,...extra}),null);
assert.equal(topRole(root,name,[...topArgv,"foreign"],testFlags,topEnv),null);
assert.equal(topRole(root,name,topArgv,["--require","foreign"],topEnv),null);
assert.equal(topRole(root,name,[process.execPath,"/foreign"],testFlags,topEnv),null);
for(const [log,expression] of Object.entries(canaryExpressions)){
  assert.equal(topRole(root,log,[process.execPath],["-e",expression],topEnv),"runner");
  assert.equal(topRole(root,log,[process.execPath],["-e","unrelated"],topEnv),null);
}
const serviceArgv=[process.execPath,path.join(root,"scripts/ci/verify-memory-reader-private-service.mjs"),"reader-before",".agent-output/linux-ci-isolation/memory-reader-data/service/reader-before.json"];
assert.equal(topRole(root,"reader-before.log",serviceArgv,[],topEnv),"runner");
assert.equal(topRole(root,"reader-before.log",[...serviceArgv.slice(0,-1),"foreign"],[],topEnv),null);
console.log("fixed spawn and top-level contract: 35 pure assertions passed; no child execution");
