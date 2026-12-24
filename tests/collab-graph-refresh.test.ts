import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createGraphRefreshCoordinator, graphMessageHint, GRAPH_REFRESH_COALESCE_MS, GRAPH_REFRESH_DEADLINE_MS, type GraphRefreshClock } from "../src/web/src/composables/collabGraphRefresh.ts";
import { useCollabGraph } from "../src/web/src/composables/useCollabGraph.ts";

function fakeClock() {
  const callbacks = new Map<() => void, number>();
  const clock: GraphRefreshClock = { timeout(callback, ms) {
    assert.ok(ms === GRAPH_REFRESH_COALESCE_MS || ms === GRAPH_REFRESH_DEADLINE_MS); callbacks.set(callback, ms); return () => { callbacks.delete(callback); };
  } };
  return { clock, size: () => [...callbacks.values()].filter(ms => ms === GRAPH_REFRESH_COALESCE_MS).length, tick(ms = GRAPH_REFRESH_COALESCE_MS) {
    for (const [callback, delay] of [...callbacks]) { if(delay===ms){callbacks.delete(callback); callback();} }
  } };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const settled = () => new Promise<void>(done => setImmediate(done));
const scope = (projectId: string, generation = 1) => ({ projectId, key: JSON.stringify(["home", projectId, generation]) });
const hint = (groupId: string, text = "untrusted") => JSON.stringify({ type: "message", message: { id: "hint", groupId, text } });

test("hints only recognize accepted group identity, not body, unknown groups, other payloads or malformed JSON", () => {
  const known = new Set(["a-group"]);
  assert.equal(graphMessageHint(hint("a-group"), known), true);
  for (const raw of [hint("b-group"), hint("unknown"), "{", "null", "[]", new Uint8Array(), JSON.stringify({type:"status_update",message:{id:"hint",groupId:"a-group"}}),
    JSON.stringify({type:"message",message:{id:"",groupId:"a-group"}}), JSON.stringify({type:"message",message:{id:"hint",groupId:7}})]) {
    assert.equal(graphMessageHint(raw, known), false);
  }
});

test("no scope no read: fixed window burst, one in-flight and at most one throttled trailing read", async () => {
  const time = fakeClock(), reads: ReturnType<typeof deferred<void>>[] = [], pending: boolean[] = [];
  const state = createGraphRefreshCoordinator({ clock: time.clock, reset() {}, failed() {assert.fail("unexpected deadline");}, pending: value => pending.push(value), async read() {
    const flight = deferred<void>(); reads.push(flight); await flight.promise;
  } });
  state.request(); time.tick(); assert.equal(reads.length, 0);
  state.setScope(scope("a")); state.reconnect();
  for (let i = 0; i < 100; i++) state.request();
  assert.equal(time.size(), 1); time.tick(); assert.equal(reads.length, 1);
  for (let i = 0; i < 100; i++) state.request();
  assert.equal(time.size(), 0);
  reads[0]!.resolve(); await settled(); assert.equal(time.size(), 1); time.tick(); assert.equal(reads.length, 2);
  reads[1]!.resolve(); await settled(); assert.equal(time.size(), 0); assert.equal(pending.at(-1), false);
  state.dispose();
});

test("project A→B→A, route leave, hidden, disconnected and disposal invalidate stale flights and timers", async () => {
  const time = fakeClock();
  const reads: { key: string; current: () => boolean; resolve: () => void }[] = [];
  const state = createGraphRefreshCoordinator({ clock: time.clock, reset() {}, failed() {assert.fail("unexpected deadline");}, pending() {}, async read(selected, current) {
    const flight = deferred<void>(); reads.push({ key: selected.key, current, resolve: () => flight.resolve() }); await flight.promise;
  } });
  state.setScope(scope("a")); time.tick(); assert.equal(reads[0]!.current(), true);
  state.setScope(scope("b")); state.setScope(scope("a", 3)); time.tick();
  assert.equal(reads[0]!.current(), false); assert.equal(reads[1]!.current(), true);
  state.setVisible(false); assert.equal(reads[1]!.current(), false); state.request(); state.reconnect(); time.tick(); assert.equal(reads.length, 2);
  state.setVisible(true); state.reconnect(); assert.equal(time.size(), 1); time.tick(); assert.equal(reads.length, 3);
  state.disconnect(); assert.equal(reads[2]!.current(), false); state.reconnect(); time.tick(); assert.equal(reads.length, 4);
  state.setScope(null); assert.equal(reads[3]!.current(), false); state.setScope(scope("b", 4)); assert.equal(time.size(), 1);
  state.dispose(); time.tick(); state.request(); state.setVisible(true); assert.equal(reads.length, 4); assert.equal(time.size(), 0);
  reads.forEach(read => read.resolve()); await settled(); assert.equal(time.size(), 0);
});

test("bounded deadline fail-closed, late completion cannot commit or wedge retry", async () => {
  const time = fakeClock(), flights: { current: () => boolean; resolve: () => void }[] = [];
  let failures = 0;
  const state = createGraphRefreshCoordinator({clock:time.clock, reset(){}, failed(){failures++;}, pending(){}, async read(_scope,current){
    const flight=deferred<void>(); flights.push({current,resolve:()=>flight.resolve()}); await flight.promise;
  }});
  state.setScope(scope("a")); time.tick(); assert.equal(flights[0]!.current(),true);
  time.tick(GRAPH_REFRESH_DEADLINE_MS); assert.equal(flights[0]!.current(),false); assert.equal(failures,1);
  state.request(); time.tick(); assert.equal(flights[1]!.current(),true);
  flights[0]!.resolve(); await settled(); assert.equal(flights[1]!.current(),true);
  flights[1]!.resolve(); await settled(); assert.equal(failures,1); state.dispose();
});

test("actual graph reader GET-only: accepted group hints trigger only current authorized snapshot; old reads cannot fan out", async t => {
  const time = fakeClock(), calls: string[] = [], signals: AbortSignal[] = [];
  let held: ReturnType<typeof deferred<Response>> | null = null, messageText = "stored", deny = false, invalidGroup = false;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status});
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input); calls.push(path); assert.equal(init?.method, "GET"); assert.ok(init?.signal instanceof AbortSignal); signals.push(init.signal);
    if (path === "/api/projects?includeArchived=true") return json({ projects: ["a","b"].map(id => ({ id, manager:null })) });
    if (path === "/api/runtimes") return json({ runtimes:[] });
    const project = path.match(/^\/api\/projects\/([ab])\/(org|groups|members|member-statuses|tasks)$/);
    if (project) {
      const [,id,part] = project;
      if (part === "org") return json({ nodes:[],roles:[] });
      if (part === "groups") {
        if (held) { const wait = held; held = null; return wait.promise; }
        return json({ groups:[{id: id+"-group", projectId: invalidGroup ? "other" : id, name: "group", archivedAt:null}] });
      }
      return json(part === "members" ? {members:[]} : part === "member-statuses" ? {memberStatuses:[]} : {tasks:[]});
    }
    if (/^\/api\/groups\/[ab]-group\/participants$/.test(path)) return json({participants:[]});
    if (/^\/api\/groups\/[ab]-group\/messages$/.test(path)) {
      if (deny) return json({},403);
      const id = path.split("/")[3];
      return json({ messages:[{id:"persisted-"+id,groupId:id,senderMemberId:"member",senderDisplayName:"Sender",text:messageText,createdAt:"2026-01-01T00:00:00.000Z",mentions:[]}]});
    }
    throw Error("unexpected URL");
  });
  const resource = useCollabGraph({clock:time.clock});
  try {
    resource.setScope(scope("a")); resource.hint(hint("a-group")); time.tick(); await settled();
    assert.equal(resource.graph.value.messageCount,1); assert.equal(resource.graph.value.recent[0]?.text,"stored");
    assert.ok(resource.lastSuccessAt.value !== null); assert.equal(new Set(signals).size,1);
    const original = resource.graph.value, initial = calls.length;
    resource.hint(hint("b-group")); resource.hint(hint("unknown")); time.tick(); assert.equal(calls.length,initial);
    messageText = "authoritative new value"; resource.hint(hint("a-group","forged")); resource.hint(hint("a-group","forged2"));
    assert.equal(resource.refreshing.value,true); assert.equal(resource.loading.value,false); assert.equal(resource.graph.value,original);
    time.tick(); await settled(); assert.equal(calls.length,initial+9); assert.equal(resource.graph.value.recent[0]?.text,messageText);
    assert.equal(resource.graph.value.messageCount,1); assert.equal(resource.refreshing.value,false);
    const delayed = deferred<Response>(); held=delayed; resource.load(); time.tick(); await settled();
    const beforeSwitch = calls.length; const oldSignal=signals.at(-1)!;
    resource.setScope(scope("b",2)); assert.equal(oldSignal.aborted,true); assert.equal(resource.lastSuccessAt.value,null); assert.equal(resource.graph.value.messageCount,0); time.tick(); await settled();
    delayed.resolve(json({groups:[{id:"a-late",projectId:"a",archivedAt:null}]})); await settled();
    assert.equal(resource.graph.value.groups[0]?.id,"b-group");
    assert.ok(calls.slice(beforeSwitch).every(path=>!path.includes("/a/")&&!path.includes("/a-late/")));
    deny=true; resource.hint(hint("b-group")); time.tick(); await settled();
    assert.equal(resource.graph.value.messageCount,0); assert.ok(resource.error.value); assert.equal(resource.lastSuccessAt.value,null);
    deny=false; resource.load(); time.tick(); await settled(); assert.equal(resource.graph.value.groups[0]?.id,"b-group"); assert.equal(resource.error.value,null);
    invalidGroup=true; const n=calls.length; resource.load(); time.tick(); await settled();
    assert.ok(resource.error.value); assert.equal(resource.graph.value.messageCount,0); assert.equal(calls.length,n+7);
  } finally { resource.dispose(); }
});

