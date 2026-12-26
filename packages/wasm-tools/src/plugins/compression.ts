import { base64Decode, base64Encode, utf8Decode, utf8Encode } from './shared/encoding';

interface CompressionInput {
  data: string;
  operation: 'compress' | 'decompress';
  inputEncoding?: 'base64' | 'utf8';
  outputEncoding?: 'base64' | 'utf8';
  level?: number;
}

interface CompressionOutput {
  result: string;
  originalSize: number;
  resultSize: number;
  ratio?: number;
  error?: string;
}

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function deflateRaw(data: Uint8Array, level: number = 6): Uint8Array {
  const output: number[] = [];
  const len = data.length;

  if (level === 0 || len < 10) {
    if (len === 0) {
      return new Uint8Array([0x03, 0x00]);
    }
    let pos = 0;
    while (pos < len) {
      const blockLen = Math.min(65535, len - pos);
      const isLast = pos + blockLen >= len;

      output.push(isLast ? 1 : 0);
      output.push(blockLen & 0xff);
      output.push((blockLen >> 8) & 0xff);
      output.push(~blockLen & 0xff);
      output.push((~blockLen >> 8) & 0xff);

      for (let i = 0; i < blockLen; i++) {
        output.push(data[pos + i]);
      }
      pos += blockLen;
    }
    return new Uint8Array(output);
  }

  const windowSize = 32768;
  const maxChain = Math.max(4, level * 8);
  const hashTable = new Map<number, number[]>();

  const getHash = (pos: number): number => {
    if (pos + 2 >= len) return 0;
    return ((data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2]) >>> 0;
  };

  const findMatch = (pos: number): { distance: number; length: number } | null => {
    if (pos + 2 >= len) return null;

    const hash = getHash(pos);
    const candidates = hashTable.get(hash) || [];

    let bestDist = 0;
    let bestLen = 0;

    for (let i = candidates.length - 1; i >= 0 && i >= candidates.length - maxChain; i--) {
      const candPos = candidates[i];
      const dist = pos - candPos;

      if (dist > windowSize || dist <= 0) continue;

      let matchLen = 0;
      while (
        matchLen < 258 &&
        pos + matchLen < len &&
        data[candPos + matchLen] === data[pos + matchLen]
      ) {
        matchLen++;
      }

      if (matchLen >= 3 && matchLen > bestLen) {
        bestDist = dist;
        bestLen = matchLen;
      }
    }

    if (bestLen >= 3) {
      return { distance: bestDist, length: bestLen };
    }
    return null;
  };

  const LITLEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
  ];
  const LITLEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
  ];
  const DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
    3073, 4097, 6145, 8193, 12289, 16385, 24577,
  ];
  const DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
  ];

  type LzToken =
    { type: 'literal'; value: number } | { type: 'match'; length: number; distance: number };
  const tokens: LzToken[] = [];

  let pos = 0;
  while (pos < len) {
    const match = findMatch(pos);

    const hash = getHash(pos);
    if (!hashTable.has(hash)) {
      hashTable.set(hash, []);
    }
    hashTable.get(hash)!.push(pos);

    if (hashTable.get(hash)!.length > 64) {
      hashTable.get(hash)!.shift();
    }

    if (match && match.length >= 3) {
      tokens.push({ type: 'match', length: match.length, distance: match.distance });
      for (let i = 1; i < match.length; i++) {
        const h = getHash(pos + i);
        if (!hashTable.has(h)) hashTable.set(h, []);
        hashTable.get(h)!.push(pos + i);
      }
      pos += match.length;
    } else {
      tokens.push({ type: 'literal', value: data[pos] });
      pos++;
    }
  }

  let bitBuf = 0;
  let bitCount = 0;

  const writeBits = (value: number, bits: number) => {
    bitBuf |= value << bitCount;
    bitCount += bits;
    while (bitCount >= 8) {
      output.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };

  const writeFixedLitLen = (code: number) => {
    if (code <= 143) {
      writeBits(reverseBits(0x30 + code, 8), 8);
    } else if (code <= 255) {
      writeBits(reverseBits(0x190 + code - 144, 9), 9);
    } else if (code === 256) {
      writeBits(reverseBits(0, 7), 7);
    } else if (code <= 279) {
      writeBits(reverseBits(code - 256, 7), 7);
    } else {
      writeBits(reverseBits(0xc0 + code - 280, 8), 8);
    }
  };

  const findLengthCode = (length: number): number => {
    for (let i = LITLEN_BASE.length - 1; i >= 0; i--) {
      if (length >= LITLEN_BASE[i]) return i;
    }
    return 0;
  };

  const findDistCode = (dist: number): number => {
    for (let i = DIST_BASE.length - 1; i >= 0; i--) {
      if (dist >= DIST_BASE[i]) return i;
    }
    return 0;
  };

  writeBits(1, 1);
  writeBits(1, 2);

  for (const token of tokens) {
    if (token.type === 'literal') {
      writeFixedLitLen(token.value);
    } else {
      const lenIdx = findLengthCode(token.length);
      const lenCode = 257 + lenIdx;
      writeFixedLitLen(lenCode);
      if (LITLEN_EXTRA[lenIdx] > 0) {
        writeBits(token.length - LITLEN_BASE[lenIdx], LITLEN_EXTRA[lenIdx]);
      }

      const distIdx = findDistCode(token.distance);
      writeBits(reverseBits(distIdx, 5), 5);
      if (DIST_EXTRA[distIdx] > 0) {
        writeBits(token.distance - DIST_BASE[distIdx], DIST_EXTRA[distIdx]);
      }
    }
  }

  writeFixedLitLen(256);

  if (bitCount > 0) {
    output.push(bitBuf & 0xff);
  }

  return new Uint8Array(output);
}

