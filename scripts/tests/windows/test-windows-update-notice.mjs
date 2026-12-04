#!/usr/bin/env node
/*
 * test-windows-update-notice.mjs - js/windows_update_notice_main.js, the
 * Windows build's "a newer build is out" notice
 * (patches/windows/add_windows_update_notice.nim).
 *
 * Runs the real module with electron shimmed (app.whenReady, getVersion,
 * net.fetch answering a canned GitHub release list, dialog, shell) and
 * process.platform "win32", in a temporary userData. Timers are captured with
 * their callbacks and run by hand: the startup timer is fired once to prove the
 * path the app takes, the other checks call globalThis.__cdbWinUpdate.check().
 */
import { readFileSync, mkdtempSync, existsSync, rmSync, writeFileSync, mkdirSync, symlinkSync, readlinkSync, realpathSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import Module from "node:module";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SRC = readFileSync(join(ROOT, "js/windows_update_notice_main.js"), "utf8");
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log("  ok   " + n); }
  else { fail++; console.log("  FAIL " + n); } };

const PAGE = "https://github.com/Romboter/claude-desktop-extra/releases/tag/";
const rel = (tag, extra) => Object.assign({ tag_name: tag, html_url: PAGE + tag, draft: false, prerelease: false }, extra || {});

class FakeMenu {
  constructor(items) { this.items = items || []; }
  insert(i, item) { this.items.splice(i, 0, item); }
  append(item) { this.items.push(item); }
  getMenuItemById(id) {
    for (const i of this.items) {
      if (i.id === id) return i;
      const f = i.submenu && i.submenu.getMenuItemById(id);
      if (f) return f;
    }
    return null;
  }
}
class FakeMenuItem {
  constructor(o) { Object.assign(this, o); }
}

// One module instance. `answer` is what net.fetch resolves with (or an Error
// to reject); `response` is the dialog button chosen.
function load(opts) {
  const o = Object.assign({ platform: "win32", version: "4.4212.0", env: {}, response: 0 }, opts);
  const calls = { fetch: [], dialog: [], opened: [], logs: [], timeouts: [], intervals: [] };
  let answer = o.answer;
  calls.exits = []; calls.released = 0; calls.spawns = []; calls.menuSets = [];
  const cp = {
    spawn: (exe, args, opts) => {
      calls.spawns.push({ exe, args, opts });
      const ev = new EventEmitter();
      ev.unref = () => {};
      setImmediate(() => ev.emit("spawn"));
      return ev;
    },
    // A stand-in for Windows' tar.exe: app.zip unpacks to a build, the release zip to <name>\app.zip.
    execFile: (exe, args, _opts, cb) => {
      const zip = args[1], dest = args[3];
      mkdirSync(dest, { recursive: true });
      if (zip.endsWith("app.zip")) writeFileSync(join(dest, "claude.exe"), "exe");
      else { mkdirSync(join(dest, "bundle"), { recursive: true }); writeFileSync(join(dest, "bundle", "app.zip"), "inner"); }
      setImmediate(() => cb(null));
    }
  };
  const electron = {
    app: {
      whenReady: () => Promise.resolve(),
      getVersion: () => o.version,
      getPath: (n) => (n === "userData" ? o.userData : undefined),
      exit: (c) => calls.exits.push(c),
      releaseSingleInstanceLock: () => { calls.released++; }
    },
    Menu: {
      setApplicationMenu: (m) => { calls.menuSets.push(m); },
      getApplicationMenu: () => o.menu || null
    },
    MenuItem: FakeMenuItem,
    BrowserWindow: { getAllWindows: () => o.windows || [] },
    net: {
      fetch: (url, init) => {
        calls.fetch.push({ url, init });
        if (answer instanceof Error) return Promise.reject(answer);
        if (typeof answer === "function") return Promise.resolve(answer(url));
        return Promise.resolve(answer);
      }
    },
    dialog: { showMessageBox: (box) => { calls.dialog.push(box); return Promise.resolve({ response: o.response }); } },
    shell: { openExternal: (url) => { calls.opened.push(url); return Promise.resolve(); } }
  };
  const sandbox = {
    require: (m) => (m === "electron" ? electron : m === "child_process" ? cp : Module.createRequire(import.meta.url)(m)),
    process: { platform: o.platform, env: o.env, resourcesPath: o.resourcesPath, execPath: o.execPath,
      argv: o.argv || ["claude.exe"], arch: o.arch || "x64" },
    console, JSON, String, Number, Array, Promise, Error, AbortController,
    setTimeout: (fn, ms) => { calls.timeouts.push({ fn, ms }); return { unref() {} }; },
    clearTimeout: () => {},
    setInterval: (fn, ms) => { calls.intervals.push({ fn, ms }); return { unref() {} }; },
    __cdbDiag: (m) => calls.logs.push(String(m))
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC, vm.createContext(sandbox));
  return {
    calls, g: sandbox, electron,
    setAnswer: (a) => { answer = a; },
    check: () => sandbox.__cdbWinUpdate.check()
  };
}
const releases = (list) => ({ ok: true, status: 200, json: () => Promise.resolve(list) });
const tick = () => new Promise((r) => setImmediate(r));
const freshUserData = () => mkdtempSync(join(tmpdir(), "cdb-winupd-"));