test("all seven primary GETs physically abort on repeated deadlines/route/visibility/dispose; no accumulated batch", async t => {
  const time=fakeClock();
  let active=0,max=0,aborted=0,started=0;
  const seen: AbortSignal[]=[];
  t.mock.method(globalThis,"fetch", (input: unknown, init?: RequestInit) => {
    assert.equal(init?.method,"GET"); assert.ok(init?.signal instanceof AbortSignal);
    const signal=init.signal; seen.push(signal); active++; started++; max=Math.max(max,active);
    return new Promise<Response>((_resolve,reject) => signal.addEventListener("abort",()=>{
      active--; aborted++; reject(new DOMException("Cancelled","AbortError"));
    },{once:true}));
  });
  const resource=useCollabGraph({clock:time.clock});
  resource.setScope(scope("a"));time.tick();assert.equal(active,7);
  for(let i=0;i<3;i++) {
    time.tick(GRAPH_REFRESH_DEADLINE_MS);await settled();
    assert.equal(active,0); assert.ok(resource.error.value); assert.equal(resource.lastSuccessAt.value,null);
    resource.load();time.tick();assert.equal(active,7);
  }
  resource.setScope(scope("b",2));await settled();assert.equal(active,0);
  time.tick();assert.equal(active,7);
  resource.setVisible(false);await settled();assert.equal(active,0);resource.load();time.tick();assert.equal(active,0);
  resource.setVisible(true);time.tick();assert.equal(active,7);
  resource.disconnect();await settled();assert.equal(active,0);
  // Disconnect reschedules only when no accepted graph / no error; explicitly reconnect.
  resource.reconnect();time.tick();assert.equal(active,7);
  resource.setScope(null);await settled();assert.equal(active,0);
  resource.setScope(scope("a",3));time.tick();assert.equal(active,7);
  resource.dispose();await settled();assert.equal(active,0);
  assert.equal(aborted,started);assert.equal(max,7);assert.ok(seen.every(signal=>signal.aborted));
});

