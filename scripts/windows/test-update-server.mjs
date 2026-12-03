#!/usr/bin/env node
/*
 * test-update-server.mjs - a stand-in for this fork's GitHub releases, to try the
 * in-app updater (js/windows_update_notice_main.js) without publishing anything.
 *
 *   node scripts/windows/test-update-server.mjs <dir-or-zip>... [--port 8765]
 *        [--bad-hash] [--no-sha-asset]
 *
 * Give it built release zips (dist/claude-desktop-extra-<version>[-rN]-windows-<arch>.zip,
 * from scripts/windows/build-windows.sh or local-test.ps1 -BuildOnly), or folders
 * holding them. Each version becomes a release `windows-v<version>`, listing the
 * zip and its .sha256 (the build's own file, else computed here) as assets.
 *
 * Then start an installed build with:
 *   CDB_UPDATE_TEST_URL=http://127.0.0.1:8765   (loopback http only)
 * and use Help > Check for Updates. Unset it and the app talks to GitHub again.
 *
 *   --bad-hash       serve a wrong SHA-256: the app must refuse the download
 *   --no-sha-asset   leave the .sha256 out of the asset list: the app must refuse
 */
import http from "node:http";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const port = Number(opt("--port", 8765));
const skip = new Set([args.indexOf("--port") + 1].filter((i) => i > 0));
const inputs = args.filter((a, i) => !a.startsWith("--") && !skip.has(i));
if (!inputs.length) {
  console.error("usage: test-update-server.mjs <dir-or-zip>... [--port N] [--bad-hash] [--no-sha-asset]");
  process.exit(2);
}

const ZIP_RE = /^claude-desktop-extra-(.+)-windows-(x64|arm64)\.zip$/;
const zips = new Map(); // file name -> { path, name, tag, sha }
for (const input of inputs) {
  const p = resolve(input);
  const files = statSync(p).isDirectory() ? readdirSync(p).map((f) => join(p, f)) : [p];
  for (const f of files) {
    const m = ZIP_RE.exec(basename(f));
    if (m) zips.set(basename(f), { path: f, name: basename(f), tag: "windows-v" + m[1] });
  }
}
if (!zips.size) { console.error("no claude-desktop-extra-<version>-windows-<arch>.zip found"); process.exit(1); }

async function sha256(file) {
  const h = createHash("sha256");
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest("hex");
}
for (const z of zips.values()) {
  const side = z.path + ".sha256";
  const m = existsSync(side) && /^([0-9a-f]{64})\b/i.exec(readFileSync(side, "utf8"));
  z.sha = m ? m[1] : await sha256(z.path);
  if (flag("--bad-hash")) z.sha = "0".repeat(64);
}

const tags = [...new Set([...zips.values()].map((z) => z.tag))];
const releases = tags.map((tag) => ({
  tag_name: tag, draft: false, prerelease: false,
  assets: [...zips.values()].filter((z) => z.tag === tag)
    .flatMap((z) => (flag("--no-sha-asset") ? [z.name] : [z.name, z.name + ".sha256"])).map((name) => ({ name }))
}));

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  console.log(new Date().toISOString().slice(11, 19), req.method, url.pathname);
  if (url.pathname === "/releases") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(releases));
  }
  const m = /^\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (m) {
    const zipName = m[2].replace(/\.sha256$/, "");
    const z = zips.get(zipName);
    if (z && z.tag === m[1]) {
      if (m[2].endsWith(".sha256")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end(z.sha + "  " + z.name + "\n");
      }
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": statSync(z.path).size });
      return createReadStream(z.path).pipe(res);
    }
  }
  res.writeHead(404); res.end("not found");
}).listen(port, "127.0.0.1", () => {
  console.log("Serving " + [...zips.keys()].join(", "));
  console.log("Start the app with:  CDB_UPDATE_TEST_URL=http://127.0.0.1:" + port);
});