// --- inert off Windows ----------------------------------------------------------
for (const platform of ["linux", "darwin"]) {
  const m = load({ platform, userData: freshUserData() });
  await tick();
  ok(m.g.__cdbWinUpdate === undefined && m.calls.timeouts.length === 0 && m.calls.logs.length === 0,
     platform + ": the module does nothing");
}

// --- armed once the app is ready --------------------------------------------------
{
  const m = load({ userData: freshUserData(), answer: releases([]) });
  await tick();
  ok(m.calls.logs.some((l) => l.startsWith("[win-update] armed")), "logs the armed line the smoke test waits for");
  ok(m.calls.timeouts.some((t) => t.ms === 60000), "first check 60 s after ready");
  ok(m.calls.fetch.length === 0, "nothing fetched at startup itself");
}

// --- the path the app takes: the startup timer, then the 12 h interval ---------------
{
  const m = load({ userData: freshUserData(), answer: releases([rel("windows-v4.5100.2")]) });
  await tick();
  m.calls.timeouts.find((t) => t.ms === 60000).fn();
  await tick(); await tick();
  ok(m.calls.fetch.length === 1 && m.calls.dialog.length === 1, "the startup timer runs a check (one fetch, the dialog)");
  const every = m.calls.intervals.find((t) => t.ms === 12 * 60 * 60 * 1000);
  ok(!!every, "and starts the 12 h interval");
  m.setAnswer(releases([rel("windows-v4.5100.2"), rel("windows-v4.6000.0")]));
  every.fn();
  await tick(); await tick();
  ok(m.calls.fetch.length === 2 && m.calls.dialog.length === 2 && m.calls.dialog[1].message.includes("4.6000.0"),
     "the interval runs the next check");
}

// --- overlapping checks, and the fetch timeout ---------------------------------------------
{
  const m = load({ userData: freshUserData(), answer: releases([]) });
  await tick();
  const a = m.check(), b = m.check();
  await Promise.all([a, b]);
  ok(m.calls.fetch.length === 1, "a check started while one runs does not fetch again");
  const init = m.calls.fetch[0].init;
  const abort = m.calls.timeouts.find((t) => t.ms === 15000);
  ok(init && init.signal && init.signal.aborted === false && !!abort, "the fetch carries a signal and a 15 s timeout");
  abort.fn();
  ok(init.signal.aborted === true, "the timeout aborts the fetch");
}

// --- the page opened is built from the tag, never the API's html_url ---------------------------
{
  const evil = "https://github.com/Romboter/claude-desktop-extra/releases/../../../evil/repo/releases/download/v1/setup.exe";
  const m = load({ userData: freshUserData(), answer: releases([rel("windows-v5.0.0", { html_url: evil })]) });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 1 && m.calls.opened.length === 1 && m.calls.opened[0] === PAGE + "windows-v5.0.0",
     "a forged html_url is ignored: the release page is built from the tag");
}

// --- CDB_UPDATE_NOTICE=0 ----------------------------------------------------------------
{
  const m = load({ userData: freshUserData(), env: { CDB_UPDATE_NOTICE: "0" } });
  await tick();
  ok(m.calls.logs.some((l) => l.includes("off (CDB_UPDATE_NOTICE=0)")) && m.calls.timeouts.length === 0,
     "CDB_UPDATE_NOTICE=0: off, no check scheduled");
}