function reverseBits(value: number, bits: number): number {
  let result = 0;
  for (let i = 0; i < bits; i++) {
    result = (result << 1) | ((value >> i) & 1);
  }
  return result;
}

function inflateRaw(data: Uint8Array, limit: number): { bytes: Uint8Array; consumed: number } {
  const output: number[] = [];
  let pos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (pos >= data.length) throw new Error('Unexpected end of data');
      bitBuf |= data[pos++] << bitCount;
      bitCount += 8;
    }
    const result = bitBuf & ((1 << n) - 1);
    bitBuf >>= n;
    bitCount -= n;
    return result;
  };

  const LITLEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
  ];
  const LITLEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
  ];
  const DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
    3073, 4097, 6145, 8193, 12289, 16385, 24577,
  ];
  const DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
  ];

  let bfinal = 0;

  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;

      if (pos + 4 > data.length) throw new Error('Unexpected end of data');
      const len = data[pos] | (data[pos + 1] << 8);
      const nlen = data[pos + 2] | (data[pos + 3] << 8);
      if ((len ^ 0xffff) !== nlen) throw new Error('Invalid stored block length');
      pos += 4;
      if (pos + len > data.length) throw new Error('Unexpected end of data');
      if (output.length + len > limit) throw new Error('Decompressed data too large');

      for (let i = 0; i < len; i++) {
        output.push(data[pos++]);
      }
    } else if (btype === 1 || btype === 2) {
      let litlenCodes: number[];
      let distCodes: number[];

      if (btype === 1) {
        litlenCodes = [];
        for (let i = 0; i <= 143; i++) litlenCodes[i] = 8;
        for (let i = 144; i <= 255; i++) litlenCodes[i] = 9;
        for (let i = 256; i <= 279; i++) litlenCodes[i] = 7;
        for (let i = 280; i <= 287; i++) litlenCodes[i] = 8;

        distCodes = new Array(32).fill(5);
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;

        const clenOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
        const clenLens = new Array(19).fill(0);

        for (let i = 0; i < hclen; i++) {
          clenLens[clenOrder[i]] = readBits(3);
        }

        const clenTree = buildHuffmanTree(clenLens);

        const allLens: number[] = [];
        while (allLens.length < hlit + hdist) {
          const sym = decodeSymbol(clenTree, readBits.bind(null, 1));

          if (sym < 16) {
            allLens.push(sym);
          } else if (sym === 16) {
            if (allLens.length === 0) throw new Error('Invalid code length repeat');
            const repeat = readBits(2) + 3;
            const last = allLens[allLens.length - 1];
            for (let i = 0; i < repeat; i++) allLens.push(last);
          } else if (sym === 17) {
            const repeat = readBits(3) + 3;
            for (let i = 0; i < repeat; i++) allLens.push(0);
          } else if (sym === 18) {
            const repeat = readBits(7) + 11;
            for (let i = 0; i < repeat; i++) allLens.push(0);
          }
        }

        if (allLens.length > hlit + hdist) throw new Error('Invalid code lengths');
        litlenCodes = allLens.slice(0, hlit);
        distCodes = allLens.slice(hlit);
      }

      const litlenTree = buildHuffmanTree(litlenCodes);
      const distTree = buildHuffmanTree(distCodes);

      while (true) {
        const sym = decodeSymbol(litlenTree, () => readBits(1));

        if (sym < 256) {
          if (output.length >= limit) throw new Error('Decompressed data too large');
          output.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx >= LITLEN_BASE.length) throw new Error('Invalid length symbol');
          const length = LITLEN_BASE[lenIdx] + readBits(LITLEN_EXTRA[lenIdx]);

          const distSym = decodeSymbol(distTree, () => readBits(1));
          if (distSym >= DIST_BASE.length) throw new Error('Invalid distance symbol');
          const distance = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (distance > output.length) throw new Error('Invalid distance: too far back');
          if (output.length + length > limit) {
            throw new Error('Decompressed data too large');
          }

          const start = output.length - distance;
          for (let i = 0; i < length; i++) {
            output.push(output[start + i]);
          }
        }
      }
    } else {
      throw new Error('Invalid block type');
    }
  }

  return { bytes: new Uint8Array(output), consumed: pos };
}

