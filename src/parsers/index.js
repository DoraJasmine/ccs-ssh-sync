"use strict";

const { parseAgyFile } = require("./agy");
const { parseClaudeFile } = require("./claude");
const { parseCodebuddyFile } = require("./codebuddy");
const { parseCodexFile } = require("./codex");
const { parseCopilotFile } = require("./copilot");
const { parseDshFile } = require("./dsh");
const { parseGeminiFile } = require("./gemini");
const { parseKimiFile } = require("./kimi");
const { parsePiOrOmpFile } = require("./omp");
const { parseOpenCodeDbFile } = require("./opencode");
const { parseZcodeDbFile } = require("./zcode");

function parseChangedFile(fileDelta, ctx) {
  if (fileDelta.scanMode === "sqlite") {
    const { snapshotPath, cleanup } = fileDelta.stageSnapshot();
    try {
      let records = [];
      if (fileDelta.tool === "zcode") {
        records = parseZcodeDbFile(snapshotPath, fileDelta, ctx);
      } else if (fileDelta.tool === "opencode") {
        records = parseOpenCodeDbFile(snapshotPath, fileDelta, ctx);
      }
      return {
        records,
        enrichRecords: [],
        nextByteOffset: 0,
        nextLineOffset: 0,
        nextParserState: null,
      };
    } finally {
      cleanup();
    }
  }

  switch (fileDelta.tool) {
    case "claude":
      return parseClaudeFile(fileDelta, ctx);
    case "codex":
      return parseCodexFile(fileDelta, ctx);
    case "kimi":
      return parseKimiFile(fileDelta, ctx);
    case "dsh":
      return parseDshFile(fileDelta, ctx);
    case "omp":
      return parsePiOrOmpFile(fileDelta, ctx, "omp");
    case "pi":
      return parsePiOrOmpFile(fileDelta, ctx, "pi");
    case "agy":
      return parseAgyFile(fileDelta, ctx);
    case "gemini":
      return parseGeminiFile(fileDelta, ctx);
    case "copilot":
      return parseCopilotFile(fileDelta, ctx);
    case "codebuddy":
      return parseCodebuddyFile(fileDelta, ctx);
    default:
      return {
        records: [],
        enrichRecords: [],
        nextByteOffset: fileDelta.baseOffset + (fileDelta.dataBuffer?.length || 0),
        nextLineOffset: 0,
        nextParserState: null,
      };
  }
}

module.exports = {
  parseChangedFile,
};
