#!/usr/bin/env node
// test-cache-warm-patch.mjs - the compiled patch patches/windows/add_cache_warm: two anchors
// (the session-manager register function, the cycle-close helper), idempotency, and that the glue
// arms a poke on a healthy turn end and stays inert while the switch is off.
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdtempSync, rmSync, accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import * as fsMod from "node:fs";
import * as pathMod from "node:path";
import * as osMod from "node:os";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const binary = join(ROOT, "patches/windows/add_cache_warm");
accessSync(binary + (process.platform === "win32" ? ".exe" : ""), constants.X_OK);

const HEADER = "function Ti(e,{health:n,unhealthyReason:r,errorMessage:i,errorCategory:a,apiErrorKind:o,httpStatus:s,noResponseCategory:c,rewindTargetMissReason:u,resultSubtype:d,cliStderrTail:f,appQuitTrigger:p,atQuit:m,usage:h,cliTimings:g,remoteTurnContinues:_=!1,turnCompleted:v=!1,automated:y=!1,noTurnRan:b=!1}){";
// 18.57950 shape: the manager goes into a store (`Dos.set(e)`), no `VAR=E;` statement.
const REGISTER = 'var hb,Dos={set(e){hb=e}},Sos=()=>{},qzn=()=>{},j={error(){}};const o5t={_registerClaudeCodeSessionManager:()=>c5t};' +
  'function c5t(e){Sos(),qzn(e),Dos.set(e)}';
const fixture = REGISTER + HEADER + 'let x=e.pendingCycle;return "orig:"+(x?x.userMessageUuid:"none")}';

const dir = mkdtempSync(join(tmpdir(), "cache-warm-patch-"));
const run = text => {
  const target = join(dir, "bundle.js"); writeFileSync(target, text);
  const result = spawnSync(binary, [target], { encoding: "utf8" });
  return { ...result, text: readFileSync(target, "utf8") };
};
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function load(text, extra = {}) {
  const timers = [], seedTimers = [], diag = [], sent = [], logs = [];
  const sandbox = {
    // The one-off 5 s transcript seeding is kept apart from the warmer's own timers.
    setTimeout: (fn, ms) => { const t = { fn, ms, unref() {} }; (ms === 5000 || ms === 3000 ? seedTimers : timers).push(t); return t; },
    clearTimeout: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    require: id => {
      if (id === "node:crypto") return { randomUUID: () => "uuid-1" };
      const mods = extra.modules || { "node:fs": fsMod, "node:path": pathMod, "node:os": osMod, electron: { app: { getPath: () => osMod.tmpdir() } } };
      assert.ok(id in mods, "unexpected require " + id); return mods[id];
    },
    Date, Promise, Buffer, globalThis: undefined, process: { env: {} }, ...extra.sandbox,
  };
  sandbox.globalThis = sandbox; sandbox.__cdbDiag = line => diag.push(line);
  vm.runInNewContext(text, sandbox);
  const manager = {
    async getSession() { return manager.view; }, view: { isArchived: false, isRunning: false, turnRunning: false },
    async sendMessage(...args) { sent.push(args); return { delivered: true }; },
  };
  return { sandbox, timers, seedTimers, diag, sent, manager, logs };
}
const usage = { input_tokens: 2, cache_read_input_tokens: 100000, cache_creation_input_tokens: 500,
  cache_creation: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 } };
const healthy = { health: "healthy", turnCompleted: true, usage };

