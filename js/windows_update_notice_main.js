/*
 * windows_update_notice_main.js - in-app updater for the Windows build.
 * Appended to .vite/build/index.pre.js by patches/windows/add_windows_update_notice.nim,
 * which only the Windows build applies (scripts/windows/build-windows.sh).
 *
 * The Windows build is portable: build-windows.sh drops Anthropic's Squirrel
 * updater. This module replaces it:
 *
 *   - 60 s after the app is ready, then every 12 hours (and on Help > Check for
 *     Updates...), it reads this fork's GitHub releases (RELEASES_URL) and takes
 *     the highest windows-vX.Y.Z[-rN] tag that is neither a draft nor a prerelease.
 *   - When that build is newer than the installed one it downloads the zip for
 *     this architecture, checks its SHA-256 against the release's .sha256 file and
 *     STAGES it: the app unpacks into <install>\v\<tag>. Nothing changes while the
 *     app runs.
 *   - The installer (Install-ClaudeExtra.ps1) makes <install>\app a directory
 *     junction to the current build, so the swap is repointing that junction
 *     (Windows will not replace a running exe, but it lets a junction go). It
 *     happens when the user picks "Restart now", or at the next start of the app,
 *     which then starts itself again from the new build. No helper process, no
 *     script: the app uses only node, its own exe and Windows' tar.exe.
 *   - An install without the junction (an older install, a copy run from
 *     somewhere else) cannot stage; it shows one dialog per version with "Open
 *     download page" instead, as before.
 *   - Folders of builds that are neither current nor staged are deleted 2 minutes
 *     after start (those still in use by another profile's window are skipped).
 *
 * Per-version state (the dialog was shown) is recorded in
 * <userData>\claude-desktop-extra-update.json.
 *
 * Off: CDB_UPDATE_NOTICE=0 in the environment (no checks, no staged swap). Logs
 * go to claude-patches.log with the [win-update] tag (__cdbDiag, from
 * windows_profiles_main.js).
 */
