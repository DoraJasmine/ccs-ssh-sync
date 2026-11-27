"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { DEFAULT_SSH_TIMEOUT_MS } = require("../config");

const PY_PROBE_PATH = path.join(__dirname, "ssh-probe.py");
const JS_PROBE_PATH = path.join(__dirname, "ssh-probe.js");

function resolveSshExecutable() {
  if (process.platform === "win32") {
    const win32Ssh = path.join(
      process.env.WINDIR || "C:\\Windows",
      "System32",
      "OpenSSH",
      "ssh.exe"
    );
    if (fs.existsSync(win32Ssh)) return win32Ssh;
  }
  return "ssh";
}

function buildSshArgs(source) {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"];
  if (source.port) {
    args.push("-p", String(source.port));
  }
  if (source.identityFile) {
    args.push("-i", source.identityFile);
  }
  if (Array.isArray(source.sshOptions)) {
    for (const opt of source.sshOptions) {
      args.push("-o", opt);
    }
  }
  const target = source.user ? `${source.user}@${source.host}` : source.host;
  args.push(target, "sh -s");
  return args;
}

/**
 * Build a single-round-trip POSIX shell bootstrap carrying the cursor request,
 * Python3 collector, and Node.js fallback collector in delimited heredocs.
 */
function buildRemoteScript(requestPayload) {
  const reqB64 = Buffer.from(JSON.stringify(requestPayload), "utf8").toString("base64");
  const pyB64 = fs.readFileSync(PY_PROBE_PATH).toString("base64");
  const jsB64 = fs.readFileSync(JS_PROBE_PATH).toString("base64");

  return [
    "set -eu",
    '_ccs_dir=$(mktemp -d "${TMPDIR:-/tmp}/ccs_sync_XXXXXX" 2>/dev/null || (mkdir -p "/tmp/ccs_sync_$$" && printf "/tmp/ccs_sync_%s" "$$"))',
    'trap \'rm -rf "$_ccs_dir"\' EXIT INT TERM',
    'if command -v base64 >/dev/null 2>&1; then',
    '  if printf "QQ==" | base64 -d >/dev/null 2>&1; then',
    '    decode_b64() { base64 -d; }',
    '  else',
    '    decode_b64() { base64 -D; }',
    '  fi',
    'else',
    '  decode_b64() { openssl base64 -d -A; }',
    'fi',
    'decode_b64 > "$_ccs_dir/req.json" <<\'__CCS_REQ_B64__\'',
    reqB64,
    "__CCS_REQ_B64__",
    "if command -v python3 >/dev/null 2>&1; then",
    '  decode_b64 > "$_ccs_dir/probe.py" <<\'__CCS_PY_B64__\'',
    pyB64,
    "__CCS_PY_B64__",
    '  python3 "$_ccs_dir/probe.py" "$_ccs_dir/req.json"',
    "elif command -v node >/dev/null 2>&1; then",
    '  decode_b64 > "$_ccs_dir/probe.js" <<\'__CCS_JS_B64__\'',
    jsB64,
    "__CCS_JS_B64__",
    '  node "$_ccs_dir/probe.js" "$_ccs_dir/req.json"',
    "else",
    '  printf \'%s\\n\' \'{"t":"error","error":"Remote host lacks python3 and node"}\'',
    "  exit 2",
    "fi",
    "",
  ].join("\n");
}