interface HuffmanNode {
  symbol?: number;
  left?: HuffmanNode;
  right?: HuffmanNode;
}

function buildHuffmanTree(codeLens: number[]): HuffmanNode {
  const maxLen = Math.max(...codeLens, 1);
  const blCount = new Array(maxLen + 1).fill(0);

  for (const len of codeLens) {
    if (len > 0) blCount[len]++;
  }

  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }

  const root: HuffmanNode = {};

  for (let sym = 0; sym < codeLens.length; sym++) {
    const len = codeLens[sym];
    if (len === 0) continue;

    const codeVal = nextCode[len]++;
    let node = root;

    for (let i = len - 1; i >= 0; i--) {
      const bit = (codeVal >> i) & 1;
      if (bit === 0) {
        if (!node.left) node.left = {};
        node = node.left;
      } else {
        if (!node.right) node.right = {};
        node = node.right;
      }
    }

    node.symbol = sym;
  }

  return root;
}

function decodeSymbol(tree: HuffmanNode, readBit: () => number): number {
  let node = tree;

  while (node.symbol === undefined) {
    const bit = readBit();
    node = bit === 0 ? node.left! : node.right!;
    if (!node) throw new Error('Invalid huffman code');
  }

  return node.symbol;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;

  for (const byte of data) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function gzipCompress(data: Uint8Array, level: number): Uint8Array {
  const deflated = deflateRaw(data, level);
  const crc = crc32(data);

  const output = new Uint8Array(10 + deflated.length + 8);

  output[0] = 0x1f;
  output[1] = 0x8b;
  output[2] = 8;
  output[3] = 0;
  output[4] = output[5] = output[6] = output[7] = 0;
  output[8] = level >= 9 ? 2 : level <= 1 ? 4 : 0;
  output[9] = 255;

  output.set(deflated, 10);

  const pos = 10 + deflated.length;
  output[pos] = crc & 0xff;
  output[pos + 1] = (crc >> 8) & 0xff;
  output[pos + 2] = (crc >> 16) & 0xff;
  output[pos + 3] = (crc >> 24) & 0xff;
  output[pos + 4] = data.length & 0xff;
  output[pos + 5] = (data.length >> 8) & 0xff;
  output[pos + 6] = (data.length >> 16) & 0xff;
  output[pos + 7] = (data.length >> 24) & 0xff;

  return output;
}

function readUint32(data: Uint8Array, pos: number): number {
  return (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24)) >>> 0;
}

