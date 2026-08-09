/**
 * Host-side PNG → GIF for PopCap titles.
 * In-guest libpng/zlib inflate fails under the interpreter; GIF decode works
 * (blank_.gif). LZW stream follows omggif’s GifWriterOutputLZWCodeStream.
 */

async function inflateZlib(data) {
  if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
    const zlib = process.getBuiltinModule("node:zlib");
    return new Uint8Array(zlib.inflateSync(Buffer.from(data)));
  }
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate");
    const ab = await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(ab);
  }
  return null;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function decodeRgbaViaBitmap(bytes, mime) {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const blob = new Blob([bytes], { type: mime });
    const bmp = await createImageBitmap(blob);
    const w = bmp.width;
    const h = bmp.height;
    let ctx;
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(w, h);
      ctx = c.getContext("2d", { willReadFrequently: true });
    } else if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      ctx = c.getContext("2d", { willReadFrequently: true });
    } else {
      bmp.close?.();
      return null;
    }
    ctx.drawImage(bmp, 0, 0);
    const data = ctx.getImageData(0, 0, w, h);
    bmp.close?.();
    return { width: w, height: h, rgba: new Uint8Array(data.data) };
  } catch {
    return null;
  }
}

async function decodePngRgbaViaBitmap(png) {
  return decodeRgbaViaBitmap(png, "image/png");
}

/** JPEG → RGBA via host decoder (browser createImageBitmap, or jpeg-js in Node). */
export async function decodeJpegRgba(jpg) {
  if (!jpg || jpg.length < 4) return null;
  if (jpg[0] !== 0xff || jpg[1] !== 0xd8) return null;
  const viaBmp = await decodeRgbaViaBitmap(jpg, "image/jpeg");
  if (viaBmp) return viaBmp;
  try {
    const jpegJs = await import("jpeg-js");
    const decoded = jpegJs.decode(jpg, { useTArray: true, formatAsRGBA: true });
    if (!decoded?.width || !decoded?.height || !decoded?.data) return null;
    return {
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.data instanceof Uint8Array ? decoded.data : new Uint8Array(decoded.data),
    };
  } catch {
    return null;
  }
}

/**
 * @param {Uint8Array} png
 * @returns {Promise<{ width: number, height: number, rgba: Uint8Array } | null>}
 */
export async function decodePngRgba(png) {
  if (!png || png.length < 33) return null;
  if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return null;

  // Prefer native decode in the browser (no zlib dependency).
  const viaBmp = await decodePngRgbaViaBitmap(png);
  if (viaBmp) return viaBmp;

  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idats = [];
  let palette = null;
  let trans = null;

  while (off + 8 <= png.length) {
    const len = (png[off] << 24) | (png[off + 1] << 16) | (png[off + 2] << 8) | png[off + 3];
    const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === "IHDR" && len >= 13) {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trans = data;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }

  if (!width || !height || interlace || bitDepth !== 8) return null;
  if (![0, 2, 3, 4, 6].includes(colorType)) return null;

  let total = 0;
  for (const c of idats) total += c.length;
  const cat = new Uint8Array(total);
  let o = 0;
  for (const c of idats) {
    cat.set(c, o);
    o += c.length;
  }
  const inflated = await inflateZlib(cat);
  if (!inflated) return null;

  const bpp =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const stride = 1 + width * bpp;
  if (inflated.length < stride * height) return null;

  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(width * bpp);
  const cur = new Uint8Array(width * bpp);

  for (let y = 0; y < height; y++) {
    const row = inflated.subarray(y * stride, y * stride + stride);
    const filter = row[0];
    const src = row.subarray(1);
    for (let i = 0; i < cur.length; i++) {
      const x = src[i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 0xff;
      else if (filter === 2) v = (x + b) & 0xff;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) return null;
      cur[i] = v;
    }
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4;
      if (colorType === 0) {
        const g = cur[x];
        rgba[di] = g;
        rgba[di + 1] = g;
        rgba[di + 2] = g;
        rgba[di + 3] = 255;
      } else if (colorType === 2) {
        const si = x * 3;
        rgba[di] = cur[si];
        rgba[di + 1] = cur[si + 1];
        rgba[di + 2] = cur[si + 2];
        rgba[di + 3] = 255;
      } else if (colorType === 3) {
        const pi = cur[x] * 3;
        if (!palette || pi + 2 >= palette.length) return null;
        rgba[di] = palette[pi];
        rgba[di + 1] = palette[pi + 1];
        rgba[di + 2] = palette[pi + 2];
        rgba[di + 3] = trans && cur[x] < trans.length ? trans[cur[x]] : 255;
      } else if (colorType === 4) {
        const si = x * 2;
        const g = cur[si];
        rgba[di] = g;
        rgba[di + 1] = g;
        rgba[di + 2] = g;
        rgba[di + 3] = cur[si + 1];
      } else {
        const si = x * 4;
        rgba[di] = cur[si];
        rgba[di + 1] = cur[si + 1];
        rgba[di + 2] = cur[si + 2];
        rgba[di + 3] = cur[si + 3];
      }
    }
    prev.set(cur);
  }

  return { width, height, rgba };
}

