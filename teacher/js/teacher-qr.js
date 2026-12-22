/**
 * Pure ES Module Browser QR Code Encoder & SVG/PNG Renderer (ISO/IEC 18004, Byte Mode, ECC-M, Versions 1–6).
 * Zero external CDN dependencies; works offline under strict Content-Security-Policy and both themes.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const root = GF_EXP[i];
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

export function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return res.slice(data.length);
}

// EC Level M specifications for Versions 1..6 (sufficient for up to 106 UTF-8 bytes)
const QR_VERSIONS_M = [
  { version: 1, size: 21, totalData: 16, ecPerBlock: 10, blocks: [16], align: [] },
  { version: 2, size: 25, totalData: 28, ecPerBlock: 16, blocks: [28], align: [6, 18] },
  { version: 3, size: 29, totalData: 44, ecPerBlock: 26, blocks: [44], align: [6, 22] },
  { version: 4, size: 33, totalData: 64, ecPerBlock: 18, blocks: [32, 32], align: [6, 26] },
  { version: 5, size: 37, totalData: 86, ecPerBlock: 24, blocks: [43, 43], align: [6, 30] },
  { version: 6, size: 41, totalData: 108, ecPerBlock: 16, blocks: [27, 27, 27, 27], align: [6, 34] },
];

export function computeBchFormatBits(maskPattern) {
  // EC Level M = 00
  const data = (0b00 << 3) | (maskPattern & 7);
  let rem = data << 10;
  const gen = 0b10100110111;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= gen << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // Char count indicator (8 bits for V1..V9)
  for (const b of bytes) pushBits(b, 8);

  const capBits = spec.totalData * 8;
  const termLen = Math.min(4, capBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b];
    dataBytes.push(val);
  }

  let padToggle = 0;
  while (dataBytes.length < spec.totalData) {
    dataBytes.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const len of spec.blocks) {
    const slice = Uint8Array.from(dataBytes.slice(offset, offset + len));
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
    offset += len;
  }

  const interleaved = [];
  const maxBlockLen = Math.max(...spec.blocks);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i]);
    }
  }
  return interleaved;
}

function createMatrixWithFunctions(spec) {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => new Int8Array(n)); // 0 empty, 1 light, 2 dark
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

  function setFunc(r, c, dark) {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    modules[r][c] = dark ? 2 : 1;
    isFunc[r][c] = 1;
  }

  function placeFinder(topR, topC) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = topR + r;
        const cc = topC + c;
        if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6);
        const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFunc(rr, cc, inOuter || inCenter);
      }
    }
  }

  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(n - 8, 8, true);

  // Alignment patterns
  if (spec.align.length >= 2) {
    for (const ar of spec.align) {
      for (const ac of spec.align) {
        if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) {
          continue;
        }
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(ar + dr, ac + dc, dist !== 1);
          }
        }
      }
    }
  }

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(n - 1 - i, 8, false);
  }

  return { modules, isFunc };
}

function applyMaskAndFormat(baseModules, isFunc, codewords, size, maskId) {
  const grid = baseModules.map((row) => Int8Array.from(row));

  const maskBit = (r, c) => {
    switch (maskId) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const dc of [0, -1]) {
        const c = right + dc;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >> 3];
          dark = Boolean((byte >> (7 - (bitIdx & 7))) & 1);
          bitIdx += 1;
        }
        if (maskBit(r, c)) dark = !dark;
        grid[r][c] = dark ? 2 : 1;
      }
    }
    upward = !upward;
  }

  // Write 15-bit format string
  const fmt = computeBchFormatBits(maskId);
  for (let i = 0; i <= 5; i++) {
    const bit = Boolean((fmt >> i) & 1);
    grid[8][i] = bit ? 2 : 1;
    grid[size - 1 - i][8] = bit ? 2 : 1;
  }
  grid[8][7] = ((fmt >> 6) & 1) ? 2 : 1;
  grid[8][8] = ((fmt >> 7) & 1) ? 2 : 1;
  grid[7][8] = ((fmt >> 8) & 1) ? 2 : 1;
  for (let i = 9; i <= 14; i++) {
    const bit = Boolean((fmt >> i) & 1);
    grid[14 - i][8] = bit ? 2 : 1;
    grid[8][size - 15 + i] = bit ? 2 : 1;
  }
  grid[size - 7][8] = ((fmt >> 6) & 1) ? 2 : 1;
  return grid;
}

function penaltyScore(grid, size) {
  let score = 0;
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    let runLen = 1;
    let prev = grid[r][0] === 2;
    if (prev) darkCount += 1;
    for (let c = 1; c < size; c++) {
      const d = grid[r][c] === 2;
      if (d) darkCount += 1;
      if (d === prev) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        prev = d;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runLen = 1;
    let prev = grid[0][c] === 2;
    for (let r = 1; r < size; r++) {
      const d = grid[r][c] === 2;
      if (d === prev) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        prev = d;
        runLen = 1;
      }
    }
  }
  const pct = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  const spec = QR_VERSIONS_M.find((v) => bytes.length <= v.totalData - 2);
  if (!spec) {
    throw new Error("URL exceeds maximum QR payload length (106 bytes).");
  }
  const codewords = buildCodewords(bytes, spec);
  const { modules, isFunc } = createMatrixWithFunctions(spec);

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = applyMaskAndFormat(modules, isFunc, codewords, spec.size, m);
    const s = penaltyScore(candidate, spec.size);
    if (s < bestScore) {
      bestScore = s;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.version,
    size: spec.size,
    matrix: bestGrid.map((row) => Array.from(row, (v) => v === 2)),
  };
}

export function buildQrSvgString(text, { sizePx = 220, marginModules = 2 } = {}) {
  const { size, matrix } = encodeQrMatrix(text);
  const total = size + marginModules * 2;
  let path = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        path += `M${c + marginModules},${r + marginModules}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" role="img" aria-label="QR code for student test link" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${path}" fill="#0b1d33"/></svg>`;
}

export function safeBuildQrSvgString(text, { sizePx = 220, marginModules = 2 } = {}) {
  try {
    return { ok: true, svg: buildQrSvgString(text, { sizePx, marginModules }) };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "Link exceeds QR code capacity. Copy or share the URL directly instead.",
    };
  }
}

export async function downloadQrPng(text, filename = "paper-ai-test-qr.png") {
  let encoded;
  try {
    encoded = encodeQrMatrix(text);
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "Link exceeds QR code capacity. Copy or share the URL directly instead.",
    };
  }
  const { size, matrix } = encoded;
  const margin = 4;
  const scale = 12;
  const dim = (size + margin * 2) * scale;
  const canvas = document.createElement("canvas");
  canvas.width = dim;
  canvas.height = dim;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dim, dim);
  ctx.fillStyle = "#0b1d33";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
      }
    }
  }
  const url = canvas.toDataURL("image/png");
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  return { ok: true };
}
