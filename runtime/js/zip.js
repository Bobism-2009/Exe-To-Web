/**
 * Minimal ZIP reader (store + deflate) and store-only writer for NXP packages.
 */

function u16(v, o) { return v[o] | (v[o + 1] << 8); }
function u32(v, o) {
  return (v[o] | (v[o + 1] << 8) | (v[o + 2] << 16) | (v[o + 3] << 24)) >>> 0;
}
function put16(o, v) { o.push(v & 0xff, (v >> 8) & 0xff); }
function put32(o, v) {
  o.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
}

export async function inflateRaw(data) {
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate-raw");
    const ab = await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(ab);
  }
  // Node fallback. Hidden from browser bundlers, which have DecompressionStream.
  const load = new Function("return import(arguments[0])");
  const zlib = await load("node:zlib");
  return new Promise((resolve, reject) => {
    zlib.inflateRaw(Buffer.from(data), (err, out) => {
      if (err) reject(err);
      else resolve(new Uint8Array(out));
    });
  });
}

export async function readZip(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 0x10000; i--) {
    if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a ZIP file (missing EOCD)");

  const count = u16(bytes, eocd + 10);
  let cdOff = u32(bytes, eocd + 16);
  const files = new Map();

  for (let n = 0; n < count; n++) {
    if (u32(bytes, cdOff) !== 0x02014b50) throw new Error("Bad ZIP central directory");
    const method = u16(bytes, cdOff + 10);
    const compSize = u32(bytes, cdOff + 20);
    const nameLen = u16(bytes, cdOff + 28);
    const extraLen = u16(bytes, cdOff + 30);
    const commentLen = u16(bytes, cdOff + 32);
    const localOff = u32(bytes, cdOff + 42);
    const name = new TextDecoder().decode(bytes.subarray(cdOff + 46, cdOff + 46 + nameLen));
    cdOff += 46 + nameLen + extraLen + commentLen;

    if (u32(bytes, localOff) !== 0x04034b50) throw new Error(`Bad local header: ${name}`);
    const lNameLen = u16(bytes, localOff + 26);
    const lExtraLen = u16(bytes, localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = compressed.slice();
    else if (method === 8) data = await inflateRaw(compressed);
    else throw new Error(`Unsupported ZIP compression ${method} for ${name}`);

    files.set(name.replace(/\\/g, "/"), data);
  }
  return files;
}

export function writeZipStore(entries) {
  // entries: [{ name, data: Uint8Array }]
  const locals = [];
  const central = [];
  let offset = 0;
  const out = [];

  for (const { name, data } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    const localStart = offset;
    // local file header
    put32(out, 0x04034b50);
    put16(out, 20);
    put16(out, 0);
    put16(out, 0); // store
    put16(out, 0);
    put16(out, 0);
    put32(out, 0); // crc skipped for simplicity (optional for store readers that trust CD)
    put32(out, data.length);
    put32(out, data.length);
    put16(out, nameBytes.length);
    put16(out, 0);
    for (const b of nameBytes) out.push(b);
    for (const b of data) out.push(b);
    offset = out.length;

    put32(central, 0x02014b50);
    put16(central, 20);
    put16(central, 20);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put32(central, 0);
    put32(central, data.length);
    put32(central, data.length);
    put16(central, nameBytes.length);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put32(central, 0);
    put32(central, localStart);
    for (const b of nameBytes) central.push(b);
    locals.push(name);
  }

  const cdStart = out.length;
  out.push(...central);
  put32(out, 0x06054b50);
  put16(out, 0);
  put16(out, 0);
  put16(out, entries.length);
  put16(out, entries.length);
  put32(out, out.length - cdStart);
  put32(out, cdStart);
  put16(out, 0);
  return new Uint8Array(out);
}
