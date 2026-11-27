"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { TOOLS } = require("../tools");

function parseJsonState(str) {
  if (!str || typeof str !== "string" || !str.startsWith("{")) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  if (!items || items.length === 0) return [];
  const res = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      res[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return res;
}

/** Query installed WSL distribution names via Windows Registry without waking stopped VMs. */
function listInstalledWslDistros() {
  try {
    const out = execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss",
        "/s",
        "/v",
        "DistributionName",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 5000 }
    );
    const distros = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/DistributionName\s+REG_\w+\s+(.+)/i);
      if (m && m[1].trim()) distros.push(m[1].trim());
    }
    return distros;
  } catch {
    return [];
  }
}

/** Query currently running WSL distributions without starting stopped ones. */
function listRunningWslDistros() {
  try {
    const out = execFileSync("wsl.exe", ["-l", "-q", "--running"], {
      encoding: "utf8",
      env: { ...process.env, WSL_UTF8: "1" },
      windowsHide: true,
      timeout: 5000,
    });
    return out
      .replace(/\0/g, "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function discoverWslHomes({ distro = null, onlyRunning = true, user = null } = {}) {
  const candidates = onlyRunning
    ? listRunningWslDistros()
    : listInstalledWslDistros();
  const filtered = distro
    ? candidates.filter((d) => d.toLowerCase() === distro.toLowerCase())
    : candidates;

  const homes = [];
  for (const dist of filtered) {
    const uncRoot = `\\\\wsl.localhost\\${dist}`;
    if (user) {
      const uHome = user === "root" ? path.join(uncRoot, "root") : path.join(uncRoot, "home", user);
      if (fs.existsSync(uHome)) {
        homes.push({ distro: dist, user, homeRoot: uHome });
      }
      continue;
    }

    const homeBase = path.join(uncRoot, "home");
    try {
      const ents = await fsp.readdir(homeBase, { withFileTypes: true });
      for (const e of ents) {
        if (e.isDirectory() && !e.name.startsWith(".")) {
          homes.push({
            distro: dist,
            user: e.name,
            homeRoot: path.join(homeBase, e.name),
          });
        }
      }
    } catch {
      /* ignore inaccessible /home */
    }
    const rootHome = path.join(uncRoot, "root");
    try {
      const st = await fsp.stat(rootHome);
      if (st.isDirectory()) {
        homes.push({ distro: dist, user: "root", homeRoot: rootHome });
      }
    } catch {
      /* ignore */
    }
  }
  return homes;
}

async function walkJsonlGeneric(rootDir, { exts = [".jsonl"], maxDepth = 6 } = {}) {
  const results = [];
  let levelDirs = [{ dir: rootDir, depth: 0 }];
  while (levelDirs.length > 0) {
    const nextDirs = [];
    await mapLimit(levelDirs, 24, async ({ dir, depth }) => {
      let ents;
      try {
        ents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        if (e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) nextDirs.push({ dir: full, depth: depth + 1 });
        } else if (e.isFile() && exts.some((ext) => e.name.endsWith(ext))) {
          results.push(full);
        }
      }
    });
    levelDirs = nextDirs;
  }
  return results;
}

async function discoverToolFilesForHome(homeRoot, enabledTools = null, env = {}) {
  const allow = (id) => !enabledTools || enabledTools.includes(id);
  const resolvedRoot = (tool, relDefault) => {
    const ev = tool.envVar && env[tool.envVar];
    if (ev) return ev.startsWith("/") ? path.join(homeRoot, "..", "..", ev) : path.join(homeRoot, ev);
    return path.join(homeRoot, relDefault);
  };

  const candidates = [];

  if (allow("claude")) {
    const root = resolvedRoot(TOOLS.claude, ".claude/projects");
    const files = await walkJsonlGeneric(root, { exts: [".jsonl"], maxDepth: 6 });
    for (const f of files) candidates.push({ tool: "claude", absPath: f });
  }

  if (allow("codex")) {
    const codexHome =
      TOOLS.codex.envVar && env[TOOLS.codex.envVar]
        ? env[TOOLS.codex.envVar]
        : path.join(homeRoot, ".codex");
    for (const sub of ["sessions", "archived_sessions"]) {
      const files = await walkJsonlGeneric(path.join(codexHome, sub), {
        exts: [".jsonl", ".jsonl.zst", ".jsonl.zstd"],
        maxDepth: 5,
      });
      for (const f of files) {
        if (path.basename(f).startsWith("rollout-")) {
          candidates.push({ tool: "codex", absPath: f });
        }
      }
    }
  }

  if (allow("kimi")) {
    for (const relRoot of [".kimi-code/sessions", ".kimi/sessions"]) {
      const root = path.join(homeRoot, relRoot);
      let wsDirs;
      try {
        wsDirs = (await fsp.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory());
      } catch {
        continue;
      }
      const agentDirs = [];
      await mapLimit(wsDirs, 16, async (ws) => {
        const wsPath = path.join(root, ws.name);
        const sessEnts = await fsp.readdir(wsPath, { withFileTypes: true }).catch(() => []);
        for (const s of sessEnts) {
          if (s.isDirectory()) agentDirs.push(path.join(wsPath, s.name, "agents"));
        }
      });
      await mapLimit(agentDirs, 32, async (agDir) => {
        const ents = await fsp.readdir(agDir, { withFileTypes: true }).catch(() => []);
        for (const a of ents) {
          if (a.isDirectory()) {
            candidates.push({
              tool: "kimi",
              absPath: path.join(agDir, a.name, "wire.jsonl"),
            });
          }
        }
      });
    }
  }

  if (allow("dsh")) {
    const root = path.join(homeRoot, ".dsh/sessions");
    const files = await walkJsonlGeneric(root, {
      exts: ["session.v4.jsonl.zstd", "session.v4.jsonl"],
      maxDepth: 3,
    });
    for (const f of files) {
      const base = path.basename(f);
      if (base === "session.v4.jsonl.zstd" || base === "session.v4.jsonl") {
        candidates.push({ tool: "dsh", absPath: f });
      }
    }
  }

  if (allow("omp")) {
    const root = path.join(homeRoot, ".omp/agent/sessions");
    const files = await walkJsonlGeneric(root, { exts: [".jsonl"], maxDepth: 4 });
    for (const f of files) candidates.push({ tool: "omp", absPath: f });
  }

  if (allow("pi")) {
    const root = path.join(homeRoot, ".pi/agent/sessions");
    const files = await walkJsonlGeneric(root, { exts: [".jsonl"], maxDepth: 4 });
    for (const f of files) candidates.push({ tool: "pi", absPath: f });
  }

  if (allow("agy")) {
    const agyRoots = [
      path.join(homeRoot, ".gemini", "antigravity-cli", "brain"),
      path.join(homeRoot, ".gemini", "antigravity", "brain"),
    ];
    // Discover T3 Code isolated ACP profiles (`~/.t3/userdata/providers/antigravity/<inst>/antigravity-acp/brain`)
    const t3AgBase = path.join(homeRoot, ".t3", "userdata", "providers", "antigravity");
    try {
      for (const inst of await fsp.readdir(t3AgBase, { withFileTypes: true })) {
        if (inst.isDirectory()) {
          agyRoots.push(path.join(t3AgBase, inst.name, "antigravity-acp", "brain"));
        }
      }
    } catch {
      /* no t3 */
    }
    for (const root of agyRoots) {
      const appRoot = path.dirname(root);
      const sessEnts = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
      await mapLimit(
        sessEnts.filter((d) => d.isDirectory()),
        32,
        async (d) => {
          const sessDir = path.join(root, d.name);
          const convDb = path.join(appRoot, "conversations", `${d.name}.db`);
          for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
            const p = path.join(sessDir, ".system_generated", "logs", name);
            try {
              const st = await fsp.stat(p, { bigint: true });
              if (st.isFile()) {
                candidates.push({ tool: "agy", absPath: p, stat: st, nativeDbPath: convDb });
                break;
              }
            } catch {
              /* try next */
            }
          }
          // Subagents nested inside session folder
          const sub = await fsp.readdir(sessDir, { withFileTypes: true }).catch(() => []);
          for (const s of sub) {
            if (!s.isDirectory() || s.name === ".system_generated") continue;
            const subConvDb = path.join(appRoot, "conversations", `${s.name}.db`);
            for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
              const p = path.join(sessDir, s.name, ".system_generated", "logs", name);
              try {
                const st = await fsp.stat(p, { bigint: true });
                if (st.isFile()) {
                  candidates.push({
                    tool: "agy",
                    absPath: p,
                    stat: st,
                    nativeDbPath: fs.existsSync(subConvDb) ? subConvDb : convDb,
                  });
                  break;
                }
              } catch {
                /* try next */
              }
            }
          }
        }
      );
    }
  }

  if (allow("zcode")) {
    candidates.push({
      tool: "zcode",
      absPath: path.join(homeRoot, ".zcode/cli/db/db.sqlite"),
    });
  }

  if (allow("gemini")) {
    const root = path.join(homeRoot, ".gemini/tmp");
    const files = await walkJsonlGeneric(root, {
      exts: [".json", ".jsonl"],
      maxDepth: 3,
    });
    for (const f of files) {
      if (
        path.basename(f).startsWith("session-") &&
        path.basename(path.dirname(f)) === "chats"
      ) {
        candidates.push({ tool: "gemini", absPath: f });
      }
    }
  }

  if (allow("copilot")) {
    const root = path.join(homeRoot, ".copilot/session-state");
    const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (d.isDirectory()) {
        candidates.push({
          tool: "copilot",
          absPath: path.join(root, d.name, "events.jsonl"),
        });
      }
    }
  }

  if (allow("codebuddy")) {
    const root = path.join(homeRoot, ".codebuddy/projects");
    const files = await walkJsonlGeneric(root, { exts: [".jsonl"], maxDepth: 4 });
    for (const f of files) candidates.push({ tool: "codebuddy", absPath: f });
  }

  if (allow("opencode")) {
    candidates.push({
      tool: "opencode",
      absPath: path.join(homeRoot, ".local/share/opencode/opencode.db"),
    });
  }

  return candidates;
}

