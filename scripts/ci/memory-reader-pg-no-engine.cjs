"use strict";
// Fixed test instrumentation, not protection from hostile JavaScript.
const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process"), Module = require("node:module");
const { pathToFileURL } = require("node:url");
const {cleanReader, stdioLaunch, topRole, roots, canaryExpressions} = require("./memory-reader-spawn-contract.cjs");
const root = path.resolve(__dirname,"../..");
const guard = path.join(root,"scripts/ci/memory-reader-pg-no-engine.cjs");
const log = process.env.BOARDROOM_MEMORY_READER_GUARD_LOG;
const dir = path.join(root,".agent-output/linux-ci-isolation/memory-reader-data/guard");
const name = typeof log === "string" ? path.basename(log) : "";
const injectedRole = process.env.BOARDROOM_MEMORY_READER_GUARD_ROLE;
const role = injectedRole === undefined ? topRole(root,name,process.argv,process.execArgv,process.env) : injectedRole;
const explicit = ["--no-experimental-sqlite","--require", guard];
const eq = (a,b) => JSON.stringify(a) === JSON.stringify(b);
if (typeof log !== "string" || path.dirname(log) !== dir || !([...Object.keys(canaryExpressions),...roots].includes(name) || /^(reader|runtime|stdio)-(before|after)\.log$/.test(name)) ||
    !["runner","test","reader","stdio"].includes(role)) process.exit(97);
if (injectedRole !== undefined && !["reader","stdio"].includes(injectedRole)) process.exit(97);
if (role === "reader" || role === "stdio") {
  if (process.env.NODE_OPTIONS !== undefined || process.env.NODE_TEST_CONTEXT !== undefined ||
      (role === "reader" ? typeof process.send !== "function" : typeof process.send === "function") ||
      !eq(process.execArgv,role === "reader" ? explicit : [...explicit,"--import",path.join(process.cwd(),"owned-stdio-reader.mjs")]) ||
      process.argv.length !== 2 || process.argv[1] !== path.join(root, role === "reader" ? "src/server/memory/injection-reader-child.ts" : "src/server/mcp/stdio.ts")) process.exit(97);
}
if (role === "test" && (!roots.includes(name) || process.argv.length !== 2 ||
    process.argv[1] !== path.join(root,"tests",name.slice(0,-4)))) process.exit(97);
if ((role === "stdio" && name !== roots[2]) || (role === "reader" && !roots.includes(name))) process.exit(97);
function record(kind, detail = "") {
  const fd = fs.openSync(log,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW);
  try {
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || (st.mode&0o777)!==0o600) process.exit(97);
    fs.writeSync(fd,kind+":"+process.pid+":"+role+detail+"\n");
  } finally {fs.closeSync(fd);}
}
function deny() {try {record("attempt");} finally {process.exit(97);}}
const start = fs.readFileSync("/proc/self/stat","utf8").split(") ").at(-1).split(" ")[19];
if (!/^[0-9]+$/.test(start)) process.exit(97);
record("startup",":"+process.ppid+":"+start);
function blocked(value) {
  if(typeof value!=="string") return false;
  let normalized; try {normalized=decodeURIComponent(value);} catch {normalized=value;}
  return /(?:^|[\\/])(?:node:|@)?(?:better-sqlite3|sqlite3?|sqlite\.ts|sqlcipher|libsql|sql\.js|pg-native)(?:[\\/]|$|[?#])/i.test(normalized) ||
    /(?:^|[\\/])pg[\\/]lib[\\/]native(?:[\\/]|$|[?#])/i.test(normalized) || /\.node(?:$|[?#])/i.test(normalized);
}
const load=Module._load;
Module._load=function(specifier,...args){if(blocked(specifier))deny();return load.call(this,specifier,...args);};
Module.registerHooks({resolve(specifier,context,next){if(blocked(specifier))deny();const r=next(specifier,context);if(blocked(r.url))deny();return r;}});
process.dlopen=deny;
{ // Every process denies generic child operations, even canary/service parents.
  const fork=cp.fork, spawn=cp.spawn;
  for(const method of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"])cp[method]=deny;
  function tracked(child, childRole) {
    if(!Number.isSafeInteger(child.pid)||child.pid<=0) deny();
    record("launch",":"+childRole+":"+child.pid);
    child.once("exit",(code,signal)=>record("reaped",":"+childRole+":"+child.pid+":"+(code===null?(signal==="SIGTERM"||signal==="SIGKILL"?signal:"unexpected-signal"):code===0?"zero":"nonzero")));
    return child;
  }
  const metadata=childRole=>({BOARDROOM_MEMORY_READER_GUARD_LOG:log,BOARDROOM_MEMORY_READER_GUARD_ROLE:childRole});
  if (role==="test" || role==="stdio") process.env.NODE_OPTIONS="--require=/nonexistent/boardroom-memory-reader-hostile.cjs";
  if ((role==="test" && name!==roots[2]) || (role==="stdio" && name===roots[2])) {
    // Hostile ambient NODE_OPTIONS is intentionally set AFTER fixed guard startup.
    // The untouched original fork arguments must prove production scrubbing.
    cp.fork=(...args)=>{
      if(!cleanReader(root,args,process.env))deny();
      record("clean");
      return tracked(fork.call(cp,args[0],args[1],{...args[2],execArgv:explicit,env:{...args[2].env,...metadata("reader")}}),"reader");
    };
  }
  if(role==="test" && name===roots[2]) {
    cp.spawn=(...args)=>{
      const check=(cwd,preload)=>{
        try {
          const d=fs.lstatSync(cwd), p=fs.lstatSync(preload);
          if(!d.isDirectory()||d.isSymbolicLink()||d.uid!==process.getuid()||!p.isFile()||p.nlink!==1||p.uid!==process.getuid()||p.size>2048)return false;
          const expected="import { installMemoryReaderObserver } from "+JSON.stringify(pathToFileURL(path.join(root,"tests/helpers/memory-reader-observer.ts")).href)+";\ninstallMemoryReaderObserver("+JSON.stringify(path.join(cwd,"owned-stdio-reader.jsonl"))+");\n";
          return fs.readFileSync(preload,"utf8")===expected;
        }catch{return false;}
      };
      if(!stdioLaunch(root,args,process.env,check))deny();
      record("clean");
      return tracked(spawn.call(cp,args[0],[...explicit,...args[1]],{...args[2],env:{...args[2].env,...metadata("stdio")}}),"stdio");
    };
  }
  Module.syncBuiltinESMExports();
}
