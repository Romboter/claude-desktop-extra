#!/usr/bin/env bash
# Fast dev loop for the Windows build: ~50 s per rebuild instead of ~250 s.
# Run it in WSL (from Git Bash set MSYS_NO_PATHCONV=1 first):
#   scripts/windows/dev-loop.sh [--ion] [REPO]
# REPO defaults to the clone this script is in. It reads the WORKING TREE (no commit needed;
# new files count unless git-ignored) and keeps these between runs:
#   - the unpacked official app and asar (per upstream version)
#   - the compiled Nim patches (make only rebuilds what changed)
#   - the installed dev copy, whose app.asar and exe integrity record are swapped in place
# It skips what the full build does for release safety: absorption probe, tests,
# zip, installer. Run local-test.ps1 before you push.
# Needs the tools and the nupkg cache that local-build.sh sets up: run that once.
# Quit the dev instance before rerunning: a running exe cannot be rewritten.
# Env: CDE_NUPKG=<file> to pin a version (default: newest in ~/.cache/cde-nupkg),
#      CDE_DEV_DIR=<wsl path> for the install folder
#      (default: %LOCALAPPDATA%\claude-desktop-extra-dev).
set -euo pipefail
ION=0; [ "${1:-}" = "--ion" ] && { ION=1; shift; }
REPO="$(readlink -f "${1:-$(dirname "${BASH_SOURCE[0]}")/../..}")"
GIT=git; command -v git.exe >/dev/null && GIT=git.exe   # a Windows checkout: its own git sees the status right
DEV="${CDE_DEV_DIR:-$(wslpath "$(cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')")/claude-desktop-extra-dev}"
C="$HOME/.cache/cde-dev"; mkdir -p "$C" "$DEV"

T0=$(date +%s.%N); LAST=$T0
lap() { local n; n=$(date +%s.%N); printf '  %-28s %5.1fs\n' "$1" "$(echo "$n - $LAST" | bc)"; LAST=$n; }
die() { echo "ERROR: $*" >&2; exit 1; }

# Tool versions from the workflow, as local-build.sh does.
WF="$REPO/.github/workflows/build-windows.yml"
ver() { sed -n "s/^  $1: *//p" "$WF" | head -1 | tr -d "[:cntrl:]"; }
NODE_V=$(ver NODE_VERSION); NIM_V=$(ver NIM_VERSION)
TOOLS="$HOME/.cache/cde-tools"
export PATH="$TOOLS/node-v$NODE_V-linux-x64/bin:$TOOLS/nim-$NIM_V/bin:$HOME/.nimble/bin:$PATH"
for x in node nim asar rsync python3 bc; do command -v "$x" >/dev/null || die "$x missing (run scripts/windows/local-build.sh once to install the tools)"; done

# --- 1. base: the pristine app for the newest cached upstream version --------
NUPKG="${CDE_NUPKG:-$(ls -t "$HOME"/.cache/cde-nupkg/x64-*.nupkg | head -1)}"
BV="$(basename "$NUPKG" .nupkg)"; B="$C/base/$BV"
if [ ! -d "$B/contents" ]; then
  rm -rf "$B"; mkdir -p "$B"
  unzip -q "$NUPKG" 'lib/net45/*' -d "$B/nupkg"
  asar extract "$B/nupkg/lib/net45/resources/app.asar" "$B/contents"
  if [ -f "$B/nupkg/lib/net45/resources/ion-dist.asar" ]; then asar extract "$B/nupkg/lib/net45/resources/ion-dist.asar" "$B/ion"; fi
  lap "unpack base $BV"
fi
# The dev install: a copy of the pristine app; current*.asar = what is installed now.
if [ "$(cat "$DEV/.base" 2>/dev/null)" != "$BV" ]; then
  rm -rf "$DEV/app"; cp -a "$B/nupkg/lib/net45" "$DEV/app"
  rm -f "$DEV/app/squirrel.exe" "$DEV/app/claude_ExecutionStub.exe"
  cp "$B/nupkg/lib/net45/resources/app.asar" "$C/current.asar"
  cp "$B/nupkg/lib/net45/resources/ion-dist.asar" "$C/current-ion.asar" 2>/dev/null || true
  echo "$BV" > "$DEV/.base"; lap "install base copy"
fi

# --- 2. sync the working tree, overlay, compile changed patches --------------
# The overlay is built fresh, then rsynced by checksum into a persistent copy so
# unchanged files keep their mtime and make skips their compile.
mkdir -p "$C/repo"
$GIT -C "$(wslpath -w "$REPO")" ls-files -z -c -o --exclude-standard |
  rsync -a --from0 --files-from=- --ignore-missing-args "$REPO/" "$C/repo/"
lap "sync working tree"
( cd "$C/repo" && { [ -d .git ] || git init -q; } && git add -A -f >/dev/null 2>&1 )
rm -rf "$C/ov"; "$C/repo/scripts/windows/prepare-sources.sh" "$C/ov" 2>&1 | grep -v 'has type' || true
[ -d "$C/ov/patches" ] || die "overlay failed (see above: an overlay patch no longer fits)"
# Same stamp the build applies: the update notice names this repo's releases.
SLUG="$($GIT -C "$(wslpath -w "$REPO")" remote get-url origin | tr -d '\r' | sed -E 's#^.*github\.com[:/]##; s#\.git$##')"
sed -i "s#^  var REPO = \"[^\"]*\";#  var REPO = \"$SLUG\";#" "$C/ov/js/windows_update_notice_main.js"
rm -rf "$C/ov/.git"
mkdir -p "$C/src"; rsync -a --checksum --delete --exclude='/patches/*/*' --exclude='.nimcache' "$C/ov/" "$C/src/"
# patch sources only (the binaries and caches in $C/src/patches stay); --delete skips them above
rsync -a --checksum --include='*/' --include='*.nim' --include='Makefile' --exclude='*' "$C/ov/patches/" "$C/src/patches/"
lap "overlay"
make -C "$C/src/patches" -j"$(nproc)" 2>&1 | grep -E 'NIM|rror' || true
lap "compile changed patches"

# --- 3. patch a copy of the pristine bundle ----------------------------------
rm -rf "$C/work"; mkdir -p "$C/work"
cp -a "$B/contents" "$C/work/app.asar.contents"
lap "copy pristine bundle"
python3 "$C/src/scripts/apply_patches.py" --windows "$C/src/patches" "$C/work" > "$C/apply.log" 2>&1 ||
  { grep -E 'FAIL|rror' "$C/apply.log" | head -20; die "patch failed (full log $C/apply.log)"; }
lap "apply patches"
for js in "$C/work/app.asar.contents/.vite/build/"*.js "$C/work/app.asar.contents/.vite/build/"*-worker/*.js; do
  # only files a patch changed (the pristine bundle parses already)
  [ -f "$js" ] && ! cmp -s "$js" "$B/contents${js#$C/work/app.asar.contents}" && { node --check "$js" 2>/dev/null || die "syntax error in patched $(basename "$js")"; }
done
rm -rf "$C/work/app.asar.contents/compile-cache"
lap "syntax check"

# --- 4. repack, swap into the dev install, fix the integrity record ----------
R="$DEV/app/resources"; X="$DEV/app/claude.exe"
( cd "$C/work" && asar pack app.asar.contents app.asar --unpack "{**/*.node,**/*.dll,**/*.exe}" )
lap "repack app.asar"
cp "$X" /dev/null  # fail early if unreadable
rm -rf "$R/app.asar.unpacked"; cp "$C/work/app.asar" "$R/app.asar" ||
  die "cannot write the dev install: quit the running dev instance first"
