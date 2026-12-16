# @patch-target: app.asar.contents/.vite/build/index.js
# @patch-type: nim
#
# Opt-in (default OFF): cache warmer. Sends one tiny turn to an idle Code session shortly before
# its prompt cache would lapse, under two user-set caps. Switch and caps: Settings -> Extra ->
# Community Features (key cacheWarm = {enabled, hours, rewrites}), read live through
# globalThis.__cdbCacheWarmConfig() from js/extra_settings_main.js; absent or off = inert.
#
# After install it also seeds the warmer from the sessions' transcripts (js/cache_warm_seed.js), once,
# 5 s later, so a restart does not forget a cache that is still alive.
#
# Two sub-patches, each anchor must match exactly once:
#   A  the session-manager register function (found through its export key
#      `_registerClaudeCodeSessionManager:()=>NAME`): at the start of the body builds the policy helper
#      js/cache_warm.js around the manager and stores it in globalThis.__cdbCacheWarm.
#   B  the cycle-close helper (`function NAME(S,{health:H,...usage:U,...turnCompleted:T=!1,...}){`):
#      at the start of the body, a healthy completed turn with a pending cycle reports (session id, usage, the cycle's
#      userMessageUuid) to the helper, inside try/catch so nothing it throws reaches upstream.
# Idempotency asserts the exact injected end states, rebuilt from the identifiers they were
# written with.
import std/[os, strutils]
import regex

const helper = staticRead("../../js/cache_warm.js")
const seeds = staticRead("../../js/cache_warm_seed.js")

const pokeText = "(cache keep-alive: reply with the single word ok)"
proc diag(name: string): string =
  "globalThis.__cdbDiag?.(\"[cache-warm] \"+String(" & name & "))"

proc installFor(manager: string): string =
  "try{globalThis.__cdbCacheWarm?.stopAll();const __cdbCwS=(" & seeds &
    ")({fs:require(\"node:fs\"),path:require(\"node:path\"),now:Date.now," &
    "get userData(){return require(\"electron\").app.getPath(\"userData\")}," &
    "get configDir(){return process.env.CLAUDE_CONFIG_DIR||require(\"node:path\").join(require(\"node:os\").homedir(),\".claude\")}});" &
    "globalThis.__cdbCacheWarm=(" & helper &
    ")({now:Date.now,setTimer:(f,ms)=>{const t=setTimeout(f,ms);t.unref?.();return t}," &
    "refine:i=>{const t=setTimeout(()=>{try{const c=__cdbCwS.one(i);if(c)globalThis.__cdbCacheWarm?.refine(i,c.usage,c.at)}catch(__cdbCwE4){" & diag("__cdbCwE4") & "}},3000);t.unref?.()}," &
    "clearTimer:t=>clearTimeout(t),config:()=>globalThis.__cdbCacheWarmConfig?.()??{enabled:false}," &
    "newUuid:()=>require(\"node:crypto\").randomUUID(),log:l=>globalThis.__cdbDiag?.(l)," &
    "isOff:i=>globalThis.__cdbCwIsOff?.(i)===true,changed:()=>globalThis.__cdbCwChanged?.()," &
    "sendPoke:async(i,u)=>{const v=await " & manager &
    ".getSession(i);if(!v||v.isArchived)return{delivered:false,reason:\"gone\"};" &
    "if(v.isRunning||v.turnRunning)return{delivered:false,reason:\"busy\"};return await " & manager &
    ".sendMessage(i,\"" & pokeText &
    "\",void 0,{origin:{kind:\"auto-continuation\"},initiator:\"cache-warm\",messageUuid:u})}});" &
    "{let n=0;const w=()=>globalThis.__cdbDiag?globalThis.__cdbDiag(\"[cache-warm] installed\"):n++<60&&setTimeout(w,500);w()}" &
    "{const t=setTimeout(()=>{try{const L=__cdbCwS.load();for(const x of L)globalThis.__cdbCacheWarm?.seed(x.id,x.usage,x.at);" &
    "globalThis.__cdbDiag?.(\"[cache-warm] seeded \"+L.length)}catch(__cdbCwE3){" & diag("__cdbCwE3") & "}},5000);t.unref?.()}" &
    "}catch(__cdbCwE1){" &
    diag("__cdbCwE1") & "}"

proc hookFor(session, health, usage, completed: string): string =
  "if(" & completed & "&&" & health & "===\"healthy\"&&" & session & ".pendingCycle)try{globalThis.__cdbCacheWarm?.turnEnded(" &
    session & ".sessionId," & usage & "," & session & ".pendingCycle?.userMessageUuid)}catch(__cdbCwE2){" &
    diag("__cdbCwE2") & "}"