// --- a newer build: one dialog, the release page on "Open download page" -------------
{
  const ud = freshUserData();
  const list = [rel("windows-v4.4212.0"), rel("windows-v4.5100.2"), rel("v4.5100.2"), rel("windows-v4.900.0")];
  const m = load({ userData: ud, answer: releases(list) });
  await tick();
  await m.check();
  ok(m.calls.fetch.length === 1 && m.calls.fetch[0].url === "https://api.github.com/repos/Romboter/claude-desktop-extra/releases?per_page=30",
     "reads this fork's release list");
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].message.includes("4.5100.2") && m.calls.dialog[0].detail.includes("4.4212.0"),
     "newer windows-v release: one dialog naming the new and the installed version");
  ok(m.calls.opened.length === 1 && m.calls.opened[0] === PAGE + "windows-v4.5100.2",
     "Open download page opens that release's page");
  ok(existsSync(join(ud, "claude-desktop-extra-update.json")) &&
     JSON.parse(readFileSync(join(ud, "claude-desktop-extra-update.json"), "utf8")).notified === "4.5100.2",
     "the notified version is recorded in userData");
  await m.check();
  ok(m.calls.dialog.length === 1, "the next check does not ask again for the same version");
  const again = load({ userData: ud, answer: releases(list) });
  await tick();
  await again.check();
  ok(again.calls.dialog.length === 0, "a restart does not ask again for the same version either");
  again.setAnswer(releases(list.concat([rel("windows-v4.6000.0")])));
  await again.check();
  ok(again.calls.dialog.length === 1 && again.calls.dialog[0].message.includes("4.6000.0"),
     "a later version asks again");
  rmSync(ud, { recursive: true, force: true });
}

// --- versions compare as numbers, not strings -------------------------------------------
{
  const m = load({ version: "4.999.0", userData: freshUserData(), answer: releases([rel("windows-v4.1000.0")]) });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 1, "4.1000.0 is newer than 4.999.0");
}

// --- revisions: windows-v<version>-rN is the Nth build of a version ---------------------------
{
  const resDir = (rev) => { const d = freshUserData(); if (rev) writeFileSync(join(d, "cde-revision.txt"), String(rev)); return d; };
  const run = async (rev, tags) => {
    const m = load({ version: "4.4212.0", resourcesPath: resDir(rev), userData: freshUserData(), answer: releases(tags.map((t) => rel(t))) });
    await tick();
    await m.check();
    return m;
  };
  let m = await run(0, ["windows-v4.4212.0", "windows-v4.4212.0-r2"]);
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].message.includes("4.4212.0-r2") &&
     m.calls.dialog[0].detail.includes("You have 4.4212.0."), "no revision file = revision 1: -r2 of the same version is newer");
  m = await run(1, ["windows-v4.4212.0", "windows-v4.4212.0-r2", "windows-v4.4212.0-r10"]);
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].message.includes("4.4212.0-r10"), "revisions compare as numbers (r10 above r2)");
  m = await run(2, ["windows-v4.4212.0", "windows-v4.4212.0-r2"]);
  ok(m.calls.dialog.length === 0, "installed revision 2 is up to date with -r2");
  m = await run(2, ["windows-v4.4212.0-r3"]);
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].detail.includes("You have 4.4212.0-r2."), "installed revision 2: -r3 is newer");
  m = await run("junk", ["windows-v4.4212.0"]);
  ok(m.calls.dialog.length === 0, "an unreadable revision file counts as revision 1");
  m = await run(3, ["windows-v4.4300.0"]);
  ok(m.calls.dialog.length === 1, "a newer version beats any revision of the installed one");
}

// --- nothing to say ---------------------------------------------------------------------------
for (const [label, list] of [
  ["same version", [rel("windows-v4.4212.0")]],
  ["older version", [rel("windows-v4.29.0")]],
  ["only drafts and prereleases are newer", [rel("windows-v4.4212.0"), rel("windows-v5.0.0", { draft: true }), rel("windows-v5.1.0", { prerelease: true })]],
  ["only Linux tags are newer", [rel("v5.0.0"), rel("v5.0.0-2")]],
  ["a tag that only looks like ours", [rel("windows-v5.0.0/../../x"), rel("windows-v5.0"), rel("xwindows-v5.0.0")]],
  ["an empty list", []],
  ["not a list", { message: "Not Found" }]
]) {
  const m = load({ userData: freshUserData(), answer: releases(list) });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 0 && m.calls.opened.length === 0, label + ": no dialog");
}