/**
 * Uncompressed 32-bit BGRA TGA.
 * @param {{ topLeft?: boolean }} [opts] topLeft=true matches PVZ font TGAs (0x28);
 *   bottom-left (0x08) is the TGA default and what ImageLib expects for screens.
 */
export function encodeTga32(width, height, rgba, opts = {}) {
  const topLeft = opts.topLeft !== false;
  const out = new Uint8Array(18 + width * height * 4);
  out[2] = 2;
  out[12] = width & 0xff;
  out[13] = (width >> 8) & 0xff;
  out[14] = height & 0xff;
  out[15] = (height >> 8) & 0xff;
  out[16] = 32;
  out[17] = topLeft ? 0x28 : 0x08;
  let o = 18;
  if (topLeft) {
    for (let i = 0; i < width * height; i++) {
      const si = i * 4;
      out[o++] = rgba[si + 2];
      out[o++] = rgba[si + 1];
      out[o++] = rgba[si];
      out[o++] = rgba[si + 3];
    }
  } else {
    for (let y = height - 1; y >= 0; y--) {
      for (let x = 0; x < width; x++) {
        const si = (y * width + x) * 4;
        out[o++] = rgba[si + 2];
        out[o++] = rgba[si + 1];
        out[o++] = rgba[si];
        out[o++] = rgba[si + 3];
      }
    }
  }
  return out;
}

/**
 * LZW code stream (omggif GifWriterOutputLZWCodeStream), returns sub-block bytes
 * including the terminating 0-length block. Does not include min_code_size byte.
 */
function lzwEncode(indexStream, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const codeMask = clearCode - 1;
  const eoiCode = clearCode + 1;
  let nextCode = eoiCode + 1;
  let curCodeSize = minCodeSize + 1;
  let curShift = 0;
  let cur = 0;
  const out = [];
  let subLen = 0;
  const sub = [];
  const flushSub = (force) => {
    if (sub.length === 0 && !force) return;
    out.push(sub.length);
    for (let i = 0; i < sub.length; i++) out.push(sub[i]);
    sub.length = 0;
    subLen = 0;
  };

  const emitByte = (b) => {
    sub.push(b & 0xff);
    subLen++;
    if (subLen === 255) flushSub(false);
  };

  const emitBytesToBuffer = (bitBlockSize) => {
    while (curShift >= bitBlockSize) {
      emitByte(cur & 0xff);
      cur >>= 8;
      curShift -= 8;
    }
  };

  const emitCode = (c) => {
    cur |= c << curShift;
    curShift += curCodeSize;
    emitBytesToBuffer(8);
  };

  let ibCode = indexStream[0] & codeMask;
  let codeTable = Object.create(null);
  emitCode(clearCode);

  for (let i = 1; i < indexStream.length; i++) {
    const k = indexStream[i] & codeMask;
    const curKey = (ibCode << 8) | k;
    const curCode = codeTable[curKey];
    if (curCode === undefined) {
      emitCode(ibCode);
      if (nextCode === 4096) {
        emitCode(clearCode);
        nextCode = eoiCode + 1;
        curCodeSize = minCodeSize + 1;
        codeTable = Object.create(null);
      } else {
        if (nextCode >= 1 << curCodeSize) ++curCodeSize;
        codeTable[curKey] = nextCode++;
      }
      ibCode = k;
    } else {
      ibCode = curCode;
    }
  }

  emitCode(ibCode);
  emitCode(eoiCode);
  emitBytesToBuffer(1);
  if (sub.length) flushSub(false);
  out.push(0);
  return out;
}

