# @patch-target: app.asar.contents/.vite/build/file-index-worker/fileIndexWorker.js
# @patch-type: nim
#
# Nested repo index. In a git root the file index lists `git ls-files`, so a
# clone that sits in an ignored folder of the root (`repos/*` in .gitignore) has
# no files in the Files filter or the @ picker. This patch (1) prepends
# js/nested_repo_index_worker.js, which defines __cdbNriExpand(cwd, repos, git)
# - it adds one {prefix, dir} entry per nested repo, gated by
# process.env.CDB_FILES_QUICK_OPEN - and (2) inserts the call at the top of
# FileIndexHost.stageGitListing:
#     async stageGitListing(e,t,n,r,i=[]){let a=await Abe(t,r)
#  -> async stageGitListing(e,t,n,r,i=[]){t=await __cdbNriExpand(e,t,r);let a=await Abe(t,r)
#
# Break risk: LOW-MEDIUM. The anchor is the structural shape of stageGitListing
# (cwd, repos, stageToken, gitPath, then `let x=await <list>(repos,gitPath)`);
# every identifier is a wildcard and cross-checked. It is independent of the
# quick-open worker patch (different anchor, own marker).

import std/[os, strutils]
import regex

const HELPER_JS = staticRead("../../js/nested_repo_index_worker.js")
const MARKER = "__CDB_NRI_WORKER__"
const DIRECTIVES = ["\"use strict\";", "'use strict';"]

# The inserted call, matched by SHAPE (the helper's own doc comment also names
# "__cdbNriExpand(", so a substring test would be true before the rewrite).
let callRe = re2"\{[\w$]+=await __cdbNriExpand\([\w$]+,[\w$]+,[\w$]+\);let "

proc hasCallSite(s: string): bool =
  s.contains(callRe)

# async stageGitListing(<cwd>,<repos>,<token>,<git>[,<more>...][,<newFiles>=[]]){let <a>=await <list>(<repos2>,<git2>[,<more>...])
# (v7.37095.0 added `objectScratchDir` after gitPath and passes it on to the listing call;
# v19.39161.1 added `reusesUnchanged=!1,lister=null`, so a default may be `null`)
# Groups: 0 = everything up to and including "{", 1 = cwd, 2 = repos, 3 = git,
# 4 = repos2, 5 = git2
let anchor =
  re2"(async stageGitListing\(([\w$]+),([\w$]+),[\w$]+,([\w$]+)(?:,[\w$]+(?:=(?:\[\]|!0|!1|null))?)*\)\{)let [\w$]+=await [\w$]+\(([\w$]+),([\w$]+)(?:,[\w$]+)*\)"

proc apply*(input: string): string =
  result = input
  let hasMarker = MARKER in result
  let hasCall = hasCallSite(result)
  if hasMarker and hasCall:
    echo "  [OK] nested repo index: helper + call already present (idempotent)"
    return
  if hasMarker != hasCall:
    echo "  [FAIL] nested repo index: partial injection (marker=" & $hasMarker &
      " call=" & $hasCall & ") - refusing to patch on top; re-audit the worker bundle"
    quit(1)

  var count = 0
  result = result.replace(
    anchor,
    proc(m: RegexMatch2, s: string): string =
      let cwd = s[m.group(1)]
      let repos = s[m.group(2)]
      let git = s[m.group(3)]
      if s[m.group(4)] != repos or s[m.group(5)] != git:
        echo "  [FAIL] nested repo index: the listing call takes (" & s[m.group(4)] & "," &
          s[m.group(5)] & "), not the method's (repos, gitPath) = (" & repos & "," & git & ")"
        quit(1)
      inc count
      s[m.group(0)] & repos & "=await __cdbNriExpand(" & cwd & "," & repos & "," & git &
        ");" & s[m.group(0).b + 1 .. m.boundaries.b],
  )
  if count != 1:
    echo "  [FAIL] nested repo index: expected exactly 1 stageGitListing anchor, found " & $count
    quit(1)

  var prologue = 0
  for d in DIRECTIVES:
    if result.startsWith(d):
      prologue = d.len
      break
  let helper = "\n/*" & MARKER & "*/\n" & HELPER_JS & "\n"
  result = result[0 ..< prologue] & helper & result[prologue .. ^1]

  if MARKER notin result or not hasCallSite(result):
    echo "  [FAIL] nested repo index: end-state absent after patching"
    quit(1)
  echo "  [OK] nested repo index: helper prepended, stageGitListing rewritten"

when isMainModule:
  if paramCount() != 1:
    echo "Usage: add_feature_nested_repo_index <path_to_fileIndexWorker.js>"
    quit(1)
  let filePath = paramStr(1)
  echo "=== Patch: add_feature_nested_repo_index ==="
  echo "  Target: " & filePath
  if not fileExists(filePath):
    echo "  [FAIL] File not found: " & filePath
    quit(1)
  let input = readFile(filePath)
  let output = apply(input)
  if output != input:
    writeFile(filePath, output)
    echo "  [PASS] nested repo index applied"
  else:
    if MARKER notin output or not hasCallSite(output):
      echo "  [FAIL] No changes made and end-state is absent"
      quit(1)
    echo "  [OK] Already applied (no changes needed)"