proc escaped(name: string): string =
  name.replace("$", "\\$")

let exportRe = re2"_registerClaudeCodeSessionManager:\(\)=>([\w$]+)"
const cycleHeader =
  """function ([\w$]+)\(([\w$]+),\{health:([\w$]+),(?:[\w$]+:[\w$]+,){0,12}usage:([\w$]+),[^}]*?turnCompleted:([\w$]+)=!1,[^}]*\}\)\{"""

proc fail(message: string) =
  raise newException(ValueError, "cache-warm: " & message & "; re-audit")

# A: returns the patched text and whether the exact end state was already there.
proc registerSite(s: string, present: var bool): string =
  let exports = s.findAll(exportRe)
  if exports.len != 1:
    fail("register export count " & $exports.len & ", expected 1")
  var name = escaped(s[exports[0].group(0)])
  # 19.28495: the export is an alias (`VPs=RPs`, one declarator of a `var`), the function keeps
  # its own name; follow the alias when no function carries the exported name.
  if s.findAll(re2("function " & name & """\(([\w$]+)\)\{""")).len == 0:
    let aliases = s.findAll(re2("[,;]" & name & """=([\w$]+)[,;]"""))
    if aliases.len == 1:
      name = escaped(s[aliases[0].group(0)])
  # 18.57950: the body is `Sos(),qzn(e),Dos.set(e)` (the manager goes into a store, no `VAR=E;`
  # statement any more), so the install goes in at the very start of the body.
  let sites = s.findAll(re2("function " & name & """\(([\w$]+)\)\{"""))
  if sites.len != 1:
    fail("register function count " & $sites.len & ", expected 1")
  let m = sites[0]
  let manager = s[m.group(0)]
  let whole = s[m.boundaries]
  # Already installed: the exact install text exactly once, in this function's body. Another
  # patch may have put its own code between the body start and ours, so look past the start.
  # ponytail: "in this function" is a 20000-char window after its head; tighten if a patch ever
  # injects more than that here.
  if "__cdbCacheWarm?.stopAll()" in s:
    let install = installFor(manager)
    let at = s.find(install)
    if s.count(install) != 1 or at < m.boundaries.b or at - m.boundaries.a > 20000:
      fail("install differs from this build")
    present = true
    return s
  let bodyEnd = s.find('}', m.boundaries.b)
  let body = s[m.boundaries.b + 1 ..< (if bodyEnd < 0: s.len else: bodyEnd)]
  if body.len > 200 or not (body.contains(".set(" & manager & ")") or body.contains("=" & manager)):
    fail("register function no longer stores its argument")
  s[0 ..< m.boundaries.b + 1] & installFor(manager) & s[m.boundaries.b + 1 .. ^1]

# B
proc cycleSite(s: string, present: var bool): string =
  let sites = s.findAll(re2(cycleHeader))
  if sites.len != 1:
    fail("cycle-close header count " & $sites.len & ", expected 1")
  let m = sites[0]
  let whole = s[m.boundaries]
  let hook = hookFor(s[m.group(1)], s[m.group(2)], s[m.group(3)], s[m.group(4)])
  if s.find(whole & "if(") == m.boundaries.a and s.count(whole & hook) == 1:
    present = true
    return s
  if "__cdbCacheWarm?.turnEnded(" in s:
    fail("hook present but differs from this build")
  s[0 ..< m.boundaries.b + 1] & hook & s[m.boundaries.b + 1 .. ^1]

proc apply*(input: string): string =
  const EXPECTED_PATCHES = 2 # A, B
  var patchesApplied = 0
  var aPresent, bPresent = false
  result = registerSite(input, aPresent)
  inc patchesApplied
  result = cycleSite(result, bPresent)
  inc patchesApplied
  if patchesApplied != EXPECTED_PATCHES:
    echo "  [FAIL] Only " & $patchesApplied & "/" & $EXPECTED_PATCHES & " patches applied"
    quit(1)
  if aPresent and bPresent:
    echo "  [OK] cache-warm install and turn hook already present"
  else:
    echo "  [OK] cache-warm install and turn hook applied"

when isMainModule:
  if paramCount() != 1:
    quit("Usage: add_cache_warm <bundle.js>", 1)
  let file = paramStr(1)
  writeFile(file, apply(readFile(file)))