/**
 * GIF89a with omggif-compatible LZW.
 */
export function encodeGif89a(width, height, rgba) {
  const pal = [];
  const map = new Map();
  let hasTrans = false;
  for (let p = 3; p < rgba.length; p += 4) if (rgba[p] < 128) hasTrans = true;
  if (hasTrans) {
    pal.push([0, 0, 0]);
    map.set(-1, 0);
  }

  const index = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (rgba[p + 3] < 128) {
      index[i] = 0;
      continue;
    }
    const key = (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    let idx = map.get(key);
    if (idx == null) {
      if (pal.length >= 256) {
        let best = hasTrans ? 1 : 0;
        let bestD = 1e9;
        for (let j = hasTrans ? 1 : 0; j < pal.length; j++) {
          const d =
            (pal[j][0] - rgba[p]) ** 2 +
            (pal[j][1] - rgba[p + 1]) ** 2 +
            (pal[j][2] - rgba[p + 2]) ** 2;
          if (d < bestD) {
            bestD = d;
            best = j;
          }
        }
        idx = best;
      } else {
        idx = pal.length;
        pal.push([rgba[p], rgba[p + 1], rgba[p + 2]]);
        map.set(key, idx);
      }
    }
    index[i] = idx;
  }

  let gctN = 0;
  while (1 << (gctN + 1) < pal.length) gctN++;
  if (pal.length <= 2) gctN = 0;
  else if (gctN < 1) gctN = 1;
  const gctSize = 1 << (gctN + 1);
  while (pal.length < gctSize) pal.push([0, 0, 0]);

  const minCodeSize = Math.max(2, gctN + 1);
  const bytes = [];
  const u16 = (v) => bytes.push(v & 0xff, (v >> 8) & 0xff);
  bytes.push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
  u16(width);
  u16(height);
  bytes.push(0x80 | gctN, 0, 0);
  for (const c of pal) bytes.push(c[0], c[1], c[2]);
  // Match PVZ blank_.gif: no Graphic Control Extension. Some Sexy GIF
  // paths are picky about GCE; transparency is baked as palette index 0
  // (black) which is fine for loadbar/reanim sprites.
  bytes.push(0x2c, 0, 0, 0, 0);
  u16(width);
  u16(height);
  bytes.push(0);
  bytes.push(minCodeSize);
  const lzw = lzwEncode(index, minCodeSize);
  for (let i = 0; i < lzw.length; i++) bytes.push(lzw[i]);
  bytes.push(0x3b);
  return new Uint8Array(bytes);
}

export async function pngToTga(png) {
  const img = await decodePngRgba(png);
  if (!img) return null;
  return encodeTga32(img.width, img.height, img.rgba);
}

export async function pngToGif(png) {
  const img = await decodePngRgba(png);
  if (!img) return null;
  return encodeGif89a(img.width, img.height, img.rgba);
}

/** Host-decode JPEG → GIF so Sexy skips the slow in-guest JPEG path. */
export async function jpegToGif(jpg) {
  const img = await decodeJpegRgba(jpg);
  if (!img) return null;
  return encodeGif89a(img.width, img.height, img.rgba);
}

/**
 * Decode first frame of a GIF89a/87a to RGBA (sync, no DOM).
 * Used to rebuild assets as TGA so in-guest ImageLib skips broken LZW.
 */
