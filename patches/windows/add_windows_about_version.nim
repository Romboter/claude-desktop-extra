# @patch-target: app.asar.contents/.vite/build/index.js
# @patch-type: nim
#
# Windows build only (patches/windows/ is applied by
# scripts/windows/build-windows.sh, never by the Linux packages).
#
# About window: show which Extra build this is. The About window is a page of
# its own (renderer/about_window) that asks the main process for the build
# properties over IPC and prints "Version <appVersion>". The handler is
# `getBuildProps:async()=>Jr()` (the name changes with each minification). It
# now answers a COPY of those properties whose appVersion carries the build's
# revision, read from resources/cde-revision.txt (written by build-windows.sh;
# 1 when absent or not a number): "18.19841.1 · Extra r2". Everything else that
# reads the properties still gets the original, shared object.
#
# Break risk: LOW - one anchor, asserted below. To find it again:
#   grep -ao 'getBuildProps:async()=>[^,]\{1,20\}' index.chunk-*.js

import std/[os, strformat, strutils]
import regex

const MARKER = "/*__CDB_ABOUT_VERSION__*/"
# Reads the revision file next to app.asar; a number, else "1".
const REVISION_JS =
  "(()=>{try{let t=require(\"fs\").readFileSync(require(\"path\").join(process.resourcesPath," &
  "\"cde-revision.txt\"),\"utf8\").trim();return/^\\d+$/.test(t)?t:\"1\"}catch{return\"1\"}})()"

const EXPECTED_PATCHES = 1 # A (getBuildProps)

proc apply*(input: string): string =
  result = input

  # Idempotency: positive end-state assertion - our wrapper present exactly once.
  let have = result.count(MARKER)
  if have == 1:
    echo "  [OK] about-version: getBuildProps wrapper already present (idempotent)"
    return
  if have != 0:
    echo &"  [FAIL] about-version: marker present x{have} - re-audit"
    quit(1)

  var n = 0
  result = result.replace(
    re2"""getBuildProps:async\(\)=>([\w$]+)\(\)""",
    proc(m: RegexMatch2, s: string): string =
      inc n
      let props = s[m.group(0)]
      "getBuildProps:async()=>" & MARKER & "({..." & props & "(),appVersion:" & props &
        "().appVersion+\" \\u00b7 Extra r\"+" & REVISION_JS & "})",
  )
  if n != 1:
    echo &"  [FAIL] about-version: getBuildProps handler matched {n}/1 - re-audit"
    quit(1)
  echo "  [OK] A about-version: getBuildProps now reports the Extra revision"

  if result.count(MARKER) != EXPECTED_PATCHES:
    echo &"  [FAIL] about-version: wrapper present x{result.count(MARKER)} after patching, want {EXPECTED_PATCHES}"
    quit(1)

when isMainModule:
  if paramCount() != 1:
    echo "Usage: add_windows_about_version <path_to_index.js>"
    quit(1)
  let filePath = paramStr(1)
  echo "=== Patch: add_windows_about_version ==="
  echo "  Target: " & filePath
  if not fileExists(filePath):
    echo "  [FAIL] File not found: " & filePath
    quit(1)
  let input = readFile(filePath)
  let output = apply(input)
  if output != input:
    writeFile(filePath, output)
    echo "  [PASS] About version patch applied"
  else:
    if MARKER notin output:
      echo "  [FAIL] No changes made and the patched end-state is absent"
      quit(1)
    echo "  [OK] Already applied (no changes needed)"
