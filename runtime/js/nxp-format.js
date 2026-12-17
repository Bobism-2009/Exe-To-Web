import { openNXW } from "./nxw-format.js";
import { readZip } from "./zip.js";

/**
 * Parse an .nxp ZIP package into a runnable package descriptor.
 *
 * Expected layout:
 *   package.json
 *   modules/<name>.nxw|.nxd
 *   assets/... (optional)
 */
export async function parseNXP(buffer) {
  const files = await readZip(buffer);
  const pkgRaw = files.get("package.json");
  if (!pkgRaw) throw new Error("NXP package missing package.json");

  const meta = JSON.parse(new TextDecoder().decode(pkgRaw));
  if (!meta.entry) throw new Error("package.json missing \"entry\"");

  const modules = [];
  const moduleList = meta.modules || [];

  if (moduleList.length === 0) {
    // Auto-discover modules/
    for (const [path, data] of files) {
      if (!path.startsWith("modules/")) continue;
      if (!/\.(nxw|nxd)$/i.test(path)) continue;
      const nxw = await openNXW(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      const base = path.split("/").pop().replace(/\.(nxw|nxd)$/i, "");
      modules.push({
        file: path,
        name: guessModuleName(nxw, base),
        nxw,
      });
    }
  } else {
    for (const m of moduleList) {
      const path = m.file.startsWith("modules/") ? m.file : `modules/${m.file}`;
      const data = files.get(path);
      if (!data) throw new Error(`Missing module file: ${path}`);
      const nxw = await openNXW(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      modules.push({
        file: path,
        name: m.name || guessModuleName(nxw, path),
        nxw,
      });
    }
  }

  if (modules.length === 0) throw new Error("NXP package has no modules");

  const entryKey = meta.entry.replace(/^modules\//, "");
  let entryIndex = modules.findIndex((m) =>
    m.file.endsWith(entryKey) ||
    m.name.toLowerCase() === entryKey.toLowerCase() ||
    m.name.toLowerCase() === entryKey.toLowerCase().replace(/\.(nxw|nxd|exe|dll)$/i, "") + ".exe" ||
    m.file.replace(/^modules\//, "") === entryKey
  );
  if (entryIndex < 0) {
    entryIndex = modules.findIndex((m) => !(m.nxw.flags & 2) && !m.nxw.manifest.dll);
  }
  if (entryIndex < 0) entryIndex = 0;

  const assets = new Map();
  for (const [path, data] of files) {
    if (path.startsWith("assets/")) assets.set(path.slice("assets/".length), data);
  }

  const pe64 = modules.every((m) => m.nxw.pe64) ? true
    : modules.every((m) => !m.nxw.pe64) ? false
    : null;
  if (pe64 === null) throw new Error("Mixed 32-bit and 64-bit modules in one NXP package");

  return {
    name: meta.name || "package",
    entryIndex,
    modules,
    assets,
    pe64,
    meta,
  };
}

function guessModuleName(nxw, fallback) {
  if (nxw.manifest.moduleName) return nxw.manifest.moduleName;
  const src = (nxw.manifest.source || fallback).replace(/\\/g, "/").split("/").pop();
  return src;
}

export function isZipBuffer(buffer) {
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07);
}
