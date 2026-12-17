import { inflateRaw } from "./zip.js";

const NXW_MAGIC = 0x0157584e; // "NXW\x01" little-endian
const NXW_DEFLATE = 4; // flags bit 2: payload is raw deflate

export function parseNXW(buffer) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 52) throw new Error("File too small for NXW header");

  const magic = view.getUint32(0, true);
  if (magic !== NXW_MAGIC) throw new Error("Not an NXW file (bad magic)");

  const version = view.getUint16(4, true);
  if (version !== 1) throw new Error(`Unsupported NXW version: ${version}`);

  const flags = view.getUint16(6, true);
  if (flags & NXW_DEFLATE) {
    throw new Error("Compressed NXW payload: use openNXW()");
  }
  const machine = view.getUint16(8, true);
  const subsystem = view.getUint16(10, true);
  const entryPoint = view.getUint32(12, true);
  const imageBaseLo = view.getUint32(16, true);
  const imageBaseHi = view.getUint32(20, true);
  const sizeOfImage = view.getUint32(24, true);
  const sizeOfHeaders = view.getUint32(28, true);
  const manifestLen = view.getUint32(32, true);
  const numSections = view.getUint16(36, true);
  const numImports = view.getUint16(38, true);
  const originalSize = view.getBigUint64(40, true);
  const crc32 = view.getUint32(48, true);

  const manifestStart = 52;
  const manifestEnd = manifestStart + manifestLen;
  if (manifestEnd > buffer.byteLength) throw new Error("Truncated manifest");

  const manifestText = new TextDecoder().decode(
    new Uint8Array(buffer, manifestStart, manifestLen)
  );
  const manifest = JSON.parse(manifestText);

  const secDirStart = manifestEnd;
  const secDirSize = numSections * 32;
  const sections = [];

  for (let i = 0; i < numSections; i++) {
    const off = secDirStart + i * 32;
    const nameBytes = new Uint8Array(buffer, off, 8);
    let name = "";
    for (let b = 0; b < 8 && nameBytes[b]; b++) name += String.fromCharCode(nameBytes[b]);

    sections.push({
      name,
      virtualAddress: view.getUint32(off + 8, true),
      virtualSize: view.getUint32(off + 12, true),
      rawSize: view.getUint32(off + 16, true),
      characteristics: view.getUint32(off + 20, true),
      fileOffset: view.getUint32(off + 24, true),
    });
  }

  let payloadStart = secDirStart + secDirSize;
  for (const sec of sections) {
    if (sec.fileOffset < payloadStart) payloadStart = sec.fileOffset;
  }

  const payload = new Uint8Array(buffer, payloadStart);

  return {
    flags: flags & ~NXW_DEFLATE,
    pe64: !!(flags & 1),
    isDll: !!(flags & 2) || !!manifest.dll,
    machine,
    subsystem,
    entryPoint,
    imageBase: imageBaseLo + imageBaseHi * 0x100000000,
    sizeOfImage,
    sizeOfHeaders,
    numImports,
    originalSize,
    crc32,
    manifest,
    sections,
    payload,
    payloadStart,
  };
}

// Accepts a plain NXW or one whose payload was stored with --compress (raw deflate).
export async function openNXW(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 52) throw new Error("File too small for NXW header");
  const flags = view.getUint16(6, true);
  if ((flags & NXW_DEFLATE) === 0) {
    return parseNXW(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  const manifestLen = view.getUint32(32, true);
  const numSections = view.getUint16(36, true);
  const payloadStart = 52 + manifestLen + numSections * 32;
  if (payloadStart > bytes.byteLength) throw new Error("Truncated compressed payload");
  const inflated = await inflateRaw(bytes.subarray(payloadStart));
  const out = new Uint8Array(payloadStart + inflated.length);
  out.set(bytes.subarray(0, payloadStart), 0);
  out.set(inflated, payloadStart);
  out[6] = flags & ~NXW_DEFLATE;
  return parseNXW(out.buffer);
}

export const MACHINE_NAMES = {
  0x014c: "i386",
  0x8664: "x86-64",
  0x01c0: "ARM",
  0xaa64: "ARM64",
};

export const SUBSYSTEM_NAMES = {
  1: "Native",
  2: "Windows GUI",
  3: "Windows Console",
  10: "EFI Application",
};
