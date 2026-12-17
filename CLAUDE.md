# CLAUDE.md - this fork (stratosjl/claude-desktop-extra)

@AGENTS.md

AGENTS.md is upstream's (patrickjaja/claude-desktop-extra) and is kept byte-identical to it. This file adds what is specific to this fork: an experimental **Windows 11 build** with multiple profiles and the core and community extras (all but the Linux window handling and the Quick Entry socket). User guide and build details: [docs/windows.md](docs/windows.md).

## Rule: one open Claude thread for this project

The owner keeps a single open Claude Code thread (session) for this repository. Continue work there instead of starting new sessions or spawning sibling sessions (in-session subagents are fine). When a thread's work is finished (its PR merged or its question answered), archive it; a new thread is started only when none is open.

## Rule: never edit upstream files in place

The fork only ADDS files. That is what keeps the scheduled sync with upstream (`.github/workflows/upstream-sync.yml`, GitHub's "Sync fork") conflict-free. A change the Windows build needs in an upstream file goes into a patch in `scripts/windows/overlay/`, which `scripts/windows/prepare-sources.sh` applies to a temp copy at build time:

```bash
scripts/windows/prepare-sources.sh /tmp/src     # copy + overlay
# edit files under /tmp/src
scripts/windows/regen-overlay.sh /tmp/src       # rewrites overlay/*.patch; group() map says which patch a file is in
```

Check before committing: `git diff --diff-filter=M upstream/master...HEAD --stat` must list nothing except files under `.github/workflows/` (the fork edits or deletes upstream's Linux workflows on purpose, and the sync step keeps the fork's version on a conflict there) (fetch `https://github.com/patrickjaja/claude-desktop-extra` as `upstream`). Fork docs go in docs/windows.md, docs/windows-troubleshooting.md or this file, not in README.md / CHANGELOG.md / AGENTS.md.

## Fork-only files

| Path | What |
|---|---|
| `scripts/windows/build-windows.sh` | Download + verify the official Windows `.nupkg`, run the absorption probe on the Windows set, patch, repack, rewrite the asar integrity records in `claude.exe`, zip |
| `scripts/windows/prepare-sources.sh`, `scripts/windows/regen-overlay.sh`, `scripts/windows/overlay/*.patch` | The fork's edits to upstream files, applied at build time |
| `scripts/windows/patch-check.py` | Quick "do the patches still fit?" loop: pulls Anthropic's Windows `.nupkg` (SHA1-checked), a `.deb`, or an extracted folder, builds the overlaid sources, applies the patch set and names the failures. Runs on Windows, Linux and macOS; packages nothing |
| `scripts/windows/dev-loop.sh` | ~50 s rebuild of the patched app from the working tree into a dev install (`claude.exe --profile=dev`); skips the probe, tests and zip. Details in docs/windows.md |
| `scripts/windows/asar_integrity.py` | asar header hash, fuses, the exe integrity record (Windows enforces it; Linux does not) |
| `patches/windows/add_windows_profiles.nim`, `js/windows_profiles_main.js` | `--profile=NAME` and sign-in callback routing, injected into `index.pre.js` |
| `patches/windows/add_windows_update_notice.nim`, `js/windows_update_notice_main.js` | In-app updater: finds a newer `windows-v` release, downloads and verifies it, stages it in `v\<build>` and switches by repointing the `app` junction (Help > Check for Updates too); appended to `index.pre.js` |
| `patches/windows/add_windows_about_version.nim` | About window: appends the build revision (`cde-revision.txt`) to the version it shows, by wrapping the `getBuildProps` handler |
| `patches/windows/add_windows_about_version_page.nim` | About page: shows the patched `appVersion` (with the revision) instead of `process.version` |
| `scripts/windows/test-update-server.mjs` | Local stand-in for the fork's GitHub releases; the app reads it when `CDB_UPDATE_TEST_URL=http://127.0.0.1:<port>` is set (see docs/windows.md) |
| `packaging/windows/` | `Install.cmd`, `Install-ClaudeExtra.ps1`, `README-Windows.txt` |
| `scripts/tests/windows/` | Windows harnesses; run them on a prepared copy (the overlaid upstream tests too) |
| `.github/workflows/build-windows.yml` | Build x64 + arm64, boot each on a Windows runner of its architecture, publish `windows-v<version>` (`--latest=false`) |
| `scripts/sync-review-report.sh` | Builds the upstream-sync PR body: changed shipping code, added lines worth a look, a prompt for Claude to review it |
| `.github/workflows/upstream-sync.yml` | Every 2 hours: merge upstream into `sync/upstream` and open a review PR into master (it never pushes to master); rebuild + publish when Anthropic's Windows version (RELEASES) is HIGHER than the highest published `windows-v` (merging any PR from a branch in this repo builds and publishes that merge commit, except PRs that change only docs, `*.md` or `.github/`); report failures. While the "Automatic update failed" issue is open it builds and merges nothing and only reports how far behind it is; run it by hand with `force_build` after a fix (a green run closes the issue), or close the issue |

## Checks for a Windows change

```bash
scripts/windows/prepare-sources.sh /tmp/src
node /tmp/src/scripts/tests/community/test-custom-models-main.mjs
node /tmp/src/scripts/tests/windows/test-windows-profiles.mjs
node /tmp/src/scripts/tests/windows/test-windows-feature-gates.mjs
node /tmp/src/scripts/tests/windows/test-windows-update-notice.mjs
node /tmp/src/scripts/tests/core/test-extra-settings-dom.mjs   # needs Chromium
scripts/windows/build-windows.sh --out dist                   # Node 24+, Nim + regex, asar
```

While iterating use `scripts/windows/dev-loop.sh` (about 50 s, no commit needed), then run the checks above and `local-test.ps1` before pushing.

The real proof is the **Build Windows** smoke-test job: for x64 and for arm64 it installs the zip on a Windows runner of that architecture, boots `claude.exe --profile=ci` and waits for one startup line per shipped feature in `claude-patches.log`. A feature added to the Windows build gets its line added there, its row added to `WINDOWS_ROWS` in the overlay, and its module to `test-windows-feature-gates.mjs`.

Known red check: `Build & Release / check-version` fails on this fork because it has no Linux releases. The fork does not publish Linux packages.
