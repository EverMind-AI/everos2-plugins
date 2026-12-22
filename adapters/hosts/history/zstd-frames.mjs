/** RFC 8878 multi-frame Zstandard scanner and decoder for concatenated-frame logs (e.g. DSH). */
import zlib from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MIN = 0x184d2a50;
const SKIPPABLE_MAX = 0x184d2a5f;
const MAX_BLOCK_SIZE = 128 * 1024;

export function hasZstdSupport() {
  return typeof zlib.zstdDecompressSync === "function";
}

/**
 * Locate complete Zstandard frames without decompressing payloads.
 * Incomplete trailing bytes (e.g. an interrupted append) are reported in `tornStart`
 * rather than throwing, while invalid headers, reserved bits, or oversize blocks fail closed.
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if (magic >= SKIPPABLE_MIN && magic <= SKIPPABLE_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const skipSize = buffer.readUInt32LE(offset + 4);
      if (buffer.length - (offset + 8) < skipSize) return { frames, tornStart: start };
      offset += 8 + skipSize;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Corrupt Zstandard log: invalid frame magic at byte ${offset}.`);
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    // RFC 8878 §3.1.1.1.1.3: bit 3 (0x08) is Reserved and must be zero; bit 4 (0x10) is Unused and ignored.
    if ((descriptor & 0x08) !== 0) {
      throw new Error(`Corrupt Zstandard log: reserved frame-header bit at byte ${offset - 1}.`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : (1 << contentSizeFlag);
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`Corrupt Zstandard log: reserved block type at byte ${offset - 3}.`);
      }
      // RFC 8878 §3.1.1.2.4: maximum block size is 128 KiB.
      if (blockSize > MAX_BLOCK_SIZE) {
        throw new Error(`Corrupt Zstandard log: block size ${blockSize} exceeds 128 KiB at byte ${offset - 3}.`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }

    frames.push({ start, end: offset });
    if (frames.length >= maxFrames) return { frames };
  }

  return { frames };
}

/**
 * Decompress complete concatenated Zstandard frames one by one and decode UTF-8
 * across the concatenated byte stream so multi-byte characters split across frame
 * boundaries remain intact. By default, torn/truncated trailing bytes fail closed.
 */
export function decodeZstdFrames(
  buffer,
  maxFrames = Number.POSITIVE_INFINITY,
  { allowTorn = false } = {},
) {
  if (!hasZstdSupport()) throw new Error("Zstandard decompression requires Node.js 24+.");
  const { frames, tornStart } = scanZstdFrames(buffer, maxFrames);
  if (tornStart !== undefined && !allowTorn) {
    throw new Error(`Corrupt or truncated Zstandard log at byte ${tornStart}.`);
  }
  const chunks = [];
  for (const { start, end } of frames) {
    chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end)));
  }
  return { text: Buffer.concat(chunks).toString("utf8"), frames, tornStart };
}

/**
 * Decode only as many concatenated Zstandard frames as needed to read the first
 * newline-delimited header line (handles headers spanning multiple frames).
 */
export function decodeZstdFirstLine(buffer) {
  if (!hasZstdSupport()) throw new Error("Zstandard decompression requires Node.js 24+.");
  const { frames, tornStart } = scanZstdFrames(buffer);
  const chunks = [];
  for (const { start, end } of frames) {
    const chunk = zlib.zstdDecompressSync(buffer.subarray(start, end));
    const nl = chunk.indexOf(0x0a);
    if (nl !== -1) {
      chunks.push(chunk.subarray(0, nl));
      return Buffer.concat(chunks).toString("utf8");
    }
    chunks.push(chunk);
  }
  if (tornStart !== undefined) {
    throw new Error(`Corrupt or truncated Zstandard log at byte ${tornStart}.`);
  }
  return Buffer.concat(chunks).toString("utf8");
}
