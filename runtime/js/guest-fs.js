/**
 * Virtual filesystem backed by NXP package assets + runtime writes.
 * Paths are normalized to forward-slash, case-insensitive keys.
 */

import {
  pngToGif,
  jpegToGif,
  decodeGifRgbaSync,
  decodeGifRgba,
  decodeJpegRgba,
  encodeGif89a,
} from "./png-tga.js";

function normPath(p) {
  let s = String(p || "").replace(/\0/g, "");
  // Win32 extended paths: \\?\C:\foo → C:/foo, \\?\UNC\server\share → //server/share
  if (s.startsWith("\\\\?\\UNC\\") || s.startsWith("//?/UNC/")) {
    s = "\\\\" + s.slice(8);
  } else if (s.startsWith("\\\\?\\") || s.startsWith("//?/")) {
    s = s.slice(4);
  }
  return s
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "");
}

function keyOf(p) {
  let s = normPath(p).toLowerCase();
  // Strip drive + synthetic install dir so C:/Godot/images/x → images/x
  s = s.replace(/^[a-z]:\//, "");
  s = s.replace(/^godot\//, "");
  return s;
}

export class GuestFS {
  constructor(assets = new Map()) {
    /** @type {Map<string, Uint8Array>} lowercase path -> bytes */
    this.files = new Map();
    /** Host-decoded full-color frames for DD present fill (key "WxH"). */
    /** @type {Map<string, { width: number, height: number, rgba: Uint8Array, path?: string }>} */
    this.hostRgbaBySize = new Map();
    /** @type {Map<number, { path: string, data: Uint8Array, pos: number, writeable: boolean }>} */
    this.handles = new Map();
    this.nextHandle = 0x8000;
    this.lastError = 0;

    for (const [path, data] of assets) {
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      this.files.set(keyOf(path), u8);
      // also store original casing path for listing
    }
  }

  seed(path, textOrBytes) {
    const data = typeof textOrBytes === "string"
      ? new TextEncoder().encode(textOrBytes)
      : textOrBytes instanceof Uint8Array
        ? textOrBytes
        : new Uint8Array(textOrBytes);
    this.files.set(keyOf(path), data);
  }

  resolve(path) {
    return this.files.get(keyOf(path)) || null;
  }

  exists(path) {
    return this.files.has(keyOf(path)) || this.isDir(path);
  }

  /** True if path is a directory that contains packed files (or an explicit dir marker). */
  isDir(path) {
    const k = keyOf(path);
    if (!k) return false;
    if (this.files.has(k + "/.")) return true;
    const prefix = k.endsWith("/") ? k : k + "/";
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /** WIN32_FILE_ATTRIBUTE_DATA fill helper */
  getAttributes(path) {
    const data = this.resolve(path);
    if (data) {
      this.lastError = 0;
      return {
        attrs: 0x20, // FILE_ATTRIBUTE_ARCHIVE
        sizeLow: data.length >>> 0,
        sizeHigh: 0,
      };
    }
    if (this.isDir(path)) {
      this.lastError = 0;
      return {
        attrs: 0x10, // FILE_ATTRIBUTE_DIRECTORY
        sizeLow: 0,
        sizeHigh: 0,
      };
    }
    this.lastError = 2; // ERROR_FILE_NOT_FOUND
    return null;
  }

  /**
   * FindFirstFileW-style listing. pattern may be "Mods\\*" or "SaveData\\*".
   * @returns {{ handle: number, name: string, attrs: number, size: number } | null}
   */
  findFirst(pattern) {
    const raw = normPath(pattern);
    let dir = raw;
    let filter = "*";
    const star = raw.lastIndexOf("/");
    if (star >= 0) {
      dir = raw.slice(0, star);
      filter = raw.slice(star + 1) || "*";
    } else if (raw.includes("*") || raw.includes("?")) {
      dir = "";
      filter = raw;
    }
    const prefix = dir ? keyOf(dir) + "/" : "";
    const names = [];
    const seen = new Set();
    for (const key of this.files.keys()) {
      if (prefix && !key.startsWith(prefix)) continue;
      const rest = prefix ? key.slice(prefix.length) : key;
      if (!rest || rest === ".") continue;
      const slash = rest.indexOf("/");
      const name = slash >= 0 ? rest.slice(0, slash) : rest;
      if (seen.has(name)) continue;
      seen.add(name);
      if (!matchGlob(filter, name)) continue;
      const full = prefix + name;
      const isDirectory = slash >= 0 || this.isDir(full);
      const file = this.files.get(full);
      names.push({
        name,
        attrs: isDirectory ? 0x10 : 0x20,
        size: file ? file.length : 0,
      });
    }
    if (names.length === 0) {
      this.lastError = 2;
      return null;
    }
    const h = this.nextHandle++;
    this.findHandles = this.findHandles || new Map();
    this.findHandles.set(h, { names, index: 1 });
    this.lastError = 0;
    return { handle: h, ...names[0] };
  }

  findNext(handle) {
    const st = this.findHandles?.get(handle >>> 0);
    if (!st) { this.lastError = 6; return null; }
    if (st.index >= st.names.length) { this.lastError = 18; return null; } // ERROR_NO_MORE_FILES
    const n = st.names[st.index++];
    this.lastError = 0;
    return n;
  }

  findClose(handle) {
    this.findHandles?.delete(handle >>> 0);
    return 1;
  }

  createFile(path, desiredAccess, creationDisposition) {
    const k = keyOf(path);
    const write = !!(desiredAccess & 0x40000000) || !!(desiredAccess & 0x10000000) || !!(desiredAccess & 2);
    const read = !!(desiredAccess & 0x80000000) || !!(desiredAccess & 1) || desiredAccess === 0 || desiredAccess === 0x00100000;
    let data = this.files.get(k);

    // creationDisposition: CREATE_NEW=1, CREATE_ALWAYS=2, OPEN_EXISTING=3, OPEN_ALWAYS=4, TRUNCATE=5
    if (creationDisposition === 2 || creationDisposition === 5) {
      data = new Uint8Array(0);
      this.files.set(k, data);
    } else if (creationDisposition === 1) {
      if (data) { this.lastError = 80; return 0xffffffff; } // ERROR_FILE_EXISTS
      data = new Uint8Array(0);
      this.files.set(k, data);
    } else if (creationDisposition === 4) {
      if (!data) { data = new Uint8Array(0); this.files.set(k, data); }
    } else {
      // OPEN_EXISTING
      if (!data) { this.lastError = 2; return 0xffffffff; }
    }

    // Copy buffer so writes don't mutate shared asset until flush
    const buf = new Uint8Array(data.length);
    buf.set(data);
    const h = this.nextHandle++;
    this.handles.set(h, {
      path: normPath(path),
      data: buf,
      pos: 0,
      writeable: write || creationDisposition === 2 || creationDisposition === 4 || creationDisposition === 1,
      readable: read || true,
    });
    this.lastError = 0;
    return h;
  }

  close(handle) {
    const f = this.handles.get(handle >>> 0);
    if (!f) return 0;
    if (f.writeable) this.files.set(keyOf(f.path), f.data);
    this.handles.delete(handle >>> 0);
    return 1;
  }

  read(handle, cpu, bufPtr, size) {
    const f = this.handles.get(handle >>> 0);
    if (!f) { this.lastError = 6; return 0; }
    const n = Math.min(size >>> 0, f.data.length - f.pos);
    for (let i = 0; i < n; i++) cpu.writeU8(Number(bufPtr) + i, f.data[f.pos + i]);
    f.pos += n;
    return n;
  }

  write(handle, cpu, bufPtr, size) {
    const f = this.handles.get(handle >>> 0);
    if (!f) { this.lastError = 6; return 0; }
    const n = size >>> 0;
    const need = f.pos + n;
    if (need > f.data.length) {
      const bigger = new Uint8Array(need);
      bigger.set(f.data);
      f.data = bigger;
    }
    for (let i = 0; i < n; i++) f.data[f.pos + i] = cpu.readU8(Number(bufPtr) + i);
    f.pos += n;
    this.files.set(keyOf(f.path), f.data);
    return n;
  }

  getSize(handle) {
    const f = this.handles.get(handle >>> 0);
    if (!f) { this.lastError = 6; return 0xffffffff; }
    return f.data.length >>> 0;
  }

  seek(handle, dist, method) {
    const f = this.handles.get(handle >>> 0);
    if (!f) { this.lastError = 6; return 0xffffffff; }
    let pos = f.pos;
    if (method === 0) pos = dist; // FILE_BEGIN
    else if (method === 1) pos = f.pos + dist; // FILE_CURRENT
    else if (method === 2) pos = f.data.length + dist; // FILE_END
    if (pos < 0) pos = 0;
    f.pos = pos;
    return pos >>> 0;
  }

  createDir(path) {
    const k = keyOf(path);
    if (!k) {
      this.lastError = 3; // ERROR_PATH_NOT_FOUND
      return 0;
    }
    // Explicit dir marker so GetFileAttributes / DirAccess see the folder.
    if (!this.files.has(k) && !this.files.has(k + "/.")) {
      this.files.set(k + "/.", new Uint8Array(0));
    }
    this.lastError = 0;
    return 1;
  }

  /**
   * PopCap ResourceManager reads idprefix from SetDefaults, but under this
   * emulator the XML attribute is never applied (idprefix keys never land in
   * the element attribute map). Bake each idprefix into Image/Sound/Font ids
   * and strip idprefix= so GetImageThrow("IMAGE_BLANK") matches the map.
   */
  expandPopCapResourceIds(path = "properties/resources.xml") {
    const raw = this.resolve(path);
    if (!raw) return false;
    let text = new TextDecoder().decode(raw);
    if (!/idprefix=/i.test(text)) return false;

    let idprefix = "";
    const out = [];
    // Process tag-by-tag; PopCap resources.xml is simple attribute XML.
    const re = /<([A-Za-z_][\w:]*)(\s+[^>]*?)?(\/?)>/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push(text.slice(last, m.index));
      last = re.lastIndex;
      const tag = m[1];
      let attrs = m[2] || "";
      const selfClose = m[3] === "/";

      if (tag === "SetDefaults") {
        const pref = attrs.match(/\bidprefix\s*=\s*"([^"]*)"/i);
        if (pref) idprefix = pref[1];
        attrs = attrs.replace(/\s*idprefix\s*=\s*"[^"]*"/i, "");
        out.push(selfClose ? `<${tag}${attrs} />` : `<${tag}${attrs}>`);
        continue;
      }

      if (tag === "Image" || tag === "Sound" || tag === "Font") {
        if (idprefix) {
          attrs = attrs.replace(/\bid\s*=\s*"([^"]*)"/i, (_, id) => {
            if (id.startsWith(idprefix)) return `id="${id}"`;
            return `id="${idprefix}${id}"`;
          });
        }
        out.push(selfClose ? `<${tag}${attrs} />` : `<${tag}${attrs}>`);
        continue;
      }

      if (tag === "Resources") {
        // new group may reset defaults in game; keep last idprefix (game does)
      }

      out.push(m[0]);
    }
    out.push(text.slice(last));
    this.seed(path, out.join(""));
    return true;
  }

  /**
   * Expand a PopCap SexyApp .pak (XOR 0xF7) into loose files.
   * Used when in-guest PakInterface parsing fails under emulation so
   * ResourceManager can open properties\\resources.xml etc. via the FS.
   * @returns {number} files extracted
   */
  extractPopCapPak(pakPath = "main.pak") {
    const raw = this.resolve(pakPath);
    if (!raw || raw.length < 16) return 0;
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw[i] ^ 0xf7;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const magic = view.getUint32(0, true);
    if (magic !== 0xbac04ac0) return 0;

    const records = [];
    let off = 8;
    while (off < data.length) {
      const flag = data[off];
      if (flag === 0x80) {
        off++;
        break;
      }
      if (flag !== 0) break;
      const nlen = data[off + 1];
      if (off + 2 + nlen + 12 > data.length) break;
      let name = "";
      for (let i = 0; i < nlen; i++) name += String.fromCharCode(data[off + 2 + i]);
      const size = view.getUint32(off + 2 + nlen, true);
      records.push({ name: name.replace(/\\/g, "/"), size });
      off += 2 + nlen + 4 + 8;
    }

    let content = off;
    let extracted = 0;
    for (const rec of records) {
      if (content + rec.size > data.length) break;
      const slice = data.subarray(content, content + rec.size);
      const copy = new Uint8Array(rec.size);
      copy.set(slice);
      // Don't overwrite loose assets already provided in the package.
      if (!this.files.has(keyOf(rec.name))) {
        this.files.set(keyOf(rec.name), copy);
        extracted++;
      }
      content += rec.size;
    }
    return extracted;
  }

  /**
   * For every .png without a sibling .gif/.jpg/.tga, synthesize a GIF.
   * In-guest libpng/zlib inflate is broken; simple omggif-style GIF89a works
   * (blank_.gif). Do not emit TGA — Sexy stops the ext search after a
   * successful open even when TGA decode fails, which would shadow GIF.
   * @returns {Promise<number>} GIF files written
   */
  async synthesizePngTgaFallbacks() {
    let n = 0;
    const keys = [...this.files.keys()];
    for (const key of keys) {
      if (!key.endsWith(".png")) continue;
      const base = key.slice(0, -4);
      if (
        this.files.has(base + ".gif") ||
        this.files.has(base + ".jpg") ||
        this.files.has(base + ".jpeg") ||
        this.files.has(base + ".tga")
      ) {
        continue;
      }
      const png = this.files.get(key);
      const gif = await pngToGif(png);
      if (!gif) continue;
      this.files.set(base + ".gif", gif);
      n++;
    }
    // JPEG→GIF: remove .jpg so extension search opens GIF (titlescreen, etc.).
    // In-guest JPEG is far slower than GIF LZW even with JIT.
    n += await this.synthesizeJpegGifFallbacks();
    // PopCap GIFs desync ImageLib LZW under emulation → empty mBits / black DD.
    // Host-decode and rewrite as the same simple GIF89a blank_.gif uses.
    n += await this.synthesizeGifReencodeFallbacks();
    // PvZ SFX probes .wav before .ogg and never calls BASS for SFX — ship WAVs.
    n += this.synthesizeOggWavFallbacks();
    return n;
  }

  /**
   * Replace every package .gif with a host-decoded → encodeGif89a rewrite so
   * in-guest ImageLib LZW stays on the known-good path.
   */
  async synthesizeGifReencodeFallbacks() {
    let n = 0;
    const keys = [...this.files.keys()];
    for (const key of keys) {
      if (!key.endsWith(".gif")) continue;
      const gif = this.files.get(key);
      if (!gif || gif.length < 14) continue;
      // Already our encoder signature path is fine; still re-encode for safety
      // when the stream is a stock PopCap GIF (often has GCE / larger LZW).
      let img = decodeGifRgbaSync(gif);
      if (!img) img = await decodeGifRgba(gif);
      if (!img?.rgba || !img.width || !img.height) continue;
      this.rememberHostRgba(key, img);
      const rebuilt = encodeGif89a(img.width, img.height, img.rgba);
      if (!rebuilt || rebuilt.length < 14) continue;
      this.files.set(key, rebuilt);
      n++;
    }
    return n;
  }

  rememberHostRgba(path, img, prefer = false) {
    if (!img?.rgba || !img.width || !img.height) return;
    const sizeKey = `${img.width}x${img.height}`;
    const p = String(path || "").toLowerCase();
    const entry = {
      width: img.width,
      height: img.height,
      rgba: img.rgba,
      path: p,
      quality: prefer ? 2 : 1, // prefer=JPEG/full decode beats GIF re-decode
    };
    if (!this.hostRgbaByPath) this.hostRgbaByPath = new Map();
    if (p) {
      const prevPath = this.hostRgbaByPath.get(p);
      if (!prevPath || (entry.quality | 0) >= (prevPath.quality | 0)) {
        this.hostRgbaByPath.set(p, entry);
      }
    }
    const prev = this.hostRgbaBySize.get(sizeKey);
    // Never let a later prefer=true (tree_bg, store, …) clobber titlescreen /
    // selector / lawn backgrounds. Higher quality always wins for the same role.
    const role = (s) => {
      if (!s) return "";
      if (s.includes("titlescreen")) return "title";
      if (s.includes("selector") && (s.includes("background") || s.includes("morewaystoplay") || s.includes("bg")))
        return "selector";
      if (s.includes("background1")) return "board";
      return "";
    };
    const prevRole = role(prev?.path);
    const nextRole = role(p);
    if (!prev) {
      this.hostRgbaBySize.set(sizeKey, entry);
      return;
    }
    if (nextRole === "title" && prevRole !== "title") {
      this.hostRgbaBySize.set(sizeKey, entry);
      return;
    }
    if (prevRole === "title" && nextRole !== "title") return;
    if ((entry.quality | 0) > (prev.quality | 0)) {
      this.hostRgbaBySize.set(sizeKey, entry);
      return;
    }
    if (prefer && (entry.quality | 0) >= (prev.quality | 0) && !prevRole) {
      this.hostRgbaBySize.set(sizeKey, entry);
    }
  }

  /** Full-color host frame by exact asset path (lowercase). */
  getHostRgba(path) {
    if (!path || !this.hostRgbaByPath) return null;
    return this.hostRgbaByPath.get(String(path).toLowerCase().replace(/\\/g, "/")) || null;
  }

  /**
   * Load host-converted music (MO3→OGG) so BASS_ChannelPlay can use Web Audio.
   * Looks for games/pvz/sounds/*.ogg beside the package (HTTP or Node fs).
   */
  async seedHostMusicFallbacks() {
    const names = ["sounds/mainmusic.ogg", "sounds/mainmusic_hihats.ogg"];
    let n = 0;
    for (const name of names) {
      if (this.files.has(name) && (this.files.get(name)?.length | 0) > 1000) continue;
      try {
        let bytes = null;
        if (typeof process !== "undefined" && process.versions?.node) {
          const { readFileSync, existsSync } = await import("fs");
          const { join, dirname } = await import("path");
          const { fileURLToPath } = await import("url");
          // runtime/js → repo root → games/pvz/<name>
          const here = dirname(fileURLToPath(import.meta.url));
          const root = join(here, "..", "..");
          const p = join(root, "games", "pvz", name);
          if (existsSync(p)) bytes = new Uint8Array(readFileSync(p));
        } else if (typeof fetch === "function") {
          const url = `/games/pvz/${name}`;
          const res = await fetch(url);
          if (res.ok) bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (bytes && bytes.length > 1000) {
          this.files.set(name, bytes);
          n++;
        }
      } catch {
        /* optional */
      }
    }
    if (n) this._hostMusicSeeded = n;
    return n;
  }

  /**
   * For every .ogg without a sibling .wav, write a short silent PCM WAV.
   * SexyApp opens sounds/foo.wav first; without it the ogg path opens but the
   * non-BASS SFX loader rejects the file and fatals the load thread.
   */
  synthesizeOggWavFallbacks() {
    let n = 0;
    const keys = [...this.files.keys()];
    for (const key of keys) {
      if (!key.endsWith(".ogg")) continue;
      const base = key.slice(0, -4);
      const wavKey = base + ".wav";
      if (this.files.has(wavKey)) continue;
      const ogg = this.files.get(key);
      // Scale silence length roughly with ogg size so durations aren't all identical.
      const ms = Math.min(2000, Math.max(80, ((ogg?.length || 0) / 16) | 0));
      this.files.set(wavKey, makeSilentWav(ms));
      // Also satisfy cached\sounds\... probes used before the real path.
      const parts = wavKey.split("/");
      if (parts.length >= 2 && parts[0] === "sounds") {
        const cached = "cached/" + wavKey;
        if (!this.files.has(cached)) this.files.set(cached, this.files.get(wavKey));
      }
      n++;
    }
    return n;
  }

  /**
   * Convert early-load JPEGs to GIF and delete the JPEG so Sexy opens GIF.
   * Resources use extensionless paths (e.g. titlescreen). Full background
   * catalog conversion is skipped — those are huge and load later.
   * @returns {Promise<number>} GIF files written
   */
  async synthesizeJpegGifFallbacks() {
    let n = 0;
    const keys = [...this.files.keys()];
    for (const key of keys) {
      const isJpeg = key.endsWith(".jpg") || key.endsWith(".jpeg");
      if (!isJpeg) continue;
      const base = key.endsWith(".jpeg") ? key.slice(0, -5) : key.slice(0, -4);
      const jpg = this.files.get(key);
      const isTitle = key.endsWith("/titlescreen.jpg") || key === "images/titlescreen.jpg";
      // Titlescreen always; other small UI JPEGs; skip large backgrounds.
      if (!isTitle && (!jpg || jpg.length > 48000)) continue;
      if (this.files.has(base + ".gif")) {
        this.files.delete(key);
        continue;
      }
      const decoded = await decodeJpegRgba(jpg);
      if (decoded) {
        // Keep full-color under both .jpg and .gif keys for present fill.
        this.rememberHostRgba(key, decoded, true);
        this.rememberHostRgba(base + ".gif", decoded, true);
      }
      const gif = await jpegToGif(jpg);
      if (!gif) continue;
      this.files.set(base + ".gif", gif);
      this.files.delete(key);
      n++;
    }
    // Large lawn JPEGs are skipped above (size gate) — still host-decode for DD fill.
    // PvZ day lawn art is 1400×600 (scrollable); present surface is 800×600 — store a crop.
    for (const key of [...this.files.keys()]) {
      if (!/^images\/background1[^/]*\.jpe?g$/i.test(key)) continue;
      const jpg = this.files.get(key);
      const decoded = await decodeJpegRgba(jpg);
      if (!decoded) continue;
      this.rememberHostRgba(key, decoded, true);
      if (decoded.width >= 800 && decoded.height >= 600) {
        const crop = cropRgba(decoded, 0, 0, 800, 600);
        if (crop) {
          this.rememberHostRgba(key.replace(/\.jpe?g$/i, "") + "@800x600", crop, true);
          // Also expose under stable keys for present fill.
          this.rememberHostRgba("images/background1@800x600.jpg", crop, true);
        }
      }
    }
    return n;
  }
}