function stageRemoteSqliteSnapshot(mode, rawBuffer) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-ssh-sqlite-"));
  const dstDb = path.join(tmpDir, "snapshot.sqlite");

  if (mode === "sqlite-single") {
    fs.writeFileSync(dstDb, rawBuffer);
  } else {
    const bundle = JSON.parse(rawBuffer.toString("utf8"));
    if (bundle.main) fs.writeFileSync(dstDb, Buffer.from(bundle.main, "base64"));
    if (bundle.wal) fs.writeFileSync(dstDb + "-wal", Buffer.from(bundle.wal, "base64"));
    if (bundle.shm) fs.writeFileSync(dstDb + "-shm", Buffer.from(bundle.shm, "base64"));
  }

  return {
    snapshotPath: dstDb,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function runSshCommand(sshBin, args, stdinText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(sshBin, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      reject(new Error(`SSH timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`SSH exited with code ${code}: ${stderr || stdout.slice(0, 400)}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    child.stdin.on("error", () => {
      /* broken pipe handled by close event */
    });
    child.stdin.end(stdinText);
  });
}

/**
 * Pull changed file deltas & consistent SQLite snapshots over a single SSH
 * round-trip per sync tick. Returns the unified source collection shape.
 */
async function collectFromSshSource({ source, cursors, force = false, runCommand = runSshCommand }) {
  const cursorMap = {};
  if (!force) {
    for (const [relPath, c] of cursors.entries()) {
      let pState = null;
      if (c.parserState && c.parserState.startsWith("{")) {
        try {
          pState = JSON.parse(c.parserState);
        } catch {
          pState = null;
        }
      }
      cursorMap[relPath] = {
        fileSize: c.fileSize,
        lastModifiedNs: c.lastModifiedNs,
        byteOffset: c.byteOffset,
        nativeSig: pState?.nativeSig || "none",
        hasSteps: Boolean(pState?.steps),
        hasKimiV2: Boolean(pState?.v),
        hasClaudeTimings: Boolean(pState?.timings),
      };
    }
  }

  const reqPayload = {
    cursors: cursorMap,
    env: source.env || {},
    tools: source.tools || null,
    maxBytes: source.maxBytesPerTick || 16 * 1024 * 1024,
    force: Boolean(force),
  };

  const sshBin = resolveSshExecutable();
  const args = buildSshArgs(source);
  const scriptText = buildRemoteScript(reqPayload);
  const timeoutMs = source.timeoutMs || DEFAULT_SSH_TIMEOUT_MS;
  const { stdout } = await runCommand(sshBin, args, scriptText, timeoutMs);

  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const chunked = new Map();
  const changedFiles = [];
  const warnings = [];
  let meta = { discovered: 0, changed: 0, deferred: 0, home: null, hostname: null };

  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }

    if (msg.t === "error") {
      throw new Error(msg.error || "Remote SSH collector error");
    }
    if (msg.t === "warn") {
      warnings.push(`${msg.rel}: ${msg.error}`);
      continue;
    }
    if (msg.t === "meta") {
      meta = msg;
      continue;
    }
    if (msg.t === "file") {
      const rawBuf = zlib.gunzipSync(Buffer.from(msg.gz, "base64"));
      changedFiles.push(buildSshFileDelta(msg, rawBuf, cursors));
      continue;
    }
    if (msg.t === "file_start") {
      chunked.set(msg.id, { header: msg, parts: [] });
      continue;
    }
    if (msg.t === "chunk") {
      const slot = chunked.get(msg.id);
      if (slot) slot.parts.push(msg.b64);
      continue;
    }
    if (msg.t === "file_end") {
      const slot = chunked.get(msg.id);
      chunked.delete(msg.id);
      if (slot) {
        const gz = Buffer.from(slot.parts.join(""), "base64");
        const rawBuf = zlib.gunzipSync(gz);
        changedFiles.push(buildSshFileDelta(slot.header, rawBuf, cursors));
      }
    }
  }

  return {
    discoveredHomes: 1,
    totalDiscovered: Number(meta.discovered || 0),
    changedFiles,
    warnings,
    remoteMeta: meta,
  };
}

function buildSshFileDelta(header, rawBuffer, cursors) {
  const prevCursor = cursors.get(header.rel) || null;
  if (header.scanMode === "sqlite") {
    return {
      tool: header.tool,
      relPath: header.rel,
      absPath: header.abs,
      scanMode: "sqlite",
      mtimeNs: String(header.mtimeNs || "0"),
      size: Number(header.size || 0),
      mode: header.mode,
      baseOffset: 0,
      cursor: prevCursor,
      stageSnapshot: () => stageRemoteSqliteSnapshot(header.mode, rawBuffer),
    };
  }
  let stageNativeSnapshot = null;
  if (header.tool === "agy" && header.nativeGz) {
    const natBuf = zlib.gunzipSync(Buffer.from(header.nativeGz, "base64"));
    const natMode = header.nativeMode || "sqlite-single";
    stageNativeSnapshot = () => stageRemoteSqliteSnapshot(natMode, natBuf);
  }
  return {
    tool: header.tool,
    relPath: header.rel,
    absPath: header.abs,
    scanMode: header.scanMode,
    mtimeNs: String(header.mtimeNs || "0"),
    size: Number(header.size || 0),
    mode: header.mode,
    baseOffset: Number(header.baseOffset || 0),
    transcriptBaseOffset: Number(header.baseOffset || 0),
    enrichExisting: Boolean(header.enrichExisting),
    dataBuffer: rawBuffer,
    cursor: prevCursor,
    ...(header.tool === "agy"
      ? { nativeSig: header.nativeSig || "none", stageNativeSnapshot }
      : {}),
  };
}

module.exports = {
  resolveSshExecutable,
  buildSshArgs,
  buildRemoteScript,
  collectFromSshSource,
  stageRemoteSqliteSnapshot,
};