// --- "Later" ---------------------------------------------------------------------------------------
{
  const ud = freshUserData();
  const m = load({ userData: ud, response: 1, answer: releases([rel("windows-v4.5100.2")]) });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 1 && m.calls.opened.length === 0, "Later: nothing opened");
  await m.check();
  ok(m.calls.dialog.length === 1, "Later: not asked again for that version");
}

// --- failures are logged and the next check still runs ------------------------------------------
{
  const m = load({ userData: freshUserData(), answer: { ok: false, status: 403, json: () => Promise.resolve({}) } });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 0 && m.calls.logs.some((l) => l.includes("check failed: HTTP 403")), "HTTP 403: logged, no dialog");
  m.setAnswer(new Error("getaddrinfo ENOTFOUND api.github.com"));
  await m.check();
  ok(m.calls.fetch.length === 2 && m.calls.logs.some((l) => l.includes("ENOTFOUND")), "network error: logged, and the check ran again");
  m.setAnswer(releases([rel("windows-v4.5100.2")]));
  await m.check();
  ok(m.calls.dialog.length === 1, "after failures a later check still works");
}

// --- an installed version that is not X.Y.Z -------------------------------------------------------
{
  const m = load({ version: "4.4212.0-beta", userData: freshUserData(), answer: releases([rel("windows-v9.0.0")]) });
  await tick();
  await m.check();
  ok(m.calls.dialog.length === 0 && m.calls.logs.some((l) => l.includes("not X.Y.Z")), "unparsable installed version: no dialog, logged");
}

// === in-app update: stage, switch, clean up ===============================================
// An install under a temp folder: <root>\v\old, with <root>\app a junction to it
// (a symlink off Windows, which lstat reports the same way).
const ZIP_BYTES = Buffer.from("pretend release zip");
const sha = (b) => createHash("sha256").update(b).digest("hex");
function install() {
  const root = mkdtempSync(join(tmpdir(), "cdb-winupd-root-"));
  mkdirSync(join(root, "v", "old"), { recursive: true });
  writeFileSync(join(root, "v", "old", "claude.exe"), "old");
  symlinkSync(join(root, "v", "old"), join(root, "app"), "junction");
  return { root, execPath: join(root, "app", "claude.exe"), target: () => realpathSync(join(root, "app")) };
}
const TAG = "windows-v4.6000.0";
const ZIP = "claude-desktop-extra-4.6000.0-windows-x64.zip";
function release(tag, assets) {
  const name = tag.slice("windows-v".length).replace(/-r\d+$/, ""); // revisions reuse the version's asset name
  const list = assets || [`claude-desktop-extra-${name}-windows-x64.zip`, `claude-desktop-extra-${name}-windows-x64.zip.sha256`];
  return rel(tag, { assets: list.map((n) => ({ name: n })) });
}
// net.fetch answers: the release list, the .sha256 text, the zip as a stream.
function server(opts) {
  const o = Object.assign({ list: [release(TAG)], hash: sha(ZIP_BYTES) }, opts);
  const seen = [];
  const fn = (url) => {
    seen.push(url);
    if (url.includes("api.github.com") || url.endsWith("/releases")) return releases(o.list);
    if (url.endsWith(".sha256")) return { ok: true, status: 200, text: () => Promise.resolve(o.hash + "  " + ZIP + "\n") };
    return { ok: true, status: 200, body: new ReadableStream({ start(c) { c.enqueue(ZIP_BYTES); c.close(); } }) };
  };
  fn.seen = seen;
  return fn;
}
const stagedJson = (root) => { try { return JSON.parse(readFileSync(join(root, "update", "staged.json"), "utf8")); } catch (e) { return null; } };

// a revision (-rN) tag finds the version's zip: the asset name carries no -rN
{
  const I = install(), srv = server({ list: [release(TAG + "-r2")] });
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, response: 1 });
  await tick();
  await m.check();
  const st = stagedJson(I.root);
  ok(st && st.tag === TAG + "-r2" && st.dir === "4.6000.0-r2", "a -r2 release stages from the version's zip (no -r2 in the asset name)");
  ok(srv.seen.includes("https://github.com/Romboter/claude-desktop-extra/releases/download/" + TAG + "-r2/" + ZIP), "downloads from the -r2 tag with the plain zip name");
}

