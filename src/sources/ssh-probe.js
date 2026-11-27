"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const CHUNK_GZ_BYTES = 384 * 1024;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function statInfo(p) {
  const st = fs.statSync(p, { bigint: true });
  const mtimeNs = st.mtimeNs != null ? BigInt(st.mtimeNs) : BigInt(Math.round(Number(st.mtimeMs) * 1e6));
  return { size: Number(st.size), mtimeNs };
}

function expandHome(p, home) {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function walkFiles(root, exts, maxDepth = 6) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.name === "node_modules") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (e.isFile() && exts.some((ext) => e.name.endsWith(ext))) {
        out.push(full);
      }
    }
  }
  return out;
}

function discover(home, env, toolsFilter) {
  const allow = (t) => !toolsFilter || toolsFilter.includes(t);
  const envPath = (vName, relDef) =>
    env[vName] ? expandHome(env[vName], home) : path.join(home, relDef);
  const items = [];

  if (allow("claude")) {
    const root = env.CLAUDE_CONFIG_DIR
      ? path.join(expandHome(env.CLAUDE_CONFIG_DIR, home), "projects")
      : path.join(home, ".claude", "projects");
    for (const p of walkFiles(root, [".jsonl"], 4)) {
      items.push(["claude", p, "delta"]);
    }
  }
  if (allow("codex")) {
    const ch = envPath("CODEX_HOME", ".codex");
    for (const sub of ["sessions", "archived_sessions"]) {
      for (const p of walkFiles(path.join(ch, sub), [".jsonl", ".jsonl.zst", ".jsonl.zstd"], 5)) {
        if (path.basename(p).startsWith("rollout-")) items.push(["codex", p, "full"]);
      }
    }
  }
  if (allow("kimi")) {
    const kroots = env.KIMI_CODE_HOME
      ? [path.join(expandHome(env.KIMI_CODE_HOME, home), "sessions")]
      : [path.join(home, ".kimi-code", "sessions"), path.join(home, ".kimi", "sessions")];
    for (const kr of kroots) {
      let wsList = [];
      try {
        wsList = fs.readdirSync(kr, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ws of wsList) {
        if (!ws.isDirectory()) continue;
        const wsp = path.join(kr, ws.name);
        let sessList = [];
        try {
          sessList = fs.readdirSync(wsp, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const s of sessList) {
          if (!s.isDirectory()) continue;
          const agRoot = path.join(wsp, s.name, "agents");
          let ags = [];
          try {
            ags = fs.readdirSync(agRoot, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const ag of ags) {
            if (!ag.isDirectory()) continue;
            const wp = path.join(agRoot, ag.name, "wire.jsonl");
            if (fs.existsSync(wp)) items.push(["kimi", wp, "full"]);
          }
        }
      }
    }
  }
  if (allow("dsh")) {
    const dh = envPath("DSH_HOME", ".dsh");
    for (const p of walkFiles(path.join(dh, "sessions"), ["session.v4.jsonl.zstd", "session.v4.jsonl"], 3)) {
      const b = path.basename(p);
      if (b === "session.v4.jsonl.zstd" || b === "session.v4.jsonl") {
        items.push(["dsh", p, "delta"]);
      }
    }
  }
  if (allow("omp")) {
    const root = env.PI_CODING_AGENT_DIR
      ? path.join(expandHome(env.PI_CODING_AGENT_DIR, home), "sessions")
      : path.join(home, ".omp", "agent", "sessions");
    for (const p of walkFiles(root, [".jsonl"], 4)) items.push(["omp", p, "delta"]);
  }
  if (allow("pi")) {
    const root = env.PI_CODING_AGENT_SESSION_DIR
      ? expandHome(env.PI_CODING_AGENT_SESSION_DIR, home)
      : path.join(home, ".pi", "agent", "sessions");
    for (const p of walkFiles(root, [".jsonl"], 4)) items.push(["pi", p, "delta"]);
  }
  if (allow("agy")) {
    const roots = env.ANTIGRAVITY_CLI_HOME
      ? [path.join(expandHome(env.ANTIGRAVITY_CLI_HOME, home), "brain")]
      : [
          path.join(home, ".gemini", "antigravity-cli", "brain"),
          path.join(home, ".gemini", "antigravity", "brain"),
        ];
    for (const ar of roots) {
      let sids = [];
      try {
        sids = fs.readdirSync(ar, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sid of sids) {
        if (!sid.isDirectory()) continue;
        const sdir = path.join(ar, sid.name);
        for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const tp = path.join(sdir, ".system_generated", "logs", name);
          if (fs.existsSync(tp)) {
            items.push(["agy", tp, "delta"]);
            break;
          }
        }
        let subs = [];
        try {
          subs = fs.readdirSync(sdir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subs) {
          if (!sub.isDirectory() || sub.name === ".system_generated") continue;
          for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
            const tp = path.join(sdir, sub.name, ".system_generated", "logs", name);
            if (fs.existsSync(tp)) {
              items.push(["agy", tp, "delta"]);
              break;
            }
          }
        }
      }
    }
  }
  if (allow("zcode")) {
    const zp = path.join(envPath("ZCODE_HOME", ".zcode"), "cli", "db", "db.sqlite");
    if (fs.existsSync(zp)) items.push(["zcode", zp, "sqlite"]);
  }
  if (allow("gemini")) {
    const root = path.join(envPath("GEMINI_CLI_HOME", ".gemini"), "tmp");
    for (const p of walkFiles(root, [".json", ".jsonl"], 3)) {
      if (path.basename(p).startsWith("session-") && path.basename(path.dirname(p)) === "chats") {
        items.push(["gemini", p, "full"]);
      }
    }
  }
  if (allow("copilot")) {
    const sdir = path.join(envPath("COPILOT_HOME", ".copilot"), "session-state");
    try {
      for (const d of fs.readdirSync(sdir, { withFileTypes: true })) {
        if (d.isDirectory()) {
          const ep = path.join(sdir, d.name, "events.jsonl");
          if (fs.existsSync(ep)) items.push(["copilot", ep, "delta"]);
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (allow("codebuddy")) {
    const root = path.join(envPath("CODEBUDDY_HOME", ".codebuddy"), "projects");
    for (const p of walkFiles(root, [".jsonl"], 4)) items.push(["codebuddy", p, "delta"]);
  }
  if (allow("opencode")) {
    const op = path.join(envPath("OPENCODE_DATA_HOME", ".local/share/opencode"), "opencode.db");
    if (fs.existsSync(op)) items.push(["opencode", op, "sqlite"]);
  }
  return items;
}

function readRange(p, offset) {
  if (!offset) return fs.readFileSync(p);
  const st = fs.statSync(p);
  const len = Math.max(0, st.size - offset);
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(p, "r");
  try {
    let pos = 0;
    while (pos < len) {
      const n = fs.readSync(fd, buf, pos, len - pos, offset + pos);
      if (n === 0) break;
      pos += n;
    }
    return pos === len ? buf : buf.subarray(0, pos);
  } finally {
    fs.closeSync(fd);
  }
}

function streamPayload(fileId, rawBuf, header) {
  const gz = zlib.gzipSync(rawBuf, { level: 6 });
  if (gz.length <= CHUNK_GZ_BYTES) {
    emit({ ...header, t: "file", gz: gz.toString("base64") });
    return gz.length;
  }
  emit({ ...header, t: "file_start", id: fileId });
  for (let off = 0; off < gz.length; off += CHUNK_GZ_BYTES) {
    emit({ t: "chunk", id: fileId, b64: gz.subarray(off, off + CHUNK_GZ_BYTES).toString("base64") });
  }
  emit({ t: "file_end", id: fileId });
  return gz.length;
}

function main() {
  const req = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const cursors = req.cursors || {};
  const env = req.env || {};
  const toolsFilter = req.tools || null;
  const maxBytes = Number(req.maxBytes || 16 * 1024 * 1024);
  const force = Boolean(req.force);
  const home = os.homedir();
  const discovered = discover(home, env, toolsFilter);

  const changed = [];
  for (const [tool, absPath, scanMode] of discovered) {
    try {
      let { size, mtimeNs } = statInfo(absPath);
      if (scanMode === "sqlite") {
        for (const sfx of ["-wal", "-shm"]) {
          const sp = absPath + sfx;
          if (fs.existsSync(sp)) {
            const sst = statInfo(sp);
            size += sst.size;
            if (sst.mtimeNs > mtimeNs) mtimeNs = sst.mtimeNs;
          }
        }
      }
      let rel = path.relative(home, absPath).replace(/\\/g, "/");
      rel = rel.startsWith("..") ? `${tool}:${absPath}` : `${tool}/${rel}`;
      const c = force ? null : cursors[rel];
      if (c && String(c.lastModifiedNs) === mtimeNs.toString() && Number(c.fileSize) === size) {
        continue;
      }
      changed.push({ mtimeNs, tool, rel, absPath, scanMode, size, c });
    } catch {
      /* ignore */
    }
  }

  changed.sort((a, b) => (b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1 : 0));
  let sentBytes = 0;
  let sentFiles = 0;
  let deferred = 0;

  for (let idx = 0; idx < changed.length; idx++) {
    if (sentFiles > 0 && sentBytes >= maxBytes) {
      deferred = changed.length - idx;
      break;
    }
    const it = changed[idx];
    try {
      if (it.scanMode === "sqlite") {
        const bundle = {
          main: fs.readFileSync(it.absPath).toString("base64"),
          wal: fs.existsSync(it.absPath + "-wal")
            ? fs.readFileSync(it.absPath + "-wal").toString("base64")
            : null,
          shm: fs.existsSync(it.absPath + "-shm")
            ? fs.readFileSync(it.absPath + "-shm").toString("base64")
            : null,
        };
        const raw = Buffer.from(JSON.stringify(bundle), "utf8");
        sentBytes += streamPayload(idx + 1, raw, {
          tool: it.tool,
          rel: it.rel,
          abs: it.absPath,
          scanMode: it.scanMode,
          mode: "sqlite-bundle",
          baseOffset: 0,
          size: it.size,
          mtimeNs: it.mtimeNs.toString(),
        });
      } else {
        const prevOff = it.c ? Number(it.c.byteOffset || 0) : 0;
        const canDelta = it.scanMode === "delta" && prevOff > 0 && it.size >= prevOff;
        const baseOffset = canDelta ? prevOff : 0;
        const raw = readRange(it.absPath, baseOffset);
        sentBytes += streamPayload(idx + 1, raw, {
          tool: it.tool,
          rel: it.rel,
          abs: it.absPath,
          scanMode: it.scanMode,
          mode: canDelta ? "delta" : "full",
          baseOffset,
          size: it.size,
          mtimeNs: it.mtimeNs.toString(),
        });
      }
      sentFiles += 1;
    } catch (err) {
      emit({ t: "warn", rel: it.rel, error: err?.message || String(err) });
    }
  }

  emit({
    t: "meta",
    home,
    hostname: os.hostname(),
    discovered: discovered.length,
    changed: changed.length,
    sent: sentFiles,
    deferred,
    bytesGz: sentBytes,
  });
}

main();
