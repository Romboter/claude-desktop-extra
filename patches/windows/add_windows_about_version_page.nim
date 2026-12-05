# @patch-target: app.asar.contents/.vite/renderer/about_window/assets/AboutWindow-*.js
# @patch-type: nim
#
# Windows build only. Companion of add_windows_about_version: that patch makes
# the main process's getBuildProps answer carry "<version> · Extra r<N>" in
# appVersion, but since Claude 18.35363.2 the About page prints
# `Version ${process.version} (<commit>)` and never reads appVersion. This
# patch makes the page prefer the patched appVersion (falling back to
# process.version while the reply is pending or when it has no Extra suffix).
#
# Break risk: MEDIUM - one anchor in a hashed, minified renderer chunk. To find
# it again: grep -ao '.\{120\}process.version.\{40\}' AboutWindow-*.js

import std/[os, strformat, strutils]
import regex

const MARKER = "/*__CDB_ABOUT_PAGE__*/"
const EXPECTED_PATCHES = 1

proc apply*(input: string): string =
  result = input

  let have = result.count(MARKER)
  if have == 1:
    echo "  [OK] about-page: version override already present (idempotent)"
    return
  if have != 0:
    echo &"  [FAIL] about-page: marker present x{have} - re-audit"
    quit(1)

  var n = 0
  # <props>?.commitHash&&<props>.commitHash!=="unknown"?...:"Unknown",<u>=<fmt>(process.version,
  result = result.replace(
    re2"""([\w$]+)\?\.commitHash&&[\w$]+\.commitHash!=="unknown"\?[\w$]+\.commitHash\.slice\(0,6\):"Unknown",([\w$]+)=([\w$]+)\(process\.version,""",
    proc(m: RegexMatch2, s: string): string =
      inc n
      let whole = s[m.boundaries]
      let props = s[m.group(0)]
      let fmt = s[m.group(2)]
      whole[0 ..< whole.len - (fmt.len + "(process.version,".len)] & fmt & "(" & MARKER &
        "(" & props & "?.appVersion?.includes(\" \u00b7 Extra r\")?" & props &
        ".appVersion:process.version),",
  )
  if n != 1:
    echo &"  [FAIL] about-page: version line matched {n}/1 - re-audit"
    quit(1)
  echo "  [OK] A about-page: version line prefers the Extra revision"

  if result.count(MARKER) != EXPECTED_PATCHES:
    echo &"  [FAIL] about-page: marker present x{result.count(MARKER)} after patching, want {EXPECTED_PATCHES}"
    quit(1)

when isMainModule:
  if paramCount() != 1:
    echo "Usage: add_windows_about_version_page <path_to_AboutWindow.js>"
    quit(1)
  let filePath = paramStr(1)
  echo "=== Patch: add_windows_about_version_page ==="
  echo "  Target: " & filePath
  if not fileExists(filePath):
    echo "  [FAIL] File not found: " & filePath
    quit(1)
  let input = readFile(filePath)
  let output = apply(input)
  if output != input:
    writeFile(filePath, output)
    echo "  [PASS] About page patch applied"
  else:
    if MARKER notin output:
      echo "  [FAIL] No changes made and the patched end-state is absent"
      quit(1)
    echo "  [OK] Already applied (no changes needed)"
