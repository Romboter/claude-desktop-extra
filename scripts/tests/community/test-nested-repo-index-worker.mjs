#!/usr/bin/env node
/*
 * test-nested-repo-index-worker.mjs - js/nested_repo_index_worker.js, delivered
 * into upstream's file-index worker by patches/community/add_feature_nested_repo_index.nim.
 * Builds a temp git root that ignores `repos/*`, with two clones inside, and
 * checks __cdbNriExpand adds them (gate on), leaves the list alone (gate off,
 * non-root call) and never throws.
 */
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let fail = 0;
const ok = (c, n) => { if (!c) fail++; console.log((c ? "  ok   " : "  FAIL ") + n); };

const tmp = mkdtempSync(join(tmpdir(), "nri-"));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore" });
try {
  git(tmp, "init", "-q");
  writeFileSync(join(tmp, ".gitignore"), "repos/*\nscratch/*\n");
  for (const r of ["alpha", "beta"]) { mkdirSync(join(tmp, "repos", r), { recursive: true }); git(join(tmp, "repos", r), "init", "-q"); }
  // a linked worktree (.git is a FILE) only repeats a repo: skipped
  mkdirSync(join(tmp, "repos", "wt"));
  writeFileSync(join(tmp, "repos", "wt", ".git"), "gitdir: ../alpha/.git/worktrees/wt\n");
  // a clone inside an ignored scratch/ folder is skipped
  mkdirSync(join(tmp, "scratch", "tmpclone"), { recursive: true }); git(join(tmp, "scratch", "tmpclone"), "init", "-q");
  mkdirSync(join(tmp, "repos", "not-a-repo"));
  writeFileSync(join(tmp, "repos", "not-a-repo", "x.txt"), "x");

  const load = (gate) => {
    const sb = { process: { env: gate === undefined ? {} : { CDB_FILES_QUICK_OPEN: gate } }, require: createRequire(import.meta.url), console };
    vm.runInNewContext(readFileSync(join(ROOT, "js/nested_repo_index_worker.js"), "utf8") + "\n;globalThis.f = __cdbNriExpand;", vm.createContext(sb));
    return sb.f;
  };
  const root = [{ prefix: "", dir: tmp }];
  const prefixes = (r) => r.map((x) => x.prefix).sort().join(",");

  ok(prefixes(await load("1")(tmp, root, "git")) === ",repos/alpha,repos/beta", "gate on: adds the two nested repos, not the plain folder");
  const loadEnv = (skip) => { const sb = { process: { env: { CDB_FILES_QUICK_OPEN: "1", ...(skip === undefined ? {} : { CDB_NESTED_REPO_SKIP: skip }) } }, require: createRequire(import.meta.url), console }; vm.runInNewContext(readFileSync(join(ROOT, "js/nested_repo_index_worker.js"), "utf8") + "\n;globalThis.f = __cdbNriExpand;", vm.createContext(sb)); return sb.f; };
  ok(prefixes(await loadEnv("")(tmp, root, "git")) === ",repos/alpha,repos/beta,scratch/tmpclone", "CDB_NESTED_REPO_SKIP empty: scratch is listed");
  ok(prefixes(await loadEnv("repos")(tmp, root, "git")) === ",scratch/tmpclone", "CDB_NESTED_REPO_SKIP=repos: replaces the default");
  ok((await load("1")(tmp, root, "git")).every((x) => x.dir === (x.prefix ? join(tmp, x.prefix) : tmp)), "entries carry the absolute dir");
  ok((await load("0")(tmp, root, "git")) === root, "gate off: same list returned");
  ok((await load(undefined)(tmp, root, "git")) === root, "gate unset: same list returned");
  const sub = [{ prefix: "repos/alpha", dir: join(tmp, "repos", "alpha") }];
  ok((await load("1")(tmp, sub, "git")) === sub, "no root entry: left alone");
  ok(prefixes(await load("1")(tmp, [{ prefix: "", dir: tmp }, { prefix: "repos/alpha", dir: "x" }], "git")) === ",repos/alpha,repos/beta", "already-listed repo is not duplicated");
  ok((await load("1")(join(tmp, "missing"), root, "git")) === root, "bad cwd: same list returned, no throw");
  ok((await load("1")(tmp, null, "git")) === null, "non-array repos: returned as is");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} FAILED` : "\nall passed");
process.exit(fail ? 1 : 0);