export function decodeGifRgbaSync(gif) {
  if (!gif || gif.length < 14) return null;
  if (gif[0] !== 0x47 || gif[1] !== 0x49 || gif[2] !== 0x46) return null;
  let p = 6;
  const screenW = gif[p] | (gif[p + 1] << 8);
  const screenH = gif[p + 2] | (gif[p + 3] << 8);
  const pf = gif[p + 4];
  p += 7;
  let gct = null;
  if (pf & 0x80) {
    const n = 1 << ((pf & 7) + 1);
    gct = gif.subarray(p, p + n * 3);
    p += n * 3;
  }
  let lct = null;
  let w = screenW;
  let h = screenH;
  let minCodeSize = 0;
  let stream = null;
  while (p < gif.length) {
    const b = gif[p++];
    if (b === 0x3b) break;
    if (b === 0x21) {
      p++; // label
      while (p < gif.length) {
        const n = gif[p++];
        if (!n) break;
        p += n;
      }
      continue;
    }
    if (b !== 0x2c) return null;
    if (p + 9 > gif.length) return null;
    w = gif[p + 4] | (gif[p + 5] << 8);
    h = gif[p + 6] | (gif[p + 7] << 8);
    const ip = gif[p + 8];
    p += 9;
    lct = null;
    if (ip & 0x80) {
      const n = 1 << ((ip & 7) + 1);
      lct = gif.subarray(p, p + n * 3);
      p += n * 3;
    }
    minCodeSize = gif[p++];
    const bytes = [];
    while (p < gif.length) {
      const n = gif[p++];
      if (!n) break;
      for (let i = 0; i < n && p < gif.length; i++) bytes.push(gif[p++]);
    }
    stream = bytes;
    break;
  }
  if (!stream || !w || !h) return null;
  const pal = lct || gct;
  if (!pal) return null;

  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = eoi + 1;
  let shift = 0;
  let cur = 0;
  let si = 0;
  const readCode = () => {
    while (shift < codeSize) {
      if (si >= stream.length) return -1;
      cur |= stream[si++] << shift;
      shift += 8;
    }
    const code = cur & ((1 << codeSize) - 1);
    cur >>>= codeSize;
    shift -= codeSize;
    return code;
  };
  const table = [];
  const indices = [];
  let prev = -1;
  const reset = () => {
    table.length = 0;
    for (let i = 0; i < clear; i++) table[i] = [i];
    next = eoi + 1;
    codeSize = minCodeSize + 1;
    prev = -1;
  };
  reset();
  for (;;) {
    const code = readCode();
    if (code < 0 || code === eoi) break;
    if (code === clear) {
      reset();
      continue;
    }
    let entry;
    if (code < next) entry = table[code];
    else if (code === next && prev >= 0) entry = table[prev].concat(table[prev][0]);
    else break;
    for (let i = 0; i < entry.length; i++) indices.push(entry[i]);
    if (prev >= 0 && next < 4096) {
      table[next++] = table[prev].concat(entry[0]);
      if (next === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prev = code;
  }

  const rgba = new Uint8Array(w * h * 4);
  const nPix = Math.min(indices.length, w * h);
  for (let i = 0; i < nPix; i++) {
    const idx = indices[i] * 3;
    const o = i * 4;
    if (idx + 2 < pal.length) {
      rgba[o] = pal[idx];
      rgba[o + 1] = pal[idx + 1];
      rgba[o + 2] = pal[idx + 2];
      rgba[o + 3] = 255;
    }
  }
  return { width: w, height: h, rgba };
}

export async function decodeGifRgba(gif) {
  const viaBmp = await decodeRgbaViaBitmap(gif, "image/gif");
  if (viaBmp) return viaBmp;
  return decodeGifRgbaSync(gif);
}

/** Uncompressed 24-bit BGR TGA, top-left origin (no alpha). */
export function encodeTga24(width, height, rgba) {
  const out = new Uint8Array(18 + width * height * 3);
  out[2] = 2;
  out[12] = width & 0xff;
  out[13] = (width >> 8) & 0xff;
  out[14] = height & 0xff;
  out[15] = (height >> 8) & 0xff;
  out[16] = 24;
  out[17] = 0x20; // top-left
  let o = 18;
  for (let i = 0; i < width * height; i++) {
    const si = i * 4;
    out[o++] = rgba[si + 2];
    out[o++] = rgba[si + 1];
    out[o++] = rgba[si];
  }
  return out;
}

/** Host-decode GIF → TGA so Sexy opens TGA before GIF and skips in-guest LZW. */
export async function gifToTga(gif) {
  const img = await decodeGifRgba(gif);
  if (!img) return null;
  // 24bpp top-left — 32bpp TGAs load then CRT-abort after SodRollCap under ImageLib.
  return encodeTga24(img.width, img.height, img.rgba);
}
