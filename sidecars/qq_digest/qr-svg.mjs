// Pure-JS ISO/IEC 18004 QR Code Model 2 SVG data-URI generator (Byte mode, ECC Level L, Versions 1-12).
// Used when NapCat returns a fresh qrcodeUrl while cache/qrcode.png is missing or stale.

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

function buildRsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeRsEcc(data, eccLen) {
  const gen = buildRsGenerator(eccLen);
  const msg = new Uint8Array(data.length + eccLen);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.slice(data.length);
}

// Version 1..12, ECC Level L: [version, ecPerBlock, g1Count, g1Data, g2Count, g2Data, alignCoords]
const VERSION_SPECS_L = [
  [1, 7, 1, 19, 0, 0, []],
  [2, 10, 1, 34, 0, 0, [6, 18]],
  [3, 15, 1, 55, 0, 0, [6, 22]],
  [4, 20, 1, 80, 0, 0, [6, 26]],
  [5, 26, 1, 108, 0, 0, [6, 30]],
  [6, 18, 2, 68, 0, 0, [6, 34]],
  [7, 20, 2, 78, 0, 0, [6, 22, 38]],
  [8, 24, 2, 97, 0, 0, [6, 24, 42]],
  [9, 30, 2, 116, 0, 0, [6, 26, 46]],
  [10, 18, 2, 68, 2, 69, [6, 28, 50]],
  [11, 20, 4, 81, 0, 0, [6, 30, 54]],
  [12, 24, 2, 92, 2, 93, [6, 32, 58]],
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function computeFormatBits(maskId) {
  // ECC Level L = 01 (2 bits) + 3-bit maskId
  const data = (0b01 << 3) | maskId;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function selectSpecForBytes(byteLen) {
  for (const spec of VERSION_SPECS_L) {
    const [ver, , g1c, g1d, g2c, g2d] = spec;
    const totalData = g1c * g1d + g2c * g2d;
    const countBits = ver <= 9 ? 8 : 16;
    const maxBytes = Math.floor((totalData * 8 - 4 - countBits) / 8);
    if (byteLen <= maxBytes) return spec;
  }
  return null;
}

function encodeCodewords(bytes, spec) {
  const [ver, ecPerBlock, g1c, g1d, g2c, g2d] = spec;
  const totalData = g1c * g1d + g2c * g2d;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const capBits = totalData * 8;
  const termLen = Math.min(4, capBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes.push(v);
  }
  let padToggle = 0;
  while (dataBytes.length < totalData) {
    dataBytes.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1c; i++) {
    const blk = dataBytes.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(blk);
    ecBlocks.push(computeRsEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2c; i++) {
    const blk = dataBytes.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(blk);
    ecBlocks.push(computeRsEcc(blk, ecPerBlock));
  }

  const out = [];
  const maxDataLen = Math.max(g1d, g2d || 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]);
  }
  return out;
}

function buildMatrixTemplate(spec) {
  const [ver, , , , , , align] = spec;
  const size = 17 + 4 * ver;
  const mod = Array.from({ length: size }, () => new Uint8Array(size));
  const func = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mod[r][c] = dark ? 1 : 0;
      func[r][c] = 1;
    }
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(top + dr, left + dc, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }
  setFunc(size - 8, 8, true);

  for (let r = 0; r < align.length; r++) {
    for (let c = 0; c < align.length; c++) {
      const skipTopLeft = r === 0 && c === 0;
      const skipTopRight = r === 0 && c === align.length - 1;
      const skipBotLeft = r === align.length - 1 && c === 0;
      if (skipTopLeft || skipTopRight || skipBotLeft) continue;
      const cr = align[r];
      const cc = align[c];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      func[8][i] = 1;
      func[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) func[8][size - 1 - i] = 1;
  for (let i = 0; i < 7; i++) func[size - 1 - i][8] = 1;

  if (ver >= 7) {
    const vBits = computeVersionBits(ver);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(a, size - 11 + b, dark);
      setFunc(size - 11 + b, a, dark);
    }
  }

  return { size, mod, func };
}

function drawFormatInfo(mod, size, maskId) {
  const bits = computeFormatBits(maskId);
  for (let i = 0; i <= 5; i++) mod[8][i] = (bits >> i) & 1;
  mod[8][7] = (bits >> 6) & 1;
  mod[8][8] = (bits >> 7) & 1;
  mod[7][8] = (bits >> 8) & 1;
  for (let i = 9; i < 15; i++) mod[14 - i][8] = (bits >> i) & 1;

  for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = (bits >> (14 - i)) & 1;
  for (let i = 0; i < 7; i++) mod[size - 1 - i][8] = (bits >> i) & 1;
}

function placeDataAndSelectMask(template, codewords) {
  const { size, mod: baseMod, func } = template;
  const dataGrid = Array.from({ length: size }, (_, r) => Uint8Array.from(baseMod[r]));

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (!func[r][c]) {
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          }
          dataGrid[r][c] = bit;
          bitIdx++;
        }
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let maskId = 0; maskId < 8; maskId++) {
    const fn = MASK_FNS[maskId];
    const g = Array.from({ length: size }, (_, r) => {
      const row = new Uint8Array(size);
      for (let c = 0; c < size; c++) {
        row[c] = func[r][c] ? dataGrid[r][c] : dataGrid[r][c] ^ (fn(r, c) ? 1 : 0);
      }
      return row;
    });
    drawFormatInfo(g, size, maskId);
    const score = computePenalty(g, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = maskId;
      bestGrid = g;
    }
  }
  void bestMask;
  return { size, grid: bestGrid };
}