test("applies, is idempotent, and reports already present", () => {
  const first = run(fixture); assert.equal(first.status, 0, first.stderr);
  assert.match(first.text, /function c5t\(e\)\{try\{/); assert.match(first.text, /__cdbCacheWarm/);
  const catches = [...first.text.matchAll(/catch\((__cdbCw\w+)\)/g)].map(m => m[1]);
  assert.equal(catches.length, 4); assert.equal(new Set(catches).size, 4, "the build's check rejects one injected name used in two chunk parts");
  const second = run(first.text); assert.equal(second.status, 0, second.stderr);
  assert.equal(second.text, first.text); assert.match(second.stdout, /already present/);
});
test("another patch injected before our install: a re-run still sees it and adds nothing", () => {
  const first = run(fixture);
  const moved = first.text.replace("{try{globalThis.__cdbCacheWarm?.stopAll()", "{try{globalThis.__other=1}catch(_){}try{globalThis.__cdbCacheWarm?.stopAll()");
  assert.notEqual(moved, first.text);
  const again = run(moved);
  assert.equal(again.status, 0, again.stderr); assert.equal(again.text, moved); assert.match(again.stdout, /already present/);
});
test("a missing anchor exits 1 and leaves no half patch", () => {
  assert.notEqual(run(fixture.replace(HEADER, "function Ti(e,t){")).status, 0);
  assert.notEqual(run(fixture.replace("_registerClaudeCodeSessionManager", "_other")).status, 0);
});
test("a duplicated anchor exits 1", () => {
  assert.notEqual(run(fixture + HEADER + "return 1}").status, 0);
});
test("switch off (no config): the original behaviour, no timer, nothing sent", async () => {
  const w = load(run(fixture).text);
  w.sandbox.c5t(w.manager);
  assert.ok(w.diag.includes("[cache-warm] installed"), "the startup line the Windows smoke test waits for");
  const out = w.sandbox.Ti({ sessionId: "s", pendingCycle: { userMessageUuid: "u1" } }, healthy);
  assert.equal(out, "orig:u1"); assert.equal(w.timers.length, 0); assert.equal(w.sent.length, 0);
});
test("switch on: a healthy turn arms a timer; firing it sends the poke with the cache-warm initiator", async () => {
  // A frozen clock: the delay is the expiry minus a second read of the clock, so on the real one
  // a millisecond ticking between the two reads (a slow arm64 runner) made it 1 ms short.
  const w = load(run(fixture).text, { sandbox: { Date: { now: () => 1_000_000 } } });
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager);
  assert.equal(w.sandbox.Ti({ sessionId: "s", pendingCycle: { userMessageUuid: "u1" } }, healthy), "orig:u1");
  assert.equal(w.timers.length, 1); assert.equal(w.timers[0].ms, 3_600_000 - 300_000);
  w.timers[0].fn(); await new Promise(r => setImmediate(r));
  assert.equal(w.sent.length, 1);
  const [id, text, images, options] = w.sent[0];
  assert.equal(id, "s"); assert.match(text, /cache keep-alive/); assert.equal(images, undefined);
  assert.equal(JSON.stringify(options), JSON.stringify({ origin: { kind: "auto-continuation" }, initiator: "cache-warm", messageUuid: "uuid-1" })); // JSON: the sandbox objects come from another realm
});
test("a healthy result with no pending cycle arms nothing (upstream returns early there)", () => {
  const w = load(run(fixture).text);
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager);
  assert.equal(w.sandbox.Ti({ sessionId: "s" }, healthy), "orig:none"); assert.equal(w.timers.length, 0);
});
test("a poke's own turn (the cycle carries the poke's messageUuid) does not reset the caps", async () => {
  let clock = 1_000_000;
  const w = load(run(fixture).text, { sandbox: { Date: { now: () => clock } } });
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 0 });
  w.sandbox.c5t(w.manager);
  w.sandbox.Ti({ sessionId: "s", pendingCycle: { userMessageUuid: "real" } }, healthy);
  for (let i = 0; i < 6 && w.timers.length; i++) {
    const t = w.timers.shift(); clock += t.ms; t.fn(); await new Promise(r => setImmediate(r));
    if (w.sent.length > i) w.sandbox.Ti({ sessionId: "s", pendingCycle: { userMessageUuid: "uuid-1" } }, healthy);
  }
  assert.equal(w.sent.length, 3, "55, 110 and 165 minutes pass; 220 minutes is past the 3 h cap");
  assert.equal(w.timers.length, 0);
});
test("an unhealthy or non-final turn arms nothing", () => {
  const w = load(run(fixture).text);
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager);
  w.sandbox.Ti({ sessionId: "s", pendingCycle: {} }, { ...healthy, health: "unhealthy" });
  w.sandbox.Ti({ sessionId: "s", pendingCycle: {} }, { ...healthy, turnCompleted: false });
  assert.equal(w.timers.length, 0);
});
test("a busy or archived session is not poked", async () => {
  for (const [view, reason] of [[{ isRunning: true }, "busy"], [{ turnRunning: true }, "busy"], [{ isArchived: true }, "gone"], [undefined, "gone"]]) {
    const w = load(run(fixture).text);
    w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
    w.sandbox.c5t(w.manager); w.manager.view = view;
    w.sandbox.Ti({ sessionId: "s", pendingCycle: {} }, healthy);
    w.timers[0].fn(); await new Promise(r => setImmediate(r));
    assert.equal(w.sent.length, 0);
    assert.ok(w.diag.some(l => l.includes(`skip(${reason})`)), JSON.stringify(w.diag));
  }
});
test("a throwing config cannot break the turn end", () => {
  const w = load(run(fixture).text);
  w.sandbox.__cdbCacheWarmConfig = () => { throw new Error("boom"); };
  w.sandbox.c5t(w.manager);
  assert.equal(w.sandbox.Ti({ sessionId: "s", pendingCycle: { userMessageUuid: "u1" } }, healthy), "orig:u1");
  assert.ok(w.diag.some(l => /^\[cache-warm\] .*boom/.test(l)), JSON.stringify(w.diag));
});