/** Crop RGBA image to x,y,w,h. */
function cropRgba(img, x, y, w, h) {
  if (!img?.rgba || w <= 0 || h <= 0) return null;
  if (x + w > img.width || y + h > img.height) return null;
  const rgba = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    const src = ((y + row) * img.width + x) * 4;
    rgba.set(img.rgba.subarray(src, src + w * 4), row * w * 4);
  }
  return { width: w, height: h, rgba };
}

/** Minimal mono 16-bit PCM WAV (silence). */
function makeSilentWav(durationMs = 100, sampleRate = 22050) {
  const samples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = samples * 2;
  const buf = new Uint8Array(44 + dataSize);
  const v = new DataView(buf.buffer);
  const wstr = (o, s) => {
    for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i);
  };
  wstr(0, "RIFF");
  v.setUint32(4, 36 + dataSize, true);
  wstr(8, "WAVE");
  wstr(12, "fmt ");
  v.setUint32(16, 16, true); // PCM fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits
  wstr(36, "data");
  v.setUint32(40, dataSize, true);
  // sample bytes already zero (silence)
  return buf;
}

function matchGlob(pat, name) {
  if (pat === "*" || pat === "*.*") return true;
  // simple * / ? glob
  const re = new RegExp(
    "^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "i"
  );
  return re.test(name);
}

/** Default SaveData for Dungeon of Echoes when the release zip omitted it. */
export function seedDungeonSaveData(fs) {
  fs.seed(
    "SaveData/GameData.config",
    [
      "Level: 1",
      "Current Exp: 0",
      "Max Exp: 100",
      "Race: Human",
      "Character Name: Adventurer",
      "Current Warp: None",
      "",
      "---------------------",
      "",
      "Strength: 5",
      "Agility: 5",
      "Intelligence: 5",
      "Vitality: 5",
      "",
    ].join("\n")
  );
  fs.seed(
    "SaveData/34fsosc.config",
    [
      "Banned: False",
      "Offenses: 0",
      "Ban Code: None",
      "",
    ].join("\n")
  );
  fs.seed(
    "SaveData/README.txt",
    "Dungeon of Echoes SaveData (generated for NXW package).\n"
  );
  fs.seed("Mods/MODINFO.txt", "Modding API placeholder.\n");
  fs.seed("Mods/.", new Uint8Array(0));
  fs.seed("SaveData/.", new Uint8Array(0));
}
