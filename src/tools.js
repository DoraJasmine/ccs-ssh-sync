"use strict";

/**
 * Tool descriptor registry shared across WSL/Local/SSH source scanners and parsers.
 */
const TOOLS = {
  claude: {
    id: "claude",
    appType: "claude",
    providerLabel: "Claude",
    envVar: "CLAUDE_CONFIG_DIR",
    scanMode: "delta",
    roots: [".claude/projects"],
  },
  codex: {
    id: "codex",
    appType: "codex",
    providerLabel: "Codex",
    envVar: "CODEX_HOME",
    scanMode: "full",
    roots: [".codex/sessions", ".codex/archived_sessions"],
  },
  kimi: {
    id: "kimi",
    appType: "kimi",
    providerLabel: "Kimi",
    envVar: "KIMI_CODE_HOME",
    scanMode: "full",
    roots: [".kimi-code/sessions", ".kimi/sessions"],
  },
  dsh: {
    id: "dsh",
    appType: "dsh",
    providerLabel: "DSH",
    envVar: "DSH_HOME",
    scanMode: "delta",
    roots: [".dsh/sessions"],
  },
  omp: {
    id: "omp",
    appType: "omp",
    providerLabel: "OMP",
    envVar: "PI_CODING_AGENT_DIR",
    scanMode: "delta",
    roots: [".omp/agent/sessions"],
  },
  pi: {
    id: "pi",
    appType: "pi",
    providerLabel: "Pi",
    envVar: "PI_CODING_AGENT_SESSION_DIR",
    scanMode: "delta",
    roots: [".pi/agent/sessions"],
  },
  agy: {
    id: "agy",
    appType: "agy",
    providerLabel: "Antigravity",
    envVar: "ANTIGRAVITY_CLI_HOME",
    scanMode: "delta",
    roots: [".gemini/antigravity-cli/brain", ".gemini/antigravity/brain"],
  },
  zcode: {
    id: "zcode",
    appType: "zcode",
    providerLabel: "ZCode",
    envVar: "ZCODE_HOME",
    scanMode: "sqlite",
    files: [".zcode/cli/db/db.sqlite"],
  },
  gemini: {
    id: "gemini",
    appType: "gemini",
    providerLabel: "Gemini",
    envVar: "GEMINI_CLI_HOME",
    scanMode: "full",
    roots: [".gemini/tmp"],
  },
  copilot: {
    id: "copilot",
    appType: "copilot",
    providerLabel: "Copilot",
    envVar: "COPILOT_HOME",
    scanMode: "delta",
    roots: [".copilot/session-state"],
  },
  codebuddy: {
    id: "codebuddy",
    appType: "codebuddy",
    providerLabel: "CodeBuddy",
    envVar: "CODEBUDDY_HOME",
    scanMode: "delta",
    roots: [".codebuddy/projects"],
  },
  opencode: {
    id: "opencode",
    appType: "opencode",
    providerLabel: "OpenCode",
    envVar: "OPENCODE_DATA_HOME",
    scanMode: "sqlite",
    files: [".local/share/opencode/opencode.db"],
  },
};

function parseTimestampSec(value, fallbackSec = 0) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return fallbackSec > 0 ? Math.floor(fallbackSec) : Math.floor(Date.now() / 1000);
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n > 1e11 ? Math.floor(n) : Math.floor(n * 1000);
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
  }
  return null;
}

function splitCompleteLines(buffer) {
  if (!buffer || buffer.length === 0) {
    return { lines: [], consumedBytes: 0, hasIncompleteTail: false };
  }
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { lines: [], consumedBytes: 0, hasIncompleteTail: buffer.length > 0 };
  }
  const completeEnd = lastNewline + 1;
  const text = buffer.subarray(0, completeEnd).toString("utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return {
    lines,
    consumedBytes: completeEnd,
    hasIncompleteTail: completeEnd < buffer.length,
  };
}

function nonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.trunc(n), 0x7fffffff);
}

module.exports = {
  TOOLS,
  parseTimestampSec,
  parseTimestampMs,
  splitCompleteLines,
  nonNegInt,
};