test("seeding: 5 s after install, a session's transcript tail restores its cache expiry", async () => {
  const base = mkdtempSync(join(tmpdir(), "cache-warm-seed-")), now = Date.now();
  const userData = join(base, "ud"), config = join(base, "cfg"), cwd = "C:\\work\\my.proj";
  const dirIn = join(userData, "claude-code-sessions", "a", "b"), slug = join(config, "projects", "C--work-my-proj");
  fsMod.mkdirSync(dirIn, { recursive: true }); fsMod.mkdirSync(slug, { recursive: true });
  const rec = (id, cli, extra = {}) => writeFileSync(join(dirIn, id + ".json"), JSON.stringify({ sessionId: id, cliSessionId: cli, cwd, isArchived: false, ...extra }));
  rec("local_live", "cli-live"); rec("local_arch", "cli-arch", { isArchived: true }); rec("local_none", "cli-none");
  const line = (o) => JSON.stringify(o) + "\n";
  const asst = (min, u, extra = {}) => line({ type: "assistant", timestamp: new Date(now - min * 60000).toISOString(), message: { usage: u }, ...extra });
  const apiReq = (min) => line({ type: "api-request", timestamp: new Date(now - min * 60000).toISOString(), id: "a" + min });
  const sub = { input_tokens: 1, cache_read_input_tokens: 9, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1 } };
  writeFileSync(join(slug, "cli-live.jsonl"), "x".repeat(2000000) + "\n" + asst(40, usage, { requestId: "r1" }) + apiReq(25.5) + asst(25.2, usage, { requestId: "r2" }) + asst(25, usage, { requestId: "r2" }) +
    asst(1, sub, { isSidechain: true }) + line({ type: "user", timestamp: new Date(now).toISOString() }));
  writeFileSync(join(slug, "cli-arch.jsonl"), asst(5, usage));
  const w = load(run(fixture).text, {
    sandbox: { Date: { now: () => now, parse: Date.parse }, process: { env: { CLAUDE_CONFIG_DIR: config } } },
    modules: { "node:fs": fsMod, "node:path": pathMod, "node:os": osMod, electron: { app: { getPath: () => userData } } },
  });
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager);
  assert.equal(w.seedTimers.length, 1); assert.equal(w.seedTimers[0].ms, 5000);
  w.seedTimers[0].fn();
  const snap = w.sandbox.__cdbCacheWarm.snapshot();
  assert.deepEqual(Object.keys(snap), ["local_live"], JSON.stringify([snap, w.diag]));
  assert.equal(snap.local_live.ttl, "1h");
  assert.equal(snap.local_live.expiresAt, now - 25.5 * 60000 + 3600000, "the last main-thread call's REQUEST START + 1 h; the sidechain line is ignored");
  assert.equal(snap.local_live.context, 100502);
  assert.ok(w.diag.includes("[cache-warm] seeded 1"), JSON.stringify(w.diag));
  assert.ok(w.timers.length === 1, "armed one poke timer for the live cache");
  rmSync(base, { recursive: true, force: true });
});
test("a live turn is corrected to its request start by the transcript a moment later", () => {
  const base = mkdtempSync(join(tmpdir(), "cache-warm-refine-")), now = Date.now();
  const userData = join(base, "ud"), config = join(base, "cfg"), cwd = "C:\\work\\p";
  const dirIn = join(userData, "claude-code-sessions", "a", "b"), slug = join(config, "projects", "C--work-p");
  fsMod.mkdirSync(dirIn, { recursive: true }); fsMod.mkdirSync(slug, { recursive: true });
  writeFileSync(join(dirIn, "local_live.json"), JSON.stringify({ sessionId: "local_live", cliSessionId: "cli-live", cwd, isArchived: false }));
  const at = (sec) => new Date(now - sec * 1000).toISOString();
  const jl = (o) => JSON.stringify(o) + "\n";
  writeFileSync(join(slug, "cli-live.jsonl"), jl({ type: "api-request", timestamp: at(45), id: "a" }) +
    jl({ type: "assistant", timestamp: at(1), requestId: "r", message: { usage } }));
  const w = load(run(fixture).text, {
    sandbox: { Date: { now: () => now, parse: Date.parse }, process: { env: { CLAUDE_CONFIG_DIR: config } } },
    modules: { "node:fs": fsMod, "node:path": pathMod, "node:os": osMod, electron: { app: { getPath: () => userData } } },
  });
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager);
  w.sandbox.Ti({ sessionId: "local_live", pendingCycle: {} }, healthy);
  assert.equal(w.sandbox.__cdbCacheWarm.snapshot().local_live.expiresAt, now + 3600000, "first: counted from the turn end");
  const refine = w.seedTimers.find(t => t.ms === 3000); assert.ok(refine, "a correction is scheduled");
  refine.fn();
  assert.equal(w.sandbox.__cdbCacheWarm.snapshot().local_live.expiresAt, now - 45000 + 3600000, "then from the request start");
  rmSync(base, { recursive: true, force: true });
});
test("seeding: a broken session folder is contained (seeded 0, nothing thrown)", () => {
  const w = load(run(fixture).text, {
    modules: { "node:fs": fsMod, "node:path": pathMod, "node:os": osMod, electron: { app: { getPath: () => { throw new Error("nope"); } } } },
  });
  w.sandbox.__cdbCacheWarmConfig = () => ({ enabled: true, hours: 3, rewrites: 1 });
  w.sandbox.c5t(w.manager); w.seedTimers[0].fn();
  assert.ok(w.diag.includes("[cache-warm] seeded 0"), JSON.stringify(w.diag));
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log("ok   " + name); }
  catch (error) { failed++; console.log("FAIL " + name + "\n     " + String(error.message).split("\n")[0]); }
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
process.exit(failed ? 1 : 0);