async function statNativeDbSignature(nativeDbPath) {
  if (!nativeDbPath) return { exists: false, sig: "none" };
  const sigPart = async (p) => {
    try {
      const s = await fsp.stat(p, { bigint: true });
      const mt = s.mtimeNs != null ? s.mtimeNs : Math.round(Number(s.mtimeMs) * 1e6);
      return `${mt}:${s.size}`;
    } catch {
      return "0:0";
    }
  };
  const mainSig = await sigPart(nativeDbPath);
  if (mainSig === "0:0") return { exists: false, sig: "none" };
  const walSig = await sigPart(nativeDbPath + "-wal");
  return { exists: true, sig: `${mainSig}:${walSig}` };
}

async function readSlice(absPath, startOffset, endOffset) {
  const len = endOffset - startOffset;
  if (len <= 0) return Buffer.alloc(0);
  const fh = await fsp.open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    let pos = 0;
    while (pos < len) {
      const { bytesRead } = await fh.read(buf, pos, len - pos, startOffset + pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
    }
    return pos === len ? buf : buf.subarray(0, pos);
  } finally {
    await fh.close();
  }
}

/**
 * Safely copy a live WAL SQLite database (`db` + `-wal` + `-shm`) to an isolated
 * temp dir so reading never takes locks on active WSL/local processes.
 */