;/*__CDB_WIN_UPDATE__*/(function () {
  "use strict";
  if (typeof process === "undefined" || process.platform !== "win32") return;
  if (globalThis.__cdbWinUpdate) return;

  var _electron = require("electron");
  var _app = _electron.app;
  var _fs = require("fs");
  var _path = require("path");
  var _cp = require("child_process");
  var _crypto = require("crypto");
  var _stream = require("stream");
  var _streamP = require("stream/promises");

  var REPO = "Romboter/claude-desktop-extra";
  var PAGE_PREFIX = "https://github.com/" + REPO + "/releases/";
  // For testing the update flow against scripts/windows/test-update-server.mjs:
  // CDB_UPDATE_TEST_URL=http://127.0.0.1:<port> swaps GitHub for that server.
  // Loopback http only; any other value is ignored.
  var TEST_BASE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(process.env.CDB_UPDATE_TEST_URL || "")
    ? process.env.CDB_UPDATE_TEST_URL.replace(/\/$/, "") : "";
  var RELEASES_URL = TEST_BASE ? TEST_BASE + "/releases" : "https://api.github.com/repos/" + REPO + "/releases?per_page=30";
  var DOWNLOAD_PREFIX = TEST_BASE ? TEST_BASE + "/download/" : PAGE_PREFIX + "download/";
  var FIRST_CHECK_MS = 60 * 1000;
  var CLEANUP_MS = 2 * 60 * 1000;
  var INTERVAL_MS = 12 * 60 * 60 * 1000;
  var TIMEOUT_MS = 15 * 1000;
  var DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
  // windows-v<version> is revision 1; windows-v<version>-rN is the Nth build of it.
  var TAG_RE = /^windows-v(\d+)\.(\d+)\.(\d+)(?:-r(\d+))?$/;

  function log(m) { (globalThis.__cdbDiag || function () {})("[win-update] " + m); }

  function parseVersion(v) {
    var m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), installedRevision()] : null;
  }
  // The build's own revision, written by build-windows.sh; 1 when absent.
  function installedRevision() {
    try {
      var n = parseInt(_fs.readFileSync(_path.join(process.resourcesPath, "cde-revision.txt"), "utf8"), 10);
      return n >= 1 ? n : 1;
    } catch (e) { return 1; }
  }
  function label(v) { return v.slice(0, 3).join(".") + (v[3] > 1 ? "-r" + v[3] : ""); }
  function compare(a, b) {
    for (var i = 0; i < 4; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  }

  // The newest published windows-v release as {v, tag, url}, or null. The page
  // "Open download page" opens is built from the tag, which TAG_RE has
  // checked, never taken from the API's html_url.
  function newestRelease(list) {
    var best = null;
    (Array.isArray(list) ? list : []).forEach(function (r) {
      if (!r || r.draft || r.prerelease || typeof r.tag_name !== "string") return;
      var m = TAG_RE.exec(r.tag_name);
      if (!m) return;
      var v = [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : 1];
      if (!best || compare(v, best.v) > 0) {
        best = { v: v, tag: r.tag_name, url: PAGE_PREFIX + "tag/" + r.tag_name,
          assets: (Array.isArray(r.assets) ? r.assets : []).map(function (a) { return a && a.name; }).filter(function (x) { return typeof x === "string"; }) };
      }
    });
    return best;
  }

  function statePath() { return _path.join(_app.getPath("userData"), "claude-desktop-extra-update.json"); }
  function notifiedVersion() {
    try {
      var s = JSON.parse(_fs.readFileSync(statePath(), "utf8").replace(/^﻿/, ""));
      return s && typeof s.notified === "string" ? s.notified : "";
    } catch (e) { return ""; }
  }
  function recordNotified(v) {
    try { _fs.writeFileSync(statePath(), JSON.stringify({ notified: v }) + "\n"); }
    catch (e) { log("could not record the notice: " + (e && e.message ? e.message : String(e))); }
  }

  function fetchReleases() {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);
    return _electron.net.fetch(RELEASES_URL, { headers: { Accept: "application/vnd.github+json" }, signal: ctl.signal })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .finally(function () { clearTimeout(timer); });
  }


  // ---- install layout --------------------------------------------------------
  // <install>\app is a directory junction to <install>\v\<build>, made by
  // Install-ClaudeExtra.ps1. Anything else (an older install, a copy run from
  // another folder) cannot stage an update.
  function errMsg(e) { return e && e.message ? e.message : String(e); }
  function exists(p) { try { _fs.accessSync(p); return true; } catch (e) { return false; } }
  function layout() {
    try {
      var appDir = _path.dirname(process.execPath);
      if (_path.basename(appDir).toLowerCase() !== "app") return null;
      if (!_fs.lstatSync(appDir).isSymbolicLink()) return null;
      var root = _path.dirname(appDir);
      return {
        root: root, app: appDir, v: _path.join(root, "v"), upd: _path.join(root, "update"),
        staged: _path.join(root, "update", "staged.json")
      };
    } catch (e) { return null; }
  }
  function tagVersion(tag) {
    var m = TAG_RE.exec(tag);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : 1] : null;
  }
  function rmrf(p) { return _fs.promises.rm(p, { recursive: true, force: true, maxRetries: 2 }); }
  // A junction goes with unlink (rmdir on some platforms); never touches its target.
  function rmLink(p) { try { _fs.unlinkSync(p); } catch (e) { _fs.rmdirSync(p); } }

  // The staged build as {tag, dir, v}, or null when there is none or it is not
  // a complete build. The dir name comes from our own file but is checked anyway.
  function readStaged(L) {
    try {
      var s = JSON.parse(_fs.readFileSync(L.staged, "utf8").replace(/^\uFEFF/, ""));
      var v = s && typeof s.tag === "string" ? tagVersion(s.tag) : null;
      if (!v || typeof s.dir !== "string" || !/^[A-Za-z0-9._-]+$/.test(s.dir)) return null;
      var dir = _path.join(L.v, s.dir);
      return exists(_path.join(dir, "claude.exe")) ? { tag: s.tag, dir: dir, v: v } : null;
    } catch (e) { return null; }
  }

  // Point <install>\app at `target`: make the new junction beside it, drop the
  // old one, rename. A failure leaves `app` pointing at the new or the old build.
  function swapJunction(L, target) {
    var prev = null;
    try { prev = _fs.readlinkSync(L.app); } catch (e) {}
    var next = L.app + ".next";
    try { rmLink(next); } catch (e) {}
    _fs.symlinkSync(target, next, "junction");
    try {
      rmLink(L.app);
      _fs.renameSync(next, L.app);
    } catch (e) {
      if (!exists(L.app)) {
        try { _fs.symlinkSync(target, L.app, "junction"); }
        catch (e2) { if (prev) { try { _fs.symlinkSync(prev, L.app, "junction"); } catch (e3) {} } }
      }
      try { rmLink(next); } catch (e4) {}
      throw e;
    }
  }

  // Switch to the staged build and start it. True when this process is on its
  // way out. A staged build that is not newer than this one is dropped.
  function applyStaged(why) {
    var L = layout();
    if (!L || !exists(L.staged)) return false;
    var st = readStaged(L);
    var cur = parseVersion(String(_app.getVersion()));
    if (!st || !cur || compare(st.v, cur) <= 0) {
      try { _fs.unlinkSync(L.staged); } catch (e) {}
      log("dropped the staged update (" + (st ? "not newer than " + label(cur || [0, 0, 0, 1]) : "incomplete") + ")");
      return false;
    }
    try { swapJunction(L, st.dir); }
    catch (e) { log("could not switch to " + st.tag + ": " + errMsg(e)); return false; }
    try { _fs.unlinkSync(L.staged); } catch (e) {}
    log("switched to " + st.tag + " (" + why + "); restarting");
    // The new process asks for the single-instance lock before this one is gone.
    try { _app.releaseSingleInstanceLock(); } catch (e) {}
    var child;
    try {
      child = _cp.spawn(_path.join(L.app, "claude.exe"), process.argv.slice(1), { detached: true, stdio: "ignore" });
    } catch (e) { log("could not start the new build: " + errMsg(e)); return false; }
    child.on("error", function (e) { log("the new build did not start: " + errMsg(e)); });
    child.once("spawn", function () { child.unref(); _app.exit(0); });
    return true;
  }

  // ---- staging -----------------------------------------------------------------
  function tarExe() { return _path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"); }
  function untar(zip, dest) {
    return new Promise(function (resolve, reject) {
      _fs.mkdirSync(dest, { recursive: true });
      _cp.execFile(tarExe(), ["-xf", zip, "-C", dest], { windowsHide: true }, function (e) { e ? reject(e) : resolve(); });
    });
  }
  function fetchText(url) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);
    return _electron.net.fetch(url, { signal: ctl.signal })
      .then(function (res) { if (!res.ok) throw new Error("HTTP " + res.status + " for " + url); return res.text(); })
      .finally(function () { clearTimeout(timer); });
  }
  // Saves url to dest and resolves with the SHA-256 of what was written.
  // ---- Progress ------------------------------------------------------------------
  // Squirrel (the official updater) reports none; ours knows the size. The taskbar
  // button of every window shows the fraction (indeterminate while unpacking) and
  // the Help item reads "Downloading update... 42%" until the build is staged.
  var MENU_ID = "cde-check-updates";
  var MENU_LABEL = "Check for Updates…";
  var progressText = null;
  var lastShown = "";
  var lastApply = 0;
  function windows() {
    return (_electron.BrowserWindow ? _electron.BrowserWindow.getAllWindows() : []).filter(function (w) { return !w.isDestroyed(); });
  }
  function showProgress(frac, text) {
    progressText = text;
    var mode = frac === null ? "none" : frac < 0 ? "indeterminate" : "normal";
    windows().forEach(function (w) {
      try { w.setProgressBar(frac === null ? -1 : frac < 0 ? 2 : frac, { mode: mode }); } catch (e) {}
    });
    refreshMenu(false);
  }
  // Setting the label alone does not repaint a menu bar already on screen; set
  // the menu again, at most twice a second.
  function refreshMenu(force) {
    try {
      var Menu = _electron.Menu;
      var cur = Menu && Menu.getApplicationMenu && Menu.getApplicationMenu();
      var item = cur && cur.getMenuItemById && cur.getMenuItemById(MENU_ID);
      if (!item) return;
      var want = progressText || MENU_LABEL;
      item.label = want;
      item.enabled = !progressText;
      if (want === lastShown && !force) return;
      var now = Date.now();
      if (!force && progressText && now - lastApply < 500) return;
      lastShown = want;
      lastApply = now;
      if (_setMenu) _setMenu.call(Menu, cur);
    } catch (e) { log("menu: " + errMsg(e)); }
  }

  function download(url, dest, onProgress) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, DOWNLOAD_TIMEOUT_MS);
    var hash = _crypto.createHash("sha256");
    return _electron.net.fetch(url, { signal: ctl.signal }).then(function (res) {
      if (!res.ok || !res.body) throw new Error("HTTP " + res.status + " for " + url);
      var total = Number(res.headers && res.headers.get("content-length")) || 0;
      var got = 0;
      return _streamP.pipeline(
        _stream.Readable.fromWeb(res.body),
        async function* (src) {
          for await (var c of src) {
            hash.update(c); got += c.length;
            if (onProgress) onProgress(got, total);
            yield c;
          }
        },
        _fs.createWriteStream(dest)
      );
    }).then(function () { return hash.digest("hex"); })
      .finally(function () { clearTimeout(timer); });
  }

  // Download, verify and unpack build `n` into <install>\v\<name>, then record it
  // in update\staged.json. Nothing the running app uses is touched.
  function stage(L, n) {
    var name = n.tag.slice("windows-v".length);
    var arch = process.arch === "arm64" ? "arm64" : "x64";
    // Revisions (-rN) share the version's zip name: the release tag carries -rN, the asset does not.
    var zipName = "claude-desktop-extra-" + name.replace(/-r\d+$/, "") + "-windows-" + arch + ".zip";
    if (n.assets.indexOf(zipName) < 0 || n.assets.indexOf(zipName + ".sha256") < 0)
      return Promise.reject(new Error("the release has no " + zipName + " with a .sha256 file"));
    var base = DOWNLOAD_PREFIX + n.tag + "/" + zipName;
    var tmp = _path.join(L.upd, "tmp");
    var zip = _path.join(tmp, zipName);
    var outer = _path.join(tmp, "x");
    var final = _path.join(L.v, name);
    var part = final + ".partial";
    function record() {
      _fs.writeFileSync(L.staged, JSON.stringify({ tag: n.tag, dir: name }) + "\n");
    }
    if (exists(_path.join(final, "claude.exe"))) { record(); return Promise.resolve(); }
    return rmrf(tmp).then(function () { return rmrf(part); }).then(function () {
      _fs.mkdirSync(tmp, { recursive: true });
      _fs.mkdirSync(L.v, { recursive: true });
      return fetchText(base + ".sha256");
    }).then(function (txt) {
      var m = /^([0-9a-f]{64})\b/i.exec(String(txt).trim());
      if (!m) throw new Error("unreadable .sha256 file");
      showProgress(0, "Downloading update… 0%");
      return download(base, zip, function (got, total) {
        if (!total) return showProgress(-1, "Downloading update… " + Math.round(got / 1048576) + " MB");
        var pct = Math.min(99, Math.floor(got * 100 / total));
        showProgress(got / total, "Downloading update… " + pct + "%");
      }).then(function (got) {
        if (got.toLowerCase() !== m[1].toLowerCase()) throw new Error("SHA-256 mismatch for " + zipName);
      });
    }).then(function () {
      log("downloaded and verified " + zipName);
      showProgress(-1, "Unpacking update…");
      return untar(zip, outer);
    }).then(function () {
      var dirs = _fs.readdirSync(outer).map(function (d) { return _path.join(outer, d); });
      var inner = [outer].concat(dirs).map(function (d) { return _path.join(d, "app.zip"); }).filter(exists)[0];
      if (!inner) throw new Error("app.zip not found in " + zipName);
      return untar(inner, part);
    }).then(function () {
      if (!exists(_path.join(part, "claude.exe"))) throw new Error("claude.exe missing in the unpacked build");
      return rmrf(final);
    }).then(function () {
      _fs.renameSync(part, final);
      record();
      return rmrf(tmp);
    }).catch(function (e) {
      return Promise.all([rmrf(tmp), rmrf(part)]).catch(function () {}).then(function () { throw e; });
    });
  }

  // Delete build folders that are neither current nor staged. A folder whose
  // claude.exe cannot be opened for writing is running (another profile): left.
  function cleanup() {
    var L = layout();
    if (!L || busy) return;
    var keep = {};
    try { keep[_path.basename(_fs.realpathSync(L.app)).toLowerCase()] = 1; } catch (e) { return; }
    var st = readStaged(L);
    if (st) keep[_path.basename(st.dir).toLowerCase()] = 1;
    var names;
    try { names = _fs.readdirSync(L.v); } catch (e) { return; }
    names.forEach(function (nm) {
      if (keep[nm.toLowerCase()] || /\.partial$/i.test(nm)) return;
      var dir = _path.join(L.v, nm);
      try { _fs.closeSync(_fs.openSync(_path.join(dir, "claude.exe"), "r+")); }
      catch (e) { if (e && e.code !== "ENOENT") { log("build " + nm + " is in use; kept"); return; } }
      rmrf(dir).then(function () { log("removed old build " + nm); },
        function (e) { log("could not remove old build " + nm + ": " + errMsg(e)); });
    });
  }

  // ---- check -------------------------------------------------------------------
  function dlg(opts) {
    return _electron.dialog.showMessageBox(Object.assign({ type: "info", title: "Claude Desktop Extra", noLink: true }, opts));
  }

  function promptRestart(n, manual) {
    var ver = label(n.v);
    if (!manual) {
      if (notifiedVersion() === ver) { log(n.tag + " is staged; already shown once"); return Promise.resolve(); }
      recordNotified(ver);
    }
    log(n.tag + " is staged: asking");
    return dlg({
      message: "Claude Desktop Extra " + ver + " is ready to install",
      detail: "Restart now to finish updating (this closes your windows and stops running sessions), " +
        "or choose Later: it installs the next time you start Claude Desktop Extra.",
      buttons: ["Restart now", "Later"], defaultId: 0, cancelId: 1
    }).then(function (res) { if (res && res.response === 0) applyStaged("restart now"); });
  }

  // An install that cannot stage: one dialog per version, pointing at the page.
  function legacyNotice(n, cur, ver, manual) {
    if (!manual) {
      if (notifiedVersion() === ver) { log(n.tag + " is available; already shown once"); return Promise.resolve(); }
      recordNotified(ver);
    }
    log(n.tag + " is available (installed " + label(cur) + "), install cannot update itself: asking");
    return dlg({
      message: "Claude Desktop Extra " + ver + " for Windows is available",
      detail: "You have " + label(cur) + ". This install cannot update itself: download the new build from its " +
        "release page, unzip it and run Install.cmd. It keeps your profiles and settings and lets later " +
        "updates install from inside the app.",
      buttons: ["Open download page", "Later"], defaultId: 0, cancelId: 1
    }).then(function (res) { if (res && res.response === 0) return _electron.shell.openExternal(n.url); });
  }

  var busy = false;
  // manual: from Help > Check for Updates..., which also answers "up to date" and errors.
  function check(manual) {
    manual = manual === true;
    if (busy) return Promise.resolve();
    busy = true;
    var installed = String(_app.getVersion());
    return Promise.resolve().then(fetchReleases).then(function (list) {
      var cur = parseVersion(installed);
      var n = newestRelease(list);
      if (!cur) { log("installed version " + installed + " is not X.Y.Z; not comparing"); return; }
      if (!n) {
        log("no windows-v release found");
        return manual && dlg({ message: "No Windows build was found on the release page." });
      }
      if (compare(n.v, cur) <= 0) {
        log("up to date (" + installed + "; newest release " + n.tag + ")");
        return manual && dlg({ message: "Claude Desktop Extra is up to date", detail: "You have " + label(cur) + "." });
      }
      var ver = label(n.v);
      var L = layout();
      if (!L) return legacyNotice(n, cur, ver, manual);
      var st = readStaged(L);
      if (st && compare(st.v, n.v) >= 0) return promptRestart(n, manual);
      log(n.tag + " is available (installed " + label(cur) + "): downloading");
      return stage(L, n).then(function () { return promptRestart(n, manual); })
        .finally(function () { showProgress(null, null); });
    }).catch(function (e) {
      log("check failed: " + errMsg(e));
      return manual && dlg({ type: "error", message: "Could not check for updates", detail: errMsg(e) });
    }).then(function () { busy = false; cleanup(); });
  }

  // ---- Help > Check for Updates... ---------------------------------------------
  // Added to the application menu before it is set (and to the current one at
  // ready), above the About entry. Matches the Help submenu by role or label, not
  // by anything from the minified bundle.
  function addMenuItem(menu) {
    if (!menu || !menu.items) return false;
    var help = menu.items.filter(function (i) { return i.role === "help" || /^&?help$/i.test(i.label || ""); })[0];
    if (!help || !help.submenu) { log("menu: no Help submenu; no Check for Updates item"); return false; }
    var items = help.submenu.items;
    if (items.some(function (i) { return i.id === MENU_ID; })) return false;
    var item = new _electron.MenuItem({ id: MENU_ID, label: progressText || MENU_LABEL, enabled: !progressText, click: function () { check(true); } });
    var at = -1;
    items.forEach(function (i, k) { if (at < 0 && /about/i.test(i.label || "")) at = k; });
    if (at >= 0) help.submenu.insert(at, item);
    else {
      if (items.length) help.submenu.append(new _electron.MenuItem({ type: "separator" }));
      help.submenu.append(item);
    }
    return true;
  }
  var _setMenu = null;
  function hookMenu() {
    var Menu = _electron.Menu;
    if (!Menu || typeof Menu.setApplicationMenu !== "function" || !_electron.MenuItem) return;
    _setMenu = Menu.setApplicationMenu;
    try {
      Menu.setApplicationMenu = function (menu) {
        try { addMenuItem(menu); } catch (e) { log("menu: " + errMsg(e)); }
        return _setMenu.apply(this, arguments);
      };
    } catch (e) { log("menu: could not hook setApplicationMenu: " + errMsg(e)); }
  }

  globalThis.__cdbWinUpdate = { check: check, applyStaged: applyStaged, cleanup: cleanup, addMenuItem: addMenuItem };

  var off = process.env.CDB_UPDATE_NOTICE === "0";
  if (!off && applyStaged("start")) return;
  if (!off) hookMenu();

  _app.whenReady().then(function () {
    if (off) { log("off (CDB_UPDATE_NOTICE=0)"); return; }
    try {
      var cur = _electron.Menu && _electron.Menu.getApplicationMenu && _electron.Menu.getApplicationMenu();
      if (cur && addMenuItem(cur) && _setMenu) _setMenu.call(_electron.Menu, cur);
    } catch (e) { log("menu: " + errMsg(e)); }
    if (TEST_BASE) log("TEST SERVER: releases and downloads come from " + TEST_BASE + ", not GitHub");
    log("armed: checks " + REPO + " releases 60 s after start, then every 12 h" + (layout() ? "; stages updates" : "; install cannot stage updates"));
    var first = setTimeout(function () {
      check();
      var every = setInterval(check, INTERVAL_MS);
      if (every && every.unref) every.unref();
    }, FIRST_CHECK_MS);
    if (first && first.unref) first.unref();
    var sweep = setTimeout(cleanup, CLEANUP_MS);
    if (sweep && sweep.unref) sweep.unref();
  });
})();
