# Windows 11 (experimental)

A portable Windows build of Anthropic's official Claude Desktop with this project's extras:

- **Profiles**: several separate Claude instances side by side, each with its own sign-in, settings and Claude Code configuration.
- **Settings → Extra**, with these panels:
  - **Themes**: the [theme engine](themes.md), its bundled palettes and the <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> picker.
  - **Community**: the opt-in features. They are diff view modes, panel tabs and files quick open (<kbd>Ctrl</kbd>+<kbd>P</kbd>) in the [Code tab](code-tab.md); load large sessions in full; allow non-Anthropic models (3P gateways); the theme picker; developer tools; the [Jira issue tracker](jira-tracker.md) (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd>); [usage and session status](usage-session-status.md); the [auto-archive delay](auto-archive-grace.md) after a PR merges or closes; the native "Allow always" dialog for starting other sessions; the Auto-fix author allowlist and the ready-to-merge and after-merge notices; Code session instructions (your own text added to every new Code session's system prompt); the System section in the Code side panel (CPU, memory and disk bars and per-thread use; Windows has no load average, swap, cache or CPU temperature to read, so those lines are left out); the Sessions row in the Code tab sidebar (a shortcut to the full sessions list); GitHub alert callouts (`[!NOTE]`, `[!TIP]` and the like drawn as callouts in chat, with optional icons); the Files tab activity switch, which follows the file Claude touches in the Files panel with a shimmer and shows git marks for repos nested in the session folder; and the cache warmer, which sends one short turn to an idle Code session before its prompt cache lapses, with a per-session switch and countdown in the [usage sidebar](usage-session-status.md) (see [fork-only patches](windows-patches.md)).
  - **Models**: [custom models](custom-models.md) from other providers in the Code tab's picker.
  - **Anthropic**: [feature flag overrides](feature-flags.md).

Everything else is Anthropic's Windows app as shipped. Left out because Windows has its own, or they are Linux plumbing:

- the Linux fixes;
- Computer Use bridges, and with them Escape stops Computer Use (it runs a Linux bridge watcher in place of the X11 Escape grab);
- window controls, native titlebar and transparent window;
- the Quick Entry socket and `--toggle`/`--reload-theme` (Windows has its own Quick Entry shortcut; theme files are re-read when they change);
- the Deployment panel (Windows takes managed settings from the registry, `SOFTWARE\Policies\Claude`).

## Install

1. Download `claude-desktop-extra-<version>-windows-x64.zip` (or `-arm64`) from a `windows-v<version>` release, or from the artifacts of a **Build Windows** workflow run.
2. Unzip it and double-click **Install.cmd**. It unpacks the app (`app.zip` in the download) to `%LOCALAPPDATA%\Programs\Claude Desktop Extra` and adds **Claude (Extra)** to the Start Menu. No administrator rights are needed.
3. Windows may show "Windows protected your PC" for `Install.cmd`: click **More info → Run anyway**. See [Code signing](#code-signing) for why.

The app ships zipped inside the download because its deepest files are about 100 characters below the app folder. Unzipped by Explorer under a download folder, they can pass Windows' 260-character path limit ("Error 0x80010135: Path too long"); the installer unpacks them under its own short folder instead.

**Updating.** The app updates itself. About a minute after start, then every 12 hours (and on **Help > Check for Updates…**), it reads this repository's release list on GitHub. When a `windows-v<version>[-rN]` release is newer than the installed build it downloads the zip for your architecture, checks its SHA-256 against the release's `.sha256` file and unpacks it beside the running app (`v\<version>` in the install folder). While it downloads, the taskbar button shows a progress bar (indeterminate while unpacking) and the Help item reads "Downloading update… 42%". Nothing changes while the app runs. A dialog then offers **Restart now** or **Later**; with Later the new build starts the next time you start the app. The dialog is shown once per version (remembered in `claude-desktop-extra-update.json` in the profile's data folder); the staged build stays and installs at the next start either way. Data and sign-in are kept. Logs go to `claude-patches.log` (`[win-update]`). `CDB_UPDATE_NOTICE=0` in the environment turns the checks and the staged switch off.

How the switch works: `Install.cmd` makes `app` in the install folder a directory junction to the current build folder (`v\<build>`). Windows will not replace a running `claude.exe`, but it lets a junction be repointed, so switching is repointing `app` and starting `app\claude.exe` again. No helper process or script is involved: the app uses only itself and Windows' own `tar.exe`. Builds that are neither current nor staged are deleted 2 minutes after start, except one that is still running (another profile). An install made before this layout (a plain `app` folder) cannot stage updates: it shows the old dialog with **Open download page**; run the new `Install.cmd` once to switch it over. `Install.cmd` can also be run while the app is running on the junction layout: the next start uses the new build. `Install.cmd -Uninstall` removes the app and its shortcuts and keeps the data.

**Trying an update without publishing one.** Build two zips (`scripts/windows/build-windows.sh`, or `local-test.ps1 -BuildOnly`; the newer needs a higher version or `-rN` revision) and run `node scripts/windows/test-update-server.mjs <folder with the zips>`. It serves them like GitHub releases (`--bad-hash` and `--no-sha-asset` serve broken ones). Install the older zip somewhere private with `Install.cmd -NoShortcuts -InstallDir C:\temp\cde` (your shortcuts and install stay as they are), start `C:\temp\cde\app\claude.exe --profile=updtest` with `CDB_UPDATE_TEST_URL=http://127.0.0.1:8765` set (loopback http only; any other value is ignored) and use **Help > Check for Updates…**. Without the variable the app talks to GitHub again.

**With the official app installed too:** the default profile uses the same data folder (newer official builds: `%LOCALAPPDATA%\Claude-Data\claude_*`, which the app and `Install.cmd` find on their own; older ones: `%APPDATA%\Claude`), so you stay signed in, but only one of the two runs at a time - quit the official app first. Sign-in links (`claude://`) may open either app; quit the one you are not signing in to.

## Code signing

Anthropic signs `claude.exe`. The build has to change it (see [How it is built](#how-it-is-built)), so its signature no longer verifies, and the build is not signed by anyone else. What that means:

- **SmartScreen.** Files from a downloaded zip carry the "downloaded from the internet" mark, so Windows may warn once when you run `Install.cmd`. The installer clears the mark, and the app it unpacks never had it, so starting Claude afterwards should not warn.
- **Smart App Control.** If it is on (Windows Security → App & browser control), Windows blocks apps whose signature is missing or broken, so this build will not start. Smart App Control has no per-app exception.
- **Antivirus** may look harder at an exe whose signature does not verify. The build changes only the 64-character asar hash inside it; `scripts/windows/asar_integrity.py` checks the old value before replacing it.

A signature of our own would need a code-signing certificate (an OV certificate from a certificate authority, or Microsoft's Artifact Signing, which only organizations or US/Canadian individuals can get) and the right to distribute Anthropic's app under that name. Even then SmartScreen and Smart App Control trust a new publisher only after it builds a reputation. The build is not signed for now; a signing step can be added to the **Build Windows** workflow if a project identity with a certificate exists.

## Profiles

```bat
Install.cmd -Profile work            :: adds "Claude (work)" to the Start Menu
Install.cmd -Profile work -Desktop   :: and to the desktop
Install.cmd -RemoveProfile work      :: removes the shortcut, keeps the data
```

A shortcut runs `claude.exe --profile=work`; `CLAUDE_PROFILE=work` in the environment does the same.

| | Default profile | Profile `work` |
|---|---|---|
| App data (sign-in, settings, logs, `claude-desktop-extra.json`) | `%LOCALAPPDATA%\Claude-Data\claude_*` if it exists, else `%APPDATA%\Claude` | `%APPDATA%\Claude-work` |
| Claude Code configuration | `%USERPROFILE%\.claude` | `%USERPROFILE%\.claude-work` |
| Window title | `Claude` | `Claude (work)` |

Names use letters, digits, `-` and `_`; an invalid name shows an error instead of starting the default profile. Each profile is its own instance (Electron's single-instance lock is per data folder).

**Signing in.** `claude://` callbacks always start `claude.exe` without a profile. As on Linux, a profile that opens a sign-in page in the browser leaves a timestamped marker in `%LOCALAPPDATA%\claude-desktop-extra\`; a callback that arrives within 5 minutes goes to the profile with the newest marker. Start one sign-in at a time.

Known limits: **Start at login** starts the default profile; all profiles share one taskbar group (tell them apart by the title); a named profile ignores the 3P (`Claude-3p`) data folder switch, because it pins its own folder.

## Custom models

Identical to Linux ([custom-models.md](custom-models.md)), with the Windows paths above.

The model routing loads a preload into the Claude Code CLI through `BUN_OPTIONS`, which cannot carry a space. When the user folder has one (`C:\Users\John Smith`), the preload is passed through the profile folder's 8.3 short name (`C:\Users\JOHNSM~1\...`). On a drive with short names turned off, sessions are not routed and `claude-patches.log` says so; setting `CLAUDE_USER_DATA_DIR` to a folder without spaces is the workaround.

## Nested repos in Files and quick open

With **Files quick open** on (Settings → Extra → Community), a session whose folder is a git repo also finds files in clones that sit inside it but are ignored by it. A workspace like `C:\claude`, whose `.gitignore` hides `repos/*`, otherwise lists nothing from `repos/` in `Ctrl+P` or the `@` picker. Each nested clone is listed with its own `git ls-files`, so the results show paths like `repos/aedilebot/docs/runbooks`.

It looks at the ignored folders of the session's root and one level into each. It leaves out:

- linked worktrees (their `.git` is a file): they only repeat a repo that is already listed;
- `node_modules`, `dist`, `build`, `out`, `target`, `venv`, `.venv`, `__pycache__`;
- folders named `scratch` (the default of `CDB_NESTED_REPO_SKIP`), so throwaway copies of a repo do not outrank the real clone, which has a longer path.

`CDB_NESTED_REPO_SKIP` in the environment sets the folder names to leave out, comma separated, in place of `scratch`; set it empty to leave out nothing. It adds at most 100 nested repos, and a failure in the lookup returns the normal list. The quick-open popup shows 15 results.

## Settings files

The extras keep their settings in the profile folder (`%APPDATA%\Claude`, or `%APPDATA%\Claude-<name>`):

- `claude-desktop-extra.json` is written by Settings → Extra.
- `claude-desktop-extra.jsonc` is yours to edit. Its keys are those of [docs/claude-desktop-extra.jsonc](claude-desktop-extra.jsonc).
- Your own themes go in `themes.d\`.

Save hand-edited files as **UTF-8 without a byte-order mark**: Notepad's default, or `Set-Content -Encoding utf8NoBOM` in PowerShell 7. Windows PowerShell 5.1's `>` and `Set-Content -Encoding UTF8` write encodings that some of these readers cannot parse.

## Logs

`%APPDATA%\Claude\logs\` (or `%APPDATA%\Claude-<name>\logs\`): `claude-patches.log` holds our lines (`[win-profiles]`, `[ExtraSettings]`, `[CustomThemes]`, `[custom-models]`, `[DiffViews]`, ...), `custom-models.log` the routed requests, `main.log` the app's own log.

## How it is built

`scripts/windows/build-windows.sh` runs on Linux, like the other packages:

1. Reads `https://downloads.claude.ai/releases/win32/<arch>/RELEASES` (what the official installer reads), downloads the full Squirrel `.nupkg` and checks its size and SHA1 against it.
2. Prepares the sources: `scripts/windows/prepare-sources.sh` copies the repo to a temp folder and applies the per-feature patches in `scripts/windows/overlay/` there, in name order (see [Staying in sync with upstream](#staying-in-sync-with-upstream)).
3. Extracts `app.asar` and the 3P setup window, and runs upstream's absorption probe (`scripts/check-upstream-absorbed.py`) on the pristine files over the Windows patch set only: a patch that changes nothing there means Anthropic now ships that feature on Windows itself, and the build fails until it is audited and taken out of `WINDOWS_PATCH_SET` (AGENTS.md Rule 4). Then it applies the Windows patch set from that copy:
   - `apply_patches.py --windows` runs the shared patches listed in `WINDOWS_PATCH_SET` (every core and community feature except the Linux window handling, the Quick Entry socket and the Linux profile URL routing), then everything in `patches/windows/`;
   - the allow-non-Anthropic-models patch of the 3P setup window runs on its files: since v4.29.0 they ship as `resources/ion-dist.asar`, which is extracted, patched and repacked to its place (older packages have a `resources/ion-dist` folder, patched in place). The strictness rules are the same as on Linux: a patch that does not match fails the build, and so does a layout that is neither of the two.
4. Repacks `app.asar` (same unpacked file set as Anthropic's, checked) and rewrites the asar integrity hash in `claude.exe`. On Windows, Electron's `EnableEmbeddedAsarIntegrityValidation` fuse is enforced, unlike on Linux: the exe refuses an archive whose header hash differs from the one it carries. `scripts/windows/asar_integrity.py` replaces that fixed-length hash in place, after checking that the old value matches the original archive. With the fuse on, Electron also aborts when it opens any other archive below the exe's folder whose record is missing or stale, so `ion-dist.asar`'s record is rewritten the same way (a package whose exe has none fails the build), and the build checks at the end that every record names its archive's hash. The exe is otherwise byte-identical; its Authenticode signature no longer verifies.
5. Drops the Squirrel updater (the build is portable and does not auto-update), checks that no path in the app is longer than 150 characters, packs the app as `app.zip` and zips it with `Install.cmd`, `Install-ClaudeExtra.ps1`, `README-Windows.txt` and `VERSION.txt`.

```bash
scripts/windows/build-windows.sh                    # current release, x64
scripts/windows/build-windows.sh --arch arm64
scripts/windows/build-windows.sh --nupkg AnthropicClaude-3.6556.2-full.nupkg --sha1 <SHA1>
```

Needs Node 24+, Nim with the `regex` package, `asar` (or `npx`), `curl`, `unzip` and `zip`. The **Build Windows** workflow (`.github/workflows/build-windows.yml`) builds both architectures, boots each on a Windows runner of its own architecture (x64 on `windows-latest`, arm64 on `windows-11-arm`) with a test profile (checking that the patched bundle loads and logs its startup lines), and publishes a release when run with `publish`. The build job runs on a self-hosted runner (labels `self-hosted`, `cde-build`) on the `atl-romboter` server, as its own `ghrunner` user with a CPU quota, and falls back to `ubuntu-24.04` when that runner is offline (the `pick-runner` job needs the `RUNNER_CHECK_TOKEN` secret, a fine-grained token with Administration: read on this repository; without it the fallback is always used); the smoke tests and the publish job stay on GitHub's runners. Outside contributors' workflow runs need the owner's approval (repository setting `all_external_contributors`).

The Windows version stream is not the Linux one (Windows usually ships first), so a Windows build can meet a bundle the patches were not yet re-fitted to; the build then fails like a Linux build would.

## Build and test locally

`scripts/windows/local-test.ps1` repeats the CI x64 build and smoke test on one Windows machine: it builds in WSL, then installs and boots the zip in Windows Sandbox.

One-time setup:

- WSL with Ubuntu, plus `sudo apt-get install -y build-essential zip unzip python3 xz-utils curl git`.
- Windows Sandbox (Windows 11 Pro). From an elevated PowerShell: `Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM`, then reboot.

```powershell
.\scripts\windows\local-test.ps1              # build (with the feature harnesses) + smoke test
.\scripts\windows\local-test.ps1 -SkipTests   # skip the harnesses
.\scripts\windows\local-test.ps1 -SkipBuild   # reuse dist-local\, only boot it in the Sandbox
.\scripts\windows\local-test.ps1 -BuildOnly   # build into dist-local\, no Sandbox boot
```

It builds from `git archive HEAD` (LF endings, a plain repo with your `origin`), so commit first; uncommitted edits are not built. The build takes about 3 minutes, mostly downloading Anthropic's package; the Sandbox boot about 1 more. The result is `dist-local\`, and the Sandbox's `claude-patches.log` is printed. It prints PASS or FAIL.

Limits: x64 only (no arm64), and the startup-line list in `scripts/windows/smoke-test.ps1` is a copy of the one in `build-windows.yml`; keep them in step. The feature harnesses have not been confirmed to run locally.

## Fast dev loop

`scripts/windows/dev-loop.sh` is for iterating on a patch or a `js/` module. It rebuilds the patched app in about 50 seconds (about 170 seconds the first time) instead of the 4 minutes `local-test.ps1` needs, and installs it for you to start.

```bash
scripts/windows/dev-loop.sh          # from WSL; from Git Bash run `export MSYS_NO_PATHCONV=1` first and use `wsl bash scripts/windows/dev-loop.sh`
scripts/windows/dev-loop.sh --ion    # also re-patch the inference setup window
```

Run `local-build.sh` once first: it installs the tools and fills the package cache the loop reuses. The loop then:

- reads your working tree, so there is nothing to commit (new files count unless git ignores them);
- keeps the unpacked official app (one per Anthropic version, newest cached package), the compiled Nim patches (only changed ones recompile) and the installed copy;
- swaps the new `app.asar` into `%LOCALAPPDATA%\claude-desktop-extra-dev\app` and rewrites the exe's integrity record in place.

It prints the command that starts the result: `...\app\claude.exe --profile=dev`. The `dev` profile keeps its data in `%APPDATA%\Claude-dev`, apart from your real one. Quit that instance before the next run; a running exe cannot be rewritten. `CDE_NUPKG=<file>` pins a package version and `CDE_DEV_DIR=<WSL path>` moves the install folder.

It skips the absorption probe, the feature harnesses, the zip and the installer, so a green loop does not prove the CI build is green. Run `local-test.ps1` before you push. A branch behind master fails at "apply patches" when Anthropic has shipped a newer version; merge master first.

## Staying in sync with upstream

This fork follows [patrickjaja/claude-desktop-extra](https://github.com/patrickjaja/claude-desktop-extra), which ships the Linux packages.

- **The fork only adds files.** Its few edits to upstream files are kept as per-feature patches in `scripts/windows/overlay/` (`10-build-plumbing` to `74-profile-window-title`) and applied to a copy at build time, never committed in place:
  - the `win32` gates of the shipped features;
  - the Windows Settings → Extra nav and Community list (`js/extra_settings_page.js`);
  - Windows fixes:
    - git resolved from PATH only, with no console window, in diff views;
    - native path joins in files quick open;
    - drive-letter project folders (`C:\work`, `C:/work`) in the Jira tracker;
    - the theme caption colors, BOM-tolerant config reads, and no app menu in the theme picker;
    - the Windows 3P folder;
  - `apply_patches.py --windows`, the `windows` category of `scripts/run-feature-tests.sh` and the `patches/windows` Makefile rule;
  - the Windows cases in the Extra settings DOM test.

  Custom models need no overlay any more: upstream took the fork's Windows changes for them (the `win32` gate and the 8.3 short path in [patrickjaja/claude-desktop-extra#295](https://github.com/patrickjaja/claude-desktop-extra/pull/295), the router accepting `claude.exe` in [#296](https://github.com/patrickjaja/claude-desktop-extra/pull/296)).

  So syncing master with upstream never conflicts. If upstream rewrites one of those lines, `prepare-sources.sh` fails loudly instead, naming the patch.
- **Automation:** the **Upstream Sync** workflow (`.github/workflows/upstream-sync.yml`) runs every 2 hours (at minute 51):
  1. looks for an open "Automatic update failed" issue (see the pause below);
  2. merges upstream into the branch `sync/upstream` and opens or updates a **pull request** into master, with a review report (changed code, added lines worth a look, and a prompt to paste into Claude). Nothing reaches master until you merge it. The PR runs Build Windows (build + boot on Windows) first, and merging it builds and publishes that merge commit;
  3. compares Anthropic's current Windows version (the `RELEASES` feed) with the newest `windows-v` release;
  4. when Anthropic's version is **higher** than the newest published one (or by hand with `force_build`), runs Build Windows from master with `publish`. An equal or lower Anthropic version never rebuilds, so a rollback on Anthropic's side cannot cause a rebuild on every run.

  Every publish is a new release. The first build of a version is `windows-v<version>`; a later build of the same version (a forced rebuild, or merging a PR) is `windows-v<version>-r2`, `-r3` and so on. The build records its revision in `resources/cde-revision.txt` (no file means revision 1), and the update notice compares `(version, revision)`, so an `-rN` release prompts users of the earlier build. Revisions never count as new Anthropic versions for the compare above. Merging any PR from a branch in this repository publishes its merge commit, except a PR that changes only `docs/`, `*.md` or `.github/` files; a PR from another fork never publishes.

  A failed check publishes nothing. The failure is reported in an issue (when Issues are enabled on the repo, otherwise in the run summary; GitHub also emails failed scheduled runs), with a ready-to-paste prompt for fixing it with Claude: it covers the fix, the PR into this fork's `master`, and the by-hand rebuild.

  **While that issue is open the workflow is paused.** It builds and merges nothing, so a broken build is not retried every 2 hours and the fork stays where it is while you fix it. The run summary says how far behind Anthropic and upstream it is. After the fix, run Upstream Sync by hand with `force_build` ticked: a successful run publishes and closes the issue. Closing the issue by hand also resumes the schedule. Without Issues enabled there is no pause flag, so a failed build retries on the next run.

  The upstream **Version Check** workflow is for the Linux packages, which this fork does not publish; it is disabled in the Actions tab (a repository setting, so the sync does not turn it back on). New Windows versions are found by Upstream Sync.
- **Workflow files:** syncing upstream commits that change `.github/workflows/` needs a token with the workflow permission. Add a fine-grained personal access token as the `SYNC_TOKEN` repository secret (this repository only; Contents and Workflows: read and write).
- **Changing the overlay:**
  1. run `scripts/windows/prepare-sources.sh /tmp/src`;
  2. edit the files in `/tmp/src`;
  3. run `scripts/windows/regen-overlay.sh /tmp/src`. A new modified file must be added to its `group()` map, or the script fails.

## Release safeguards

- **Publishing:** the publish job runs automatically once the build and both smoke tests pass; there is no approval gate. A failed build or smoke test publishes nothing and opens the "Automatic update failed" issue.
- **Anthropic's signature:** CI keeps the original `claude.exe` and the Windows smoke test fails unless it has a valid Authenticode signature from Anthropic, PBC. Our patched exe is unsigned.
- **Update notice:** the build stamps the update notice with the repository it runs in (`GITHUB_REPOSITORY`, or the origin remote), so a fork's users are pointed at the fork's releases.