cp -a "$C/work/app.asar.unpacked" "$R/app.asar.unpacked"
python3 -I "$C/src/scripts/windows/asar_integrity.py" fix-exe "$X" "$C/current.asar" "$C/work/app.asar"
cp "$C/work/app.asar" "$C/current.asar"
echo 1 > "$R/cde-revision.txt"
lap "swap + integrity record"

if [ "$ION" = 1 ] && [ -d "$B/ion" ]; then
  rm -rf "$C/ion"; cp -a "$B/ion" "$C/ion"
  for p in community/add_feature_allow_non_anthropic_models_ion community/add_feature_auto_archive_grace_ion; do "$C/src/patches/$p" "$C/ion" >/dev/null || die "ion patch $p failed"; done
  asar pack "$C/ion" "$C/ion.asar"
  cp "$C/ion.asar" "$R/ion-dist.asar"
  rec="$(python3 -I "$C/src/scripts/windows/asar_integrity.py" records "$X" | grep -ixF ion-dist.asar)"
  python3 -I "$C/src/scripts/windows/asar_integrity.py" fix-exe "$X" "$C/current-ion.asar" "$C/ion.asar" "$rec"
  cp "$C/ion.asar" "$C/current-ion.asar"
  lap "ion-dist"
fi
python3 -I "$C/src/scripts/windows/asar_integrity.py" verify "$X" "$DEV/app/"
printf 'done in %.1fs\n' "$(echo "$(date +%s.%N) - $T0" | bc)"
echo "run: $(wslpath -w "$DEV")\\app\\claude.exe --profile=dev"
