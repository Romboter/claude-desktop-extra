// Embedded as an expression by patches/windows/add_cache_warm.nim. Reads what the warmer cannot see
// itself from the Code sessions' transcripts (<config dir>/projects/<cwd slug>/<cliSessionId>.jsonl):
// a session's last real API call, i.e. its usage (cache tier included), the moment it finished and
// the moment its request STARTED (the cache lifetime is counted from the start, so the generation
// time of the call is part of it). Two uses: load() after a restart, to seed the warmer with the
// sessions active in the last two hours; one(id) a moment after a live turn, to correct its expiry
// to the request's start. Everything it touches comes in through `deps`; it never throws.
(function __cdbCacheWarmSeeds(deps) {
  const { fs, path } = deps;
  const RECENT = 2 * 3600000, OLD = 6 * 3600000, TAIL = 1 << 20; // OLD: older calls are not worth showing

  const total = u => ((u && u.input_tokens) || 0) + ((u && u.cache_read_input_tokens) || 0) +
    ((u && u.cache_creation_input_tokens) || 0);

  // The last main-thread assistant line with usage in the last TAIL bytes of the file, with the
  // start of its request: the api-request line just before the request's first line (none found:
  // startedAt stays undefined). Null when there is no such call.
  function lastCall(file) {
    let fd, call = null;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size, len = Math.min(size, TAIL), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!call) {
          if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) continue;
          let o; try { o = JSON.parse(line); } catch (ignored) { continue; } // the cut first line, say
          const at = Date.parse(o.timestamp);
          if (o.type === "assistant" && !o.isSidechain && o.message && total(o.message.usage) > 0 && at > 0) {
            call = { usage: o.message.usage, at, startedAt: undefined, rid: o.requestId };
          }
        } else if (line.includes('"type":"api-request"')) {
          let o; try { o = JSON.parse(line); } catch (ignored) { break; }
          const t = Date.parse(o.timestamp);
          if (t > 0 && t <= call.at) call.startedAt = t;
          break;
        } else if (call.rid && line.includes('"type":"assistant"') && !line.includes(call.rid)) {
          break; // another request's lines in between: its start is not this one's
        }
      }
    } catch (ignored) {
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (ignored) {} }
    return call;
  }

  // <config dir>/projects/<cwd with every non-alphanumeric as "-">/<cli id>.jsonl; if the slug rule
  // ever differs, look for the file in every project folder.
  function transcript(cwd, cli) {
    const projects = path.join(deps.configDir, "projects"), name = cli + ".jsonl";
    const direct = path.join(projects, String(cwd || "").replace(/[^a-zA-Z0-9]/g, "-"), name);
    if (fs.existsSync(direct)) return direct;
    for (const dir of fs.readdirSync(projects)) {
      const file = path.join(projects, dir, name);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  // The calls of the sessions whose record is `only` (one id) or any non-archived one (null).
  function calls(only) {
    const out = [];
    try {
      const root = path.join(deps.userData, "claude-code-sessions"), now = deps.now();
      for (const a of fs.readdirSync(root)) for (const b of fs.readdirSync(path.join(root, a))) {
        for (const f of fs.readdirSync(path.join(root, a, b))) {
          if (!/^local_[\w-]+\.json$/.test(f) || (only && f !== only + ".json")) continue;
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(root, a, b, f), "utf8").replace(/^\uFEFF/, ""));
            const cli = rec.lastAssistantCliSessionId || rec.cliSessionId;
            if (rec.isArchived || typeof rec.sessionId !== "string" || typeof cli !== "string") continue;
            const jsonl = transcript(rec.cwd, cli);
            if (!jsonl || now - fs.statSync(jsonl).mtimeMs > RECENT) continue; // the session's own file is rarely rewritten
            const call = lastCall(jsonl);
            if (call && now - call.at < OLD) out.push({ id: rec.sessionId, usage: call.usage, end: call.at, at: call.startedAt ?? call.at });
          } catch (ignored) {}
        }
      }
    } catch (ignored) {}
    return out;
  }

  // `at` is the moment the cache clock started: the request's start when the transcript has it.
  return { load: () => calls(null), one: id => calls(id)[0] };
})
