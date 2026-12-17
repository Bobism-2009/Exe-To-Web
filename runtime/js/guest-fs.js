/**
 * Virtual filesystem backed by NXP package assets + runtime writes.
 * Paths are normalized to forward-slash, case-insensitive keys.
 */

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
  // Strip drive + synthetic install dir so C:/NXW/images/x → images/x
  s = s.replace(/^[a-z]:\//, "");
  s = s.replace(/^nxw\//, "");
  return s;
}

export class GuestFS {
  constructor(assets = new Map()) {
    /** @type {Map<string, Uint8Array>} lowercase path -> bytes */
    this.files = new Map();
    /** Host-decoded full-color frames for DD present fill (key "WxH"). */
    /** @type {Map<string, { width: number, height: number, rgba: Uint8Array, path?: string }>} */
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