test("group stage GETs share primary AbortSignal; one rejection or hidden page cancels all siblings and forbids fan-out", async t => {
  const time=fakeClock(), calls:{path:string;signal:AbortSignal}[]=[];
  let rejectOne:(error:Error)=>void=()=>{},active=0,aborted=0;
  t.mock.method(globalThis,"fetch", (input:unknown, init?:RequestInit)=>{
    assert.ok(init?.signal instanceof AbortSignal);assert.equal(init.method,"GET");
    const signal=init.signal,path=String(input);calls.push({path,signal});
    const ok=(value:unknown)=>Promise.resolve(new Response(JSON.stringify(value)));
    if(path.endsWith("/groups"))return ok({groups:["g1","g2"].map(id=>({id,projectId:"a",archivedAt:null}))});
    if(path.endsWith("/org"))return ok({nodes:[],roles:[]});
    if(path.endsWith("/members"))return ok({members:[]});
    if(path.endsWith("/member-statuses"))return ok({memberStatuses:[]});
    if(path.endsWith("/tasks"))return ok({tasks:[]});
    if(path.endsWith("/runtimes"))return ok({runtimes:[]});
    if(path.includes("/api/projects?"))return ok({projects:[{id:"a",manager:null}]});
    if(path==="/api/groups/g1/participants")return ok({participants:[]});
    active++;
    return new Promise<Response>((_resolve,reject)=>{
      let finished=false;function finish(error:Error){if(finished)return;finished=true;active--;reject(error)}
      signal.addEventListener("abort",()=>{if(!finished){aborted++;finish(new DOMException("Cancelled","AbortError"))}},{once:true});
      if(path==="/api/groups/g1/messages")rejectOne=finish;
    });
  });
  const resource=useCollabGraph({clock:time.clock});
  try{
    resource.setScope(scope("a"));time.tick();await settled();
    assert.equal(active,2);assert.equal(new Set(calls.map(c=>c.signal)).size,1);
    rejectOne(Error("fixture rejection"));await settled();assert.equal(active,0);assert.equal(aborted,1);assert.ok(resource.error.value);
    assert.ok(calls.some(c=>c.path==="/api/groups/g1/messages"));
    assert.ok(calls.every(c=>c.path!=="/api/groups/g2/messages"));
    resource.load();time.tick();await settled();assert.equal(active,2);
    resource.setVisible(false);await settled();assert.equal(active,0);assert.equal(aborted,3);
    assert.ok(calls.every(c=>c.signal.aborted && c.path!=="/api/groups/g2/messages"));
  } finally{resource.dispose();}
});

test("Home snapshot uses silent canvas mode, current-socket checks and no raw payload display", async () => {
  const home = await readFile(new URL("../src/web/src/views/HomeView.vue", import.meta.url),"utf8");
  const canvas = await readFile(new URL("../src/web/src/components/CollabGraphCanvas.vue", import.meta.url),"utf8");
  assert.match(home, /:snapshot-only="true"/); assert.match(canvas,/!props\.snapshotOnly && presentation\.value\.animate/);
  assert.match(home,/current === socket && graphScopeKey\.value === key/);
  assert.match(home,/if \(active\(\)\) graphResource\.hint\(event\.data\)/);
  assert.doesNotMatch(home,/lastEvent|String\(event\.data\)|刚刚更新/);
  assert.match(home,/关系快照不可读/);assert.match(home,/提示连接未就绪/);assert.match(home,/graphLastSuccessAt/);
  assert.match(home,/removeEventListener\("visibilitychange", onGraphVisibility\)/);
});