// a newer build is downloaded, verified, unpacked and staged; Later changes nothing
{
  const I = install(), srv = server();
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, response: 1 });
  await tick();
  await m.check();
  const base = "https://github.com/Romboter/claude-desktop-extra/releases/download/" + TAG + "/" + ZIP;
  ok(srv.seen.includes(base) && srv.seen.includes(base + ".sha256"), "downloads this architecture's zip and its .sha256 from the tag's release");
  const st = stagedJson(I.root);
  ok(st && st.tag === TAG && st.dir === "4.6000.0", "staged.json names the tag and the build folder");
  ok(existsSync(join(I.root, "v", "4.6000.0", "claude.exe")), "the build is unpacked beside the current one");
  ok(!existsSync(join(I.root, "update", "tmp")) && !existsSync(join(I.root, "v", "4.6000.0.partial")), "the download and the partial folder are gone");
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].message.includes("ready to install") && m.calls.dialog[0].buttons[0] === "Restart now",
     "one dialog: ready to install, Restart now / Later");
  ok(I.target().endsWith("old") && m.calls.spawns.length === 0 && m.calls.exits.length === 0, "Later: the running build is untouched, nothing started");

  // the next start applies it
  const m2 = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, argv: ["claude.exe", "--profile=work", "claude://x"], version: "4.5100.0" });
  await tick(); await tick();
  ok(I.target().endsWith("4.6000.0"), "next start: app now points at the staged build");
  ok(m2.calls.spawns.length === 1 && m2.calls.spawns[0].exe === join(I.root, "app", "claude.exe") &&
     m2.calls.spawns[0].args.join(" ") === "--profile=work claude://x" && m2.calls.spawns[0].opts.detached === true,
     "it starts app\\claude.exe again with the same arguments, detached");
  ok(m2.calls.released === 1 && m2.calls.exits.length === 1, "it lets go of the single-instance lock and exits");
  ok(stagedJson(I.root) === null, "staged.json is consumed");
  ok(m2.calls.timeouts.length === 0, "the exiting instance schedules nothing");

  // cleanup: the old build goes, the current one stays
  const m3 = load({ userData: freshUserData(), execPath: I.execPath, answer: releases([]), version: "4.6000.0" });
  await tick();
  m3.g.__cdbWinUpdate.cleanup();
  await new Promise((r) => setTimeout(r, 100));
  ok(!existsSync(join(I.root, "v", "old")) && existsSync(join(I.root, "v", "4.6000.0", "claude.exe")), "cleanup removes the old build, keeps the current one");
}

// Restart now switches at once
{
  const I = install();
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: server(), response: 0 });
  await tick();
  await m.check();
  await tick();
  ok(I.target().endsWith("4.6000.0") && m.calls.spawns.length === 1 && m.calls.exits.length === 1, "Restart now: switched, started, exited");
}

// a staged build that is not newer than the running one is dropped
{
  const I = install();
  mkdirSync(join(I.root, "v", "4.5100.0"), { recursive: true });
  writeFileSync(join(I.root, "v", "4.5100.0", "claude.exe"), "x");
  mkdirSync(join(I.root, "update"), { recursive: true });
  writeFileSync(join(I.root, "update", "staged.json"), JSON.stringify({ tag: "windows-v4.5100.0", dir: "4.5100.0" }));
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: releases([]), version: "4.5100.0" });
  await tick();
  ok(m.calls.spawns.length === 0 && stagedJson(I.root) === null && I.target().endsWith("old"), "same version staged: dropped, no restart");
}

// bad or tampered input stages nothing
{
  const I = install();
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: server({ hash: "0".repeat(64) }), response: 0 });
  await tick();
  await m.check();
  ok(stagedJson(I.root) === null && !existsSync(join(I.root, "v", "4.6000.0")) && !existsSync(join(I.root, "update", "tmp")),
     "wrong SHA-256: nothing staged, download removed");
  ok(m.calls.logs.some((l) => l.includes("SHA-256 mismatch")) && m.calls.dialog.length === 0 && I.target().endsWith("old"), "and it is logged, silently for the user");
  const m2 = load({ userData: freshUserData(), execPath: I.execPath, answer: server({ list: [release(TAG, ["something-else.zip"])] }) });
  await tick();
  await m2.check();
  ok(stagedJson(I.root) === null && m2.calls.logs.some((l) => l.includes("has no " + ZIP)), "a release without this architecture's zip and .sha256: nothing staged");
  const m3 = load({ userData: freshUserData(), execPath: I.execPath, arch: "arm64", answer: server() });
  await tick();
  await m3.check();
  ok(m3.calls.logs.some((l) => l.includes("windows-arm64.zip")), "arm64 looks for the arm64 zip");
  mkdirSync(join(I.root, "update"), { recursive: true });
  writeFileSync(join(I.root, "update", "staged.json"), JSON.stringify({ tag: "windows-v4.6000.0", dir: "..\\..\\evil" }));
  const m4 = load({ userData: freshUserData(), execPath: I.execPath, answer: releases([]), version: "4.5100.0" });
  await tick();
  ok(m4.calls.spawns.length === 0 && I.target().endsWith("old"), "a staged.json with a path in the folder name is ignored");
}