function computePenalty(g, size) {
  let score = 0;
  for (let r = 0; r < size; r++) {
    let runColor = g[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (g[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = g[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = g[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (g[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = g[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = g[r][c];
      if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) score += 3;
    }
  }
  const hasFinderSeq = (arr, len) => {
    let count = 0;
    for (let i = 0; i <= len - 11; i++) {
      const a =
        arr[i] === 1 &&
        arr[i + 1] === 0 &&
        arr[i + 2] === 1 &&
        arr[i + 3] === 1 &&
        arr[i + 4] === 1 &&
        arr[i + 5] === 0 &&
        arr[i + 6] === 1 &&
        arr[i + 7] === 0 &&
        arr[i + 8] === 0 &&
        arr[i + 9] === 0 &&
        arr[i + 10] === 0;
      const b =
        arr[i] === 0 &&
        arr[i + 1] === 0 &&
        arr[i + 2] === 0 &&
        arr[i + 3] === 0 &&
        arr[i + 4] === 1 &&
        arr[i + 5] === 0 &&
        arr[i + 6] === 1 &&
        arr[i + 7] === 1 &&
        arr[i + 8] === 1 &&
        arr[i + 9] === 0 &&
        arr[i + 10] === 1;
      if (a || b) count++;
    }
    return count;
  };
  for (let r = 0; r < size; r++) score += 40 * hasFinderSeq(g[r], size);
  const col = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) col[r] = g[r][c];
    score += 40 * hasFinderSeq(col, size);
  }
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (g[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/**
 * Generates an SVG QR code data URI for a short text/URL payload.
 * Returns empty string if text is empty or exceeds QR Version 12 Level L capacity.
 */
export function renderQrSvgDataUrl(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const bytes = Buffer.from(raw, 'utf8');
  const spec = selectSpecForBytes(bytes.length);
  if (!spec) return '';
  const codewords = encodeCodewords(bytes, spec);
  const template = buildMatrixTemplate(spec);
  const { size, grid } = placeDataAndSelectMask(template, codewords);

  const margin = 4;
  const viewSize = size + margin * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (grid[r][c]) {
        const start = c;
        while (c < size && grid[r][c]) c++;
        parts.push(`M${start + margin},${r + margin}h${c - start}v1h-${c - start}z`);
      } else {
        c++;
      }
    }
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>` +
    `<path d="${parts.join('')}" fill="#000000"/>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
