/*
 * nested_repo_index_worker.js - worker-side half of the Nested repo index
 * feature. Embedded at the head of upstream's file-index worker bundle
 * (.vite/build/file-index-worker/fileIndexWorker.js) by
 * patches/community/add_feature_nested_repo_index.nim, which also inserts
 * `<repos>=await __cdbNriExpand(<cwd>,<repos>,<git>);` at the top of
 * FileIndexHost.stageGitListing.
 *
 * WHY: in a git root the Files filter and the @ picker list `git ls-files`
 * (tracked files, recursing only into registered submodules). A clone that sits
 * in an ignored folder of the root (a workspace with `repos/*` in .gitignore)
 * is therefore invisible: its files are never listed, and the filter cannot
 * find them. Upstream's `repos` argument already takes `{prefix, dir}` entries
 * (prefix "" is the root itself), so this helper only has to ADD one entry per
 * nested repo and upstream lists each one with its own `git ls-files`.
 *
 * Discovery: `git ls-files -o -i --exclude-standard --directory` names the
 * ignored directories of the root. Each one that holds a `.git` is a repo; one
 * that does not is looked into one level (an ignored `repos/` folder). Linked
 * worktrees (a `.git` file, not a folder) are skipped: they only repeat a repo.
 *
 * SKIP: worktrees, build folders and (by default) scratch/ are left out; CDB_NESTED_REPO_SKIP
 * changes the list of folder names (see __cdbNriSkipped).
 * GATE: process.env.CDB_FILES_QUICK_OPEN === "1". Any failure returns the
 * caller's list unchanged, so a broken discovery can never cost the root listing.
 */
var __CDB_NRI_SKIP = { "node_modules": 1, ".git": 1, ".venv": 1, "venv": 1, "__pycache__": 1, "dist": 1, "build": 1, "out": 1, "target": 1 };
var __CDB_NRI_MAX = 100;
// Folder names whose clones are left out (any path segment). Default "scratch": throwaway
// copies of a repo share file names with the real clone and outrank it in search.
// CDB_NESTED_REPO_SKIP="a,b" replaces the default; set it empty to skip nothing.
function __cdbNriSkipped(rel) {
  var raw = process.env.CDB_NESTED_REPO_SKIP;
  var extra = (typeof raw === "string" ? raw : "scratch").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
  return rel.split("/").some(function (seg) { return __CDB_NRI_SKIP[seg] === 1 || extra.indexOf(seg) >= 0; });
}
function __cdbNriOn() {
  try { return typeof process !== "undefined" && !!process.env && process.env.CDB_FILES_QUICK_OPEN === "1"; } catch (e) { return false; }
}
function __cdbNriIgnoredDirs(cwd, git) {
  return new Promise(function (resolve) {
    try {
      require("child_process").execFile(
        typeof git === "string" && git.length > 0 ? git : "git",
        ["-c", "core.quotepath=false", "ls-files", "-o", "-i", "--exclude-standard", "--directory"],
        { cwd: cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        function (err, out) {
          if (err || typeof out !== "string") return resolve([]);
          resolve(out.split(/\r?\n/).filter(function (l) { return l.length > 1 && l.charAt(l.length - 1) === "/"; })
            .map(function (l) { return l.slice(0, -1); }));
        });
    } catch (e) { resolve([]); }
  });
}
async function __cdbNriExpand(cwd, repos, git) {
  try {
    if (!__cdbNriOn() || !Array.isArray(repos) || typeof cwd !== "string") return repos;
    // Only a root listing (prefix "") misses ignored folders; a call that already
    // lists specific repos (worktrees) is left alone.
    if (!repos.some(function (r) { return r && r.prefix === ""; })) return repos;
    var fs = require("fs"), path = require("path");
    var have = {};
    repos.forEach(function (r) { if (r && typeof r.prefix === "string") have[r.prefix] = 1; });
    var extra = [];
    // A clone has a .git folder; a linked worktree has a .git FILE and only repeats a repo already listed.
    var isRepo = function (rel) { try { return fs.statSync(path.join(cwd, rel, ".git")).isDirectory(); } catch (e) { return false; } };
    var add = function (rel) { if (!have[rel] && extra.length < __CDB_NRI_MAX) { have[rel] = 1; extra.push({ prefix: rel, dir: path.join(cwd, rel) }); } };
    var dirs = await __cdbNriIgnoredDirs(cwd, git);
    for (var i = 0; i < dirs.length && extra.length < __CDB_NRI_MAX; i++) {
      var rel = dirs[i];
      if (__cdbNriSkipped(rel)) continue;
      if (isRepo(rel)) { add(rel); continue; }
      var kids = [];
      try { kids = fs.readdirSync(path.join(cwd, rel), { withFileTypes: true }); } catch (e) { continue; }
      for (var k = 0; k < kids.length; k++) {
        if (kids[k].isDirectory() && !__cdbNriSkipped(kids[k].name) && isRepo(rel + "/" + kids[k].name)) add(rel + "/" + kids[k].name);
      }
    }
    return extra.length === 0 ? repos : repos.concat(extra);
  } catch (e) { return repos; }
}