// off switch: no checks, no staged swap
{
  const I = install();
  const srv = server();
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, response: 1 });
  await tick(); await m.check();
  const m2 = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, version: "4.5100.0", env: { CDB_UPDATE_NOTICE: "0" } });
  await tick();
  ok(m2.calls.spawns.length === 0 && I.target().endsWith("old") && m2.calls.menuSets.length === 0, "CDB_UPDATE_NOTICE=0: staged build not applied");
}

// Help > Check for Updates...
{
  const about = new FakeMenuItem({ label: "About Claude" });
  const help = new FakeMenuItem({ label: "Help", role: "help", submenu: new FakeMenu([new FakeMenuItem({ label: "Learn more" }), about]) });
  const bar = new FakeMenu([new FakeMenuItem({ label: "File" }), help]);
  const m = load({ userData: freshUserData(), answer: releases([release("windows-v4.4212.0")]) });
  await tick();
  // upstream sets its menu after our module loaded: it goes through the hooked setter
  m.electron.Menu.setApplicationMenu(bar);
  const labels = help.submenu.items.map((i) => i.label);
  ok(labels.join("|") === "Learn more|Check for Updates…|About Claude", "the item sits just above About");
  ok(m.calls.menuSets[0] === bar, "the menu is still set");
  help.submenu.items[1].click();
  await tick(); await tick();
  ok(m.calls.dialog.length === 1 && m.calls.dialog[0].message.includes("up to date"), "the item runs a check that answers when there is nothing new");
  m.electron.Menu.setApplicationMenu(bar);
  ok(help.submenu.items.filter((i) => i.id === "cde-check-updates").length === 1, "setting the same menu twice adds the item once");

  // a menu that is already set when the app is ready
  const help2 = new FakeMenuItem({ label: "&Help", submenu: new FakeMenu([new FakeMenuItem({ label: "Docs" })]) });
  const bar2 = new FakeMenu([help2]);
  const m2 = load({ userData: freshUserData(), answer: releases([]), menu: bar2 });
  await tick();
  ok(help2.submenu.items.length === 3 && help2.submenu.items[2].label.startsWith("Check for Updates") && help2.submenu.items[1].type === "separator",
     "no About entry: separator and the item at the end of Help");
  ok(m2.calls.menuSets[0] === bar2, "the current menu is set again so it shows the item");

  // no Help menu: logged, nothing thrown
  const m3 = load({ userData: freshUserData(), answer: releases([]) });
  m3.electron.Menu.setApplicationMenu(new FakeMenu([new FakeMenuItem({ label: "File" })]));
  ok(m3.calls.menuSets.length === 1 && m3.calls.logs.some((l) => l.includes("no Help submenu")), "no Help menu: left alone, logged");

  // a manual check also says so when a check fails or the build is current
  const m4 = load({ userData: freshUserData(), answer: new Error("offline") });
  await tick();
  await m4.g.__cdbWinUpdate.check(true);
  ok(m4.calls.dialog.length === 1 && m4.calls.dialog[0].type === "error", "a failed manual check tells the user");
}

// CDB_UPDATE_TEST_URL: loopback http swaps GitHub for the test server, anything else is ignored
{
  const I = install(), srv = server();
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, response: 1, env: { CDB_UPDATE_TEST_URL: "http://127.0.0.1:8765/" } });
  await tick();
  await m.check();
  ok(srv.seen[0] === "http://127.0.0.1:8765/releases" && srv.seen.some((u) => u === "http://127.0.0.1:8765/download/" + TAG + "/" + ZIP),
     "test URL: the release list and the download come from the local server");
  ok(m.calls.logs.some((l) => l.includes("TEST SERVER")), "and the log says so");
  for (const bad of ["https://127.0.0.1:8765", "http://127.0.0.1.evil.example", "http://evil.example", "http://127.0.0.1:8765/x"]) {
    const s2 = server();
    const m2 = load({ userData: freshUserData(), answer: s2, env: { CDB_UPDATE_TEST_URL: bad } });
    await tick();
    await m2.check();
    ok(s2.seen[0].startsWith("https://api.github.com/"), "test URL " + bad + " is ignored");
  }
}