function stageSqliteSnapshot(absDbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-sqlite-"));
  const dstDb = path.join(tmpDir, path.basename(absDbPath));
  fs.copyFileSync(absDbPath, dstDb);
  for (const sfx of ["-wal", "-shm"]) {
    if (fs.existsSync(absDbPath + sfx)) {
      fs.copyFileSync(absDbPath + sfx, dstDb + sfx);
    }
  }
  return {
    snapshotPath: dstDb,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    },
  };
}

/**
 * Collect changed files from a `wsl` or `dir` source cleanly using incremental
 * mtime+size cursors and byte-offset slices for append-only files.
 */
async function collectFromLocalOrWslSource({ source, cursors, force = false }) {
  const roots =
    source.type === "wsl"
      ? await discoverWslHomes({
          distro: source.distro || null,
          onlyRunning: source.onlyRunning !== false,
          user: source.user || null,
        })
      : [
          {
            distro: null,
            user: null,
            homeRoot: path.resolve(source.path),
          },
        ];

  const changedFiles = [];
  let totalDiscovered = 0;

  for (const entry of roots) {
    const prefix =
      source.type === "wsl" ? `${entry.distro}/${entry.user}` : "dir";
    const candidates = await discoverToolFilesForHome(
      entry.homeRoot,
      source.tools || null,
      source.env || {}
    );

    const statted = [];
    await mapLimit(candidates, 32, async (item) => {
      try {
        const st = item.stat || (await fsp.stat(item.absPath, { bigint: true }));
        let mtimeNsBig = st.mtimeNs != null
          ? BigInt(st.mtimeNs)
          : BigInt(Math.round(Number(st.mtimeMs) * 1e6));
        let size = Number(st.size);

        const toolMeta = TOOLS[item.tool];
        if (toolMeta?.scanMode === "sqlite") {
          for (const sfx of ["-wal", "-shm"]) {
            try {
              const wst = await fsp.stat(item.absPath + sfx, { bigint: true });
              const wm =
                wst.mtimeNs != null
                  ? BigInt(wst.mtimeNs)
                  : BigInt(Math.round(Number(wst.mtimeMs) * 1e6));
              if (wm > mtimeNsBig) mtimeNsBig = wm;
              size += Number(wst.size);
            } catch {
              /* no sidecar */
            }
          }
        }
        const mtimeNs = mtimeNsBig.toString();
        let nativeSig = "none";
        let hasNativeDb = false;
        if (item.tool === "agy" && item.nativeDbPath) {
          const ns = await statNativeDbSignature(item.nativeDbPath);
          nativeSig = ns.sig;
          hasNativeDb = ns.exists;
        }

        const relToolPath = path
          .relative(entry.homeRoot, item.absPath)
          .replace(/\\/g, "/");
        const relPath = `${prefix}/${relToolPath}`;
        statted.push({
          ...item,
          relPath,
          mtimeNs,
          size,
          nativeSig,
          hasNativeDb,
        });
      } catch {
        /* file absent or disappeared */
      }
    });

    totalDiscovered += statted.length;

    await mapLimit(statted, 16, async (item) => {
      const toolMeta = TOOLS[item.tool];
      const cursor = !force ? cursors.get(item.relPath) : null;
      const pState = parseJsonState(cursor?.parserState);

      // Force one-time rescan when parserState upgrades (e.g. Agy native DB steps cache,
      // Kimi RequestIndex JSON state, Claude timing chain cache).
      const parserUpgradeNeeded =
        cursor &&
        ((item.tool === "agy" && !pState?.steps) ||
          (item.tool === "kimi" && !pState?.v) ||
          (item.tool === "claude" && !pState?.timings));

      const nativeSigChanged =
        item.tool === "agy" &&
        cursor &&
        (pState?.nativeSig || "none") !== (item.nativeSig || "none");

      if (
        cursor &&
        !parserUpgradeNeeded &&
        !nativeSigChanged &&
        String(cursor.lastModifiedNs) === String(item.mtimeNs) &&
        cursor.fileSize === item.size
      ) {
        return;
      }

      if (toolMeta.scanMode === "sqlite") {
        changedFiles.push({
          tool: item.tool,
          relPath: item.relPath,
          absPath: item.absPath,
          scanMode: "sqlite",
          mtimeNs: item.mtimeNs,
          size: item.size,
          mode: "sqlite",
          baseOffset: 0,
          cursor,
          stageSnapshot: () => stageSqliteSnapshot(item.absPath),
        });
        return;
      }

      const canDelta =
        toolMeta.scanMode === "delta" &&
        cursor &&
        !parserUpgradeNeeded &&
        cursor.byteOffset > 0 &&
        item.size >= cursor.byteOffset;
      const baseOffset = canDelta ? cursor.byteOffset : 0;
      const mode = canDelta ? "delta" : "full";
      const dataBuffer = await readSlice(item.absPath, baseOffset, item.size);

      changedFiles.push({
        tool: item.tool,
        relPath: item.relPath,
        absPath: item.absPath,
        scanMode: toolMeta.scanMode,
        mtimeNs: item.mtimeNs,
        size: item.size,
        mode,
        baseOffset,
        transcriptBaseOffset: baseOffset,
        enrichExisting: Boolean(parserUpgradeNeeded || nativeSigChanged || force),
        dataBuffer,
        cursor,
        ...(item.tool === "agy"
          ? {
              nativeSig: item.nativeSig,
              stageNativeSnapshot: item.hasNativeDb
                ? () => stageSqliteSnapshot(item.nativeDbPath)
                : null,
            }
          : {}),
      });
    });
  }

  return {
    discoveredHomes: roots.length,
    totalDiscovered,
    changedFiles,
  };
}

module.exports = {
  listInstalledWslDistros,
  listRunningWslDistros,
  discoverWslHomes,
  discoverToolFilesForHome,
  collectFromLocalOrWslSource,
  stageSqliteSnapshot,
};
