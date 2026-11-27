"use strict";

const zlib = require("zlib");

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

/**
 * Scan concatenated zstd frames in `buffer` starting at `startOffset` without
 * decompressing payload blocks, so incomplete trailing frames at EOF can be
 * deferred cleanly to the next incremental poll.
 *
 * Matches the frame-boundary state machine used by CC Switch's DSH importer.
 */
function scanZstdFrames(buffer, startOffset = 0) {
  const frames = [];
  let offset = startOffset;

  while (offset < buffer.length) {
    const frameStart = offset;
    if (buffer.length - offset < 4) {
      return { frames, incompleteStart: frameStart };
    }

    const magic = buffer.readUInt32LE(offset);

    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (buffer.length - offset < 8) {
        return { frames, incompleteStart: frameStart };
      }
      const skipSize = buffer.readUInt32LE(offset + 4);
      const next = offset + 8 + skipSize;
      if (next > buffer.length) {
        return { frames, incompleteStart: frameStart };
      }
      frames.push({ start: frameStart, end: next, skippable: true });
      offset = next;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      return { frames, incompleteStart: frameStart };
    }

    offset += 4;
    if (offset >= buffer.length) {
      return { frames, incompleteStart: frameStart };
    }

    const descriptor = buffer[offset++];
    // Reserved bit (bit 3) or bit 4? In Zstd spec bit 3 (0x08) is reserved and must be 0.
    // Note: bit 4 (0x10) is Unused, wait - RFC 8878 sets bits 3..4; 0x18 matches cc-switch.
    if ((descriptor & 0x18) !== 0) {
      return { frames, incompleteStart: frameStart };
    }

    const contentSizeFlag = descriptor >> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes =
      contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const windowBytes = singleSegment ? 0 : 1;
    const headerRem = windowBytes + dictBytes + contentSizeBytes;

    if (buffer.length - offset < headerRem) {
      return { frames, incompleteStart: frameStart };
    }
    offset += headerRem;

    let malformed = false;
    while (true) {
      if (buffer.length - offset < 3) {
        return { frames, incompleteStart: frameStart };
      }
      const hdr =
        buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
      offset += 3;

      const lastBlock = (hdr & 1) !== 0;
      const blockType = (hdr >> 1) & 0x03;
      const blockSize = hdr >> 3;
      if (blockType === 3) {
        malformed = true;
        break;
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        return { frames, incompleteStart: frameStart };
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (malformed) {
      return { frames, incompleteStart: frameStart };
    }

    if (checksum) {
      if (buffer.length - offset < 4) {
        return { frames, incompleteStart: frameStart };
      }
      offset += 4;
    }

    frames.push({ start: frameStart, end: offset, skippable: false });
  }

  return { frames, incompleteStart: null };
}

/**
 * Decompress all complete concatenated zstd frames in `buffer` starting at
 * `startOffset`, returning decoded Buffer and exact `nextOffset` (byte offset
 * after the last complete frame). Uses Node 24's built-in `zlib.zstdDecompressSync`.
 */
function decompressZstdFrames(buffer, startOffset = 0) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("Node.js >= 22.15/24 with zlib.zstdDecompressSync is required");
  }

  const { frames, incompleteStart } = scanZstdFrames(buffer, startOffset);
  if (frames.length === 0) {
    return {
      data: Buffer.alloc(0),
      nextOffset: startOffset,
      frameCount: 0,
      hasIncompleteTail: incompleteStart !== null,
    };
  }

  const outChunks = [];
  for (const frame of frames) {
    if (frame.skippable) continue;
    outChunks.push(zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)));
  }

  const lastFrame = frames[frames.length - 1];
  return {
    data: outChunks.length > 0 ? Buffer.concat(outChunks) : Buffer.alloc(0),
    nextOffset: lastFrame.end,
    frameCount: frames.length,
    hasIncompleteTail: incompleteStart !== null,
  };
}

module.exports = {
  ZSTD_MAGIC,
  scanZstdFrames,
  decompressZstdFrames,
};