// === Windows only: another profile's window still runs the old build ===========================
// A copy of node.exe stands in for claude.exe, so the old build's exe is really
// running through the junction while the switch and the cleanup happen.
if (process.platform === "win32") {
  const { spawn } = await import("node:child_process");
  const { copyFileSync } = await import("node:fs");
  const I = install();
  copyFileSync(process.execPath, join(I.root, "v", "old", "claude.exe"));
  const other = spawn(join(I.root, "app", "claude.exe"), ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 800));
  try {
    const m = load({ userData: freshUserData(), execPath: I.execPath, answer: server(), response: 0 });
    await tick();
    await m.check();
    await tick();
    ok(I.target().endsWith("4.6000.0") && m.calls.spawns.length === 1, "windows: switched while the old build runs in another window");
    ok(other.exitCode === null && other.signalCode === null, "windows: the old build keeps running after app is repointed");
    // the next start of the new build: cleanup must leave the build that is still running
    const m2 = load({ userData: freshUserData(), execPath: I.execPath, answer: releases([]), version: "4.6000.0" });
    await tick();
    m2.g.__cdbWinUpdate.cleanup();
    await new Promise((r) => setTimeout(r, 300));
    ok(existsSync(join(I.root, "v", "old", "claude.exe")) && m2.calls.logs.some((l) => l.includes("build old is in use")),
       "windows: cleanup keeps the build another window still runs");
    other.kill();
    await new Promise((r) => other.once("exit", r));
    m2.g.__cdbWinUpdate.cleanup();
    await new Promise((r) => setTimeout(r, 500));
    ok(!existsSync(join(I.root, "v", "old")) && existsSync(join(I.root, "v", "4.6000.0", "claude.exe")),
       "windows: once that window is closed, cleanup removes the old build");
  } finally { other.kill(); }
}

// progress: taskbar fraction while downloading, indeterminate while unpacking, Help label
{
  const I = install();
  const bars = [];
  const win = { isDestroyed: () => false, setProgressBar: (f, o) => bars.push([f, o && o.mode]) };
  const help = new FakeMenuItem({ label: "Help", role: "help", submenu: new FakeMenu([new FakeMenuItem({ label: "About Claude" })]) });
  const bar = new FakeMenu([help]);
  const half = ZIP_BYTES.length >> 1;
  const labels = [];
  const srv = (url) => {
    if (url.includes("api.github.com") || url.endsWith("/releases")) return releases([release(TAG)]);
    if (url.endsWith(".sha256")) return { ok: true, status: 200, text: () => Promise.resolve(sha(ZIP_BYTES) + "  " + ZIP + "\n") };
    return { ok: true, status: 200, headers: { get: (k) => (k === "content-length" ? String(ZIP_BYTES.length) : null) },
      body: new ReadableStream({ async start(c) {
        c.enqueue(ZIP_BYTES.subarray(0, half)); await tick(); labels.push(bar.getMenuItemById("cde-check-updates").label);
        c.enqueue(ZIP_BYTES.subarray(half)); c.close(); } }) };
  };
  const m = load({ userData: freshUserData(), execPath: I.execPath, answer: srv, response: 1, windows: [win], menu: bar });
  await tick();
  m.electron.Menu.setApplicationMenu(bar);
  await m.check();
  ok(bars.some(([f, md]) => md === "normal" && f > 0 && f < 1), "taskbar shows a fraction while downloading");
  ok(bars.some(([, md]) => md === "indeterminate"), "taskbar is indeterminate while unpacking");
  ok(bars[bars.length - 1][1] === "none", "taskbar is cleared at the end");
  ok(/^Downloading update… \d+%$/.test(labels[0] || ""), "Help item shows the percentage while downloading");
  const it = bar.getMenuItemById("cde-check-updates");
  ok(it.label === "Check for Updates…" && it.enabled === true, "Help item is back to normal afterwards");
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