function gzipHeaderLength(data: Uint8Array): number {
  if (data.length < 18 || data[0] !== 0x1f || data[1] !== 0x8b) {
    throw new Error('Invalid gzip header');
  }
  if (data[2] !== 8) {
    throw new Error('Unsupported compression method');
  }

  const flags = data[3];
  let pos = 10;
  const skipText = (): void => {
    const end = data.indexOf(0, pos);
    pos = end === -1 ? data.length : end + 1;
  };
  if (flags & 4) pos += 2 + (data[pos] | (data[pos + 1] << 8));
  if (flags & 8) skipText();
  if (flags & 16) skipText();
  if (flags & 2) pos += 2;

  if (pos > data.length - 8) {
    throw new Error('Truncated gzip data');
  }
  return pos;
}

function gzipMember(data: Uint8Array, limit: number): { bytes: Uint8Array; length: number } {
  const start = gzipHeaderLength(data);
  const { bytes, consumed } = inflateRaw(data.subarray(start, data.length - 8), limit);
  const trailer = start + consumed;
  if (crc32(bytes) !== readUint32(data, trailer)) {
    throw new Error('Gzip CRC32 mismatch: data is corrupted');
  }
  if (bytes.length >>> 0 !== readUint32(data, trailer + 4)) {
    throw new Error('Gzip size mismatch: data is corrupted');
  }
  return { bytes, length: trailer + 8 };
}

/** The content of a gzip file: its members one after another, zero padding after the last allowed. */
function gzipDecompress(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 0;
  let rest = data;
  do {
    const { bytes, length } = gzipMember(rest, MAX_OUTPUT_BYTES - size);
    parts.push(bytes);
    size += bytes.length;
    rest = rest.subarray(length);
  } while (rest.some((byte) => byte !== 0));

  const output = new Uint8Array(size);
  let pos = 0;
  for (const part of parts) {
    output.set(part, pos);
    pos += part.length;
  }
  return output;
}

export function compression(): number {
  try {
    const inputStr = Host.inputString();
    const input: CompressionInput = JSON.parse(inputStr);

    if (input.operation !== 'compress' && input.operation !== 'decompress') {
      throw new Error(`Unknown operation: ${String(input.operation)}`);
    }
    if (typeof input.data !== 'string') {
      throw new Error('data must be a string');
    }

    const isCompress = input.operation === 'compress';
    const inputEncoding = input.inputEncoding ?? (isCompress ? 'utf8' : 'base64');
    const outputEncoding = input.outputEncoding ?? (isCompress ? 'base64' : 'utf8');
    const level = input.level ?? 6;

    if (!Number.isInteger(level) || level < 0 || level > 9) {
      throw new Error(`Compression level must be between 0 and 9, got ${level}`);
    }

    let inputBytes: Uint8Array;
    if (inputEncoding === 'base64') {
      inputBytes = base64Decode(input.data);
    } else {
      inputBytes = utf8Encode(input.data);
    }

    let resultBytes: Uint8Array;

    if (input.operation === 'compress') {
      resultBytes = gzipCompress(inputBytes, level);
    } else {
      resultBytes = gzipDecompress(inputBytes);
    }

    let result: string;
    if (outputEncoding === 'base64') {
      result = base64Encode(resultBytes);
    } else {
      result = utf8Decode(resultBytes);
    }

    const denominator = input.operation === 'compress' ? inputBytes.length : resultBytes.length;
    const ratio =
      denominator > 0
        ? (input.operation === 'compress' ? resultBytes.length : inputBytes.length) / denominator
        : 0;

    const output: CompressionOutput = {
      result,
      originalSize: inputBytes.length,
      resultSize: resultBytes.length,
      ratio: Math.round(ratio * 100) / 100,
    };

    Host.outputString(JSON.stringify(output));
    return 0;
  } catch (error) {
    const output: CompressionOutput = {
      result: '',
      originalSize: 0,
      resultSize: 0,
      error: error instanceof Error ? error.message : String(error),
    };
    Host.outputString(JSON.stringify(output));
    return 1;
  }
}

declare const Host: {
  inputString(): string;
  outputString(s: string): void;
};
