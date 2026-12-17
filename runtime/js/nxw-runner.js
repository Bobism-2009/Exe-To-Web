import { X86CPU } from "./x86-cpu.js";
import { X64CPU } from "./x64-cpu.js";
import { createWin32Stubs } from "./win32-stubs.js";
import { createBassStubs } from "./gpu/bass-stubs.js";
import { DisplaySurface, isGuiPackage } from "./display.js";
import { detectUnsupportedGraphics } from "./graphics-detect.js";
import { GuestFS } from "./guest-fs.js";

function readU16(mem, addr) {
  return mem[addr] | (mem[addr + 1] << 8);
}
function readU32(mem, addr) {
  return (mem[addr] | (mem[addr + 1] << 8) | (mem[addr + 2] << 16) | (mem[addr + 3] << 24)) >>> 0;
}
function writeU32(mem, addr, v) {
  mem[addr] = v & 0xff;
  mem[addr + 1] = (v >> 8) & 0xff;
  mem[addr + 2] = (v >> 16) & 0xff;
  mem[addr + 3] = (v >> 24) & 0xff;
}
function writeU64(mem, addr, v) {
  v = Number(v);
  writeU32(mem, addr, v >>> 0);
  writeU32(mem, addr + 4, Math.floor(v / 0x100000000) >>> 0);
}
function readU64(mem, addr) {
  return readU32(mem, addr) + readU32(mem, addr + 4) * 0x100000000;
}
function alignUp(n, a) {
  return (n + a - 1) & ~(a - 1);
}

function basename(p) {
  return String(p).replace(/\\/g, "/").split("/").pop();
}

function normalizeDllName(name) {
  return basename(name).toLowerCase();
}

export class NXWRunner {
  /**
   * @param {object} nxwOrPackage single NXW object, or { modules, entryIndex, pe64, assets }
   * @param {{ jit?: boolean }} [options]
   */
  constructor(nxwOrPackage, options = {}) {
    this.options = options;
    this.guiMode = false;
    this.display = options.display || new DisplaySurface();
    if (nxwOrPackage.modules) {
      this.package = nxwOrPackage;
      this.modules = nxwOrPackage.modules.map((m) => ({
        name: m.name,
        nxw: m.nxw,
        base: 0,
        exports: new Map(),
        exportsByOrd: new Map(),
      }));
      this.entryIndex = nxwOrPackage.entryIndex ?? 0;
      this.assets = nxwOrPackage.assets || new Map();
      this.pe64 = !!nxwOrPackage.pe64;
      this.nxw = this.modules[this.entryIndex].nxw;
    } else {
      this.package = null;
      this.modules = [{
        name: basename(nxwOrPackage.manifest?.source || "main.exe"),
        nxw: nxwOrPackage,
        base: 0,
        exports: new Map(),
        exportsByOrd: new Map(),
      }];
      this.entryIndex = 0;
      this.assets = new Map();
      this.pe64 = !!nxwOrPackage.pe64;
      this.nxw = nxwOrPackage;
    }

    this.fs = new GuestFS(this.assets);

    let totalImage = 0;
    for (const m of this.modules) totalImage += alignUp(m.nxw.sizeOfImage, 0x10000);
    const extra = this.pe64 ? 0x4000000 : 0x800000; // 64MiB heap headroom for PE64 (Godot threads)
    this.guestBase = this.pe64 ? 0x140000000 : 0x400000;
    // 32-bit CPU indexes memory by guest VA; 64-bit uses guestBase translation.
    this.memorySize = this.pe64
      ? Math.max(totalImage + extra, 16 * 1024 * 1024)
      : Math.max(this.guestBase + totalImage + extra, 32 * 1024 * 1024);
    this.memory = new Uint8Array(this.memorySize);

    const jit = options.jit !== false;
    this.cpu = this.pe64
      ? new X64CPU(this.memory, this.guestBase, { jit })
      : new X86CPU(this.memory, this.memorySize, {
          jit,
          jitReady: options.jitReady !== false,
          jitWorkersOnly: options.jitWorkersOnly === true,
        });
    this.cpu.onMemorySwap = (view) => {
      this.memory = view;
    };

    this.importMap = new Map();
    this.moduleByName = new Map();
    this.stubBase = this.guestBase + totalImage + 0x100000;
    this.nextStub = this.stubBase;
    this.heapBase = this.guestBase + totalImage + 0x200000;
    this.consoleOut = [];
    /** @type {number[]} queued stdin bytes (host console) */
    this.stdinBuf = [];
    this.stdinWaiting = false;
    /** Set true after guest startup so early CRT cin probes don't block the UI. */
    this.stdinEnabled = false;
    this._stdinWaitResolve = null;
    this.stopRequested = false;
    this.loadedHandles = new Map();
    this.nextHandle = 0x2000;

    // Prefer PE subsystem; also flip on first CreateWindow
    if (isGuiPackage(nxwOrPackage) || options.gui) this.guiMode = true;
    this.graphicsNeeds = detectUnsupportedGraphics(nxwOrPackage);
    if (this.graphicsNeeds.unsupported && this.display) {
      for (const a of this.graphicsNeeds.apis) this.display.noteGpuLibrary(a);
    }
  }

  writeConsole(text) {
    try {
      const s = String(text ?? "");
      if (!s) return;
      // Cap individual chunks — a corrupted WriteFile length must not allocate gigabytes.
      const chunk = s.length > 65536 ? s.slice(0, 65536) + "…[truncated]\n" : s;
      this.consoleOut.push(chunk);
      this._consoleChars = (this._consoleChars || 0) + chunk.length;
      this._consoleDirty = true;
      this._consoleCache = null;
      // Keep ~1.5MB of log so join/DOM updates cannot hit "Invalid string length".
      const MAX = 1_500_000;
      while (this._consoleChars > MAX && this.consoleOut.length > 1) {
        const dropped = this.consoleOut.shift();
        this._consoleChars -= dropped.length;
      }
    } catch {
      // Never let host logging abort the guest.
      this.consoleOut = ["[console truncated]\n"];
      this._consoleChars = this.consoleOut[0].length;
      this._consoleDirty = true;
      this._consoleCache = null;
    }
  }

  getConsoleText() {
    if (this._consoleCache != null && !this._consoleDirty) return this._consoleCache;
    try {
      this._consoleCache = this.consoleOut.join("");
    } catch {
      // Last-resort: drop oldest half and retry.
      const n = this.consoleOut.length >> 1;
      this.consoleOut.splice(0, n);
      this._consoleChars = this.consoleOut.reduce((a, t) => a + t.length, 0);
      this._consoleCache = this.consoleOut.join("");
    }
    this._consoleDirty = false;
    return this._consoleCache;
  }

  /** Push a line of console input (adds trailing newline if missing). */
  pushConsoleInput(line) {
    const s = String(line ?? "");
    for (let i = 0; i < s.length; i++) this.stdinBuf.push(s.charCodeAt(i) & 0xff);
    if (!s.endsWith("\n")) this.stdinBuf.push(0x0a);
    this.writeConsole(s.endsWith("\n") ? s : s + "\n");
    this.stdinWaiting = false;
    if (this._stdinWaitResolve) {
      const r = this._stdinWaitResolve;
      this._stdinWaitResolve = null;
      r();
    }
  }

  peekStdin() {
    return this.stdinBuf.length ? this.stdinBuf[0] : null;
  }

  readStdin() {
    return this.stdinBuf.length ? this.stdinBuf.shift() : null;
  }

  /**
   * Guest wants a stdin byte. Returns:
   *   number | null (have byte / empty) — or use blockStdin() for yield control.
   */
  blockStdin() {
    if (this.stdinBuf.length) return false;
    if (!this.stdinEnabled) return false; // behave as empty without pausing the host
    this.stdinWaiting = true;
    return true; // caller should return "yield"
  }

  enableStdin(reason = "") {
    if (this.stdinEnabled) return;
    this.stdinEnabled = true;
    if (reason) this.writeConsole(`[console input ready: ${reason}]\n`);
  }

  /** Block runAsync until pushConsoleInput or stop. */
  waitForStdin() {
    if (this.stdinBuf.length || this.stopRequested) return Promise.resolve();
    this.stdinWaiting = true;
    return new Promise((resolve) => {
      this._stdinWaitResolve = resolve;
    });
  }

  requestStop() {
    this.stopRequested = true;
    this.stdinWaiting = false;
    if (this._stdinWaitResolve) {
      const r = this._stdinWaitResolve;
      this._stdinWaitResolve = null;
      r();
    }
    this.cpu.halted = true;
  }

  hostOffset(guestAddr) {
    if (this.pe64) return Number(guestAddr) - this.guestBase;
    return guestAddr >>> 0;
  }

  /**
   * PE executable sections + a tiny ret-marker page after the image.
   * Do NOT blanket-mark the stub arena: it overlaps the guest heap
   * (heapBase = stubBase + 1MB). Import trampolines are allowed via
   * importMap / isImport instead of being treated as executable bytes.
   */
  refreshExecRanges() {
    if (!this.pe64 || !this.cpu.setExecRanges) return;
    const ranges = [];
    for (const mod of this.modules) {
      for (const sec of mod.nxw.sections || []) {
        if (sec.characteristics & 0x20000000) {
          const start = mod.base + (sec.virtualAddress >>> 0);
          const size = Math.max(sec.virtualSize || 0, sec.rawSize || 0) >>> 0;
          ranges.push({ start, end: start + size });
        }
      }
    }
    // callEmulated / callDllMain plant 0xC3 ret markers here
    ranges.push({ start: this.imageEnd, end: this.imageEnd + 0x1000 });
    this.cpu.setExecRanges(ranges);
  }

  load() {
    let offset = 0;
    for (const mod of this.modules) {
      const aligned = alignUp(mod.nxw.sizeOfImage, 0x10000);
      mod.base = this.guestBase + offset;
      mod.host = this.pe64 ? offset : (mod.base >>> 0);
      this.mapModule(mod);
      this.applyRelocs(mod);
      this.buildExportMap(mod);
      this.moduleByName.set(normalizeDllName(mod.name), mod);
      // Also register without extension and with common variants
      const bare = normalizeDllName(mod.name).replace(/\.(dll|exe)$/i, "");
      this.moduleByName.set(bare, mod);
      this.moduleByName.set(bare + ".dll", mod);
      this.moduleByName.set(bare + ".exe", mod);
      if (mod.nxw.manifest.moduleName) {
        this.moduleByName.set(normalizeDllName(mod.nxw.manifest.moduleName), mod);
      }
      offset += aligned;
    }
    this.imageEnd = this.guestBase + offset;

    this.refreshExecRanges();
    this.patchMsvcLocaleNames();

    for (const mod of this.modules) {
      this.patchImports(mod);
    }

    // bass.dll: real code can't drive audio under emulation — host stubs via Web Audio.
    this.installBassHostStubs();

    this.cpu.setImportHandler({
      isImport: (addr) => this.importMap.has(this.pe64 ? Number(addr) : (addr >>> 0)),
      call: (addr, cpu) => this.dispatchImport(addr, cpu),
    });
    this.setupStack();
    // FS/GS → TEB required before DllMain (UPX and CRT use fs:[...] on i386)
    this.initPeTlsAndTeb();
    if (this.pe64) {
      this.installGodotAesHooks();
    }

    // DLL_PROCESS_ATTACH for DLL modules (skip bass — stubs replace it)
    for (let i = 0; i < this.modules.length; i++) {
      const mod = this.modules[i];
      if (i === this.entryIndex) continue;
      if (/^bass\.dll$/i.test(mod.name)) continue;
      if (mod.nxw.manifest.dll || (mod.nxw.flags & 2)) {
        this.callDllMain(mod, 1);
      }
    }
  }

  /**
   * Replace bass.dll exports with host handlers.
   * Register the real export VAs in importMap so both GetProcAddress and direct
   * calls into the EAT hit the stub (apps often GetProcAddress BASS then CALL eax).
   */
  installBassHostStubs() {
    if (this.pe64) return;
    const mod = this.findModule("bass.dll");
    if (!mod || mod.synthetic) return;
    const bass = createBassStubs(this);
    const exports = mod.nxw?.manifest?.exports;
    if (!Array.isArray(exports) || !exports.length) return;
    mod.exports = new Map();
    mod.exportsByOrd = new Map();
    let n = 0;
    const install = (name, handler, va) => {
      this.importMap.set(va >>> 0, { dll: "bass.dll", fn: name, handler });
      mod.exports.set(name, va >>> 0);
      mod.exports.set(name.toLowerCase(), va >>> 0);
      n++;
    };
    for (const exp of exports) {
      const name = exp.name || `_ord${exp.ordinal}`;
      const handler =
        bass.handlers[name] ||
        bass.resolve("bass.dll", name) ||
        (() => ({ value: 1, stdcall: 4 }));
      const exportVa = ((mod.base + (exp.rva >>> 0)) >>> 0);
      install(name, handler, exportVa);
      if (exp.ordinal != null) mod.exportsByOrd.set(exp.ordinal, exportVa);
    }
    // Aliases missing from some bass.dll EATs but still GetProcAddress'd.
    for (const name of ["BASS_SetGlobalVolumes", "BASS_GetGlobalVolumes"]) {
      if (mod.exports.has(name)) continue;
      const handler = bass.handlers[name] || (() => ({ value: 1, stdcall: 3 }));
      const stubAddr = this.nextStub;
      this.nextStub += 32;
      install(name, handler, stubAddr);
    }
    this.writeConsole(`[bass] host-stubbed ${n} exports at EAT VAs (skip native bass.dll)\n`);
  }

  /**
   * MSVC std::locale("English_United States") throws without a code-page suffix
   * under our NLS stubs. Rewrite to classic "C" so CRT init can proceed.
   */
  patchMsvcLocaleNames() {
    const needle = "English_United States";
    const mem = this.memory;
    for (let i = 0; i < mem.length - needle.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (mem[i + j] !== needle.charCodeAt(j)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      mem[i] = 0x43; // 'C'
      mem[i + 1] = 0;
    }
  }

  /**
   * Windows x64: GS → TEB, TEB+0x58 → TLS slot array, PE TLS template copied in.
   * Godot/MinGW relies on this for thread-local / CRT state.
   */
  initPeTlsAndTeb() {
    const cpu = this.cpu;
    const stubs = this.getStubs();
    const alloc = (n) => {
      if (stubs.allocGuest) return stubs.allocGuest(n);
      const a = this.nextStub;
      this.nextStub += (n + 15) & ~15;
      return a;
    };

    const tlsInfo = this._loadPeTlsTemplate();
    const tebInfo = this.createThreadTeb(alloc, tlsInfo);
    this.mainTeb = tebInfo.teb;
    this.tlsTemplate = tlsInfo;

    cpu.gsBase = tebInfo.teb;
    cpu.fsBase = tebInfo.teb;
  }

  /**
   * Find mbedtls AES-NI ECB crypt (aesenc loop) and host-accelerate it.
   * Godot encrypts hundreds of thousands of blocks during init — too slow to interpret.
   */
  installGodotAesHooks() {
    if (!this.pe64 || typeof this.cpu.installAesNiEcbHook !== "function") return;
    const cpu = this.cpu;
    const entry = this.modules[this.entryIndex];
    if (!entry) return;
    const base = entry.base;
    const end = base + entry.nxw.sizeOfImage;
    // Signature: mov rax,[rcx+8]; mov r10d,[rcx]; mov r11d,edx; lea rcx,[rcx+rax*4+0x10]
    // then later: 66 0f 38 dc (AESENC)
    for (let a = base; a < end - 24; a++) {
      if (cpu.readU8(a) !== 0x48 || cpu.readU8(a + 1) !== 0x8b || cpu.readU8(a + 2) !== 0x41 || cpu.readU8(a + 3) !== 0x08)
        continue;
      if (cpu.readU8(a + 4) !== 0x44 || cpu.readU8(a + 5) !== 0x8b || cpu.readU8(a + 6) !== 0x11) continue;
      if (cpu.readU8(a + 7) !== 0x41 || cpu.readU8(a + 8) !== 0x89 || cpu.readU8(a + 9) !== 0xd3) continue;
      // Confirm AESENC appears within next 64 bytes
      let hasAes = false;
      for (let i = 10; i < 64; i++) {
        if (
          cpu.readU8(a + i) === 0x66 &&
          cpu.readU8(a + i + 1) === 0x0f &&
          cpu.readU8(a + i + 2) === 0x38 &&
          cpu.readU8(a + i + 3) === 0xdc
        ) {
          hasAes = true;
          break;
        }
      }
      if (!hasAes) continue;
      cpu.installAesNiEcbHook(a);
      return;
    }
  }

  /** Parse PE TLS directory once; returns null if absent. */
  _loadPeTlsTemplate() {
    const entry = this.modules[this.entryIndex];
    if (!entry) return null;
    const cpu = this.cpu;
    const base = entry.base;
    const view = this.memory;
    const host = (g) => this.hostOffset(g);
    const e_lfanew = readU32(view, host(base + 0x3c));
    const opt = base + e_lfanew + 24;
    const magic = readU16(view, host(opt));
    if (magic !== 0x20b) return null;
    const dd = opt + 112;
    const tlsRva = readU32(view, host(dd + 9 * 8));
    const tlsSize = readU32(view, host(dd + 9 * 8 + 4));
    if (!tlsRva || tlsSize < 40) return null;
    const tls = base + tlsRva;
    return {
      startVa: Number(cpu.readU64(tls + 0)),
      endVa: Number(cpu.readU64(tls + 8)),
      indexVa: Number(cpu.readU64(tls + 16)),
      zeroFill: readU32(view, host(tls + 32)),
    };
  }

  /**
   * Allocate a TEB + TLS block for a native thread (main or worker).
   * Workers must not share main's thread_local storage.
   */
  createThreadTeb(allocFn, tlsInfo) {
    const cpu = this.cpu;
    const stubs = this.getStubs();
    const alloc =
      allocFn ||
      ((n) => {
        if (stubs.allocGuest) return stubs.allocGuest(n);
        const a = this.nextStub;
        this.nextStub += (n + 15) & ~15;
        return a;
      });
    const info = tlsInfo || this.tlsTemplate || this._loadPeTlsTemplate();

    const teb = alloc(0x1000);
    const peb = this.mainPeb || alloc(0x1000);
    if (!this.mainPeb) {
      this.mainPeb = peb;
      for (let i = 0; i < 0x1000; i++) cpu.writeU8(peb + i, 0);
    }
    const tlsSlots = alloc(64 * 8);
    for (let i = 0; i < 0x1000; i++) cpu.writeU8(teb + i, 0);
    for (let i = 0; i < 64 * 8; i++) cpu.writeU8(tlsSlots + i, 0);

    if (this.pe64) {
      cpu.writeU64(teb + 0x30, teb); // NtTib.Self
      cpu.writeU64(teb + 0x60, peb); // ProcessEnvironmentBlock
      cpu.writeU64(teb + 0x58, tlsSlots); // ThreadLocalStoragePointer
    } else {
      // 32-bit TEB / NT_TIB
      cpu.writeU32(teb + 0x00, 0xffffffff); // ExceptionList end marker
      cpu.writeU32(teb + 0x04, 0x00100000); // StackBase
      cpu.writeU32(teb + 0x08, 0x00010000); // StackLimit
      cpu.writeU32(teb + 0x18, teb); // NtTib.Self / TEB*
      cpu.writeU32(teb + 0x1c, 0); // EnvironmentPointer
      cpu.writeU32(teb + 0x20, 0); // ArbitraryUserPointer
      cpu.writeU32(teb + 0x24, 0x1000); // ClientId.UniqueProcess
      cpu.writeU32(teb + 0x28, 0x1001); // ClientId.UniqueThread
      cpu.writeU32(teb + 0x2c, tlsSlots); // ThreadLocalStoragePointer
      cpu.writeU32(teb + 0x30, peb); // ProcessEnvironmentBlock
      // Minimal PEB
      cpu.writeU32(peb + 0x00, 0); // InheritedAddressSpace / BeingDebugged
      cpu.writeU32(peb + 0x08, this.modules[this.entryIndex]?.base || 0x400000); // ImageBaseAddress
      cpu.writeU32(peb + 0x0c, 0); // Ldr (null for now)
    }

    if (info) {
      const rawSize = Math.max(0, info.endVa - info.startVa);
      const total = rawSize + (info.zeroFill >>> 0);
      const tlsData = alloc(Math.max(total, 8));
      for (let i = 0; i < total; i++) cpu.writeU8(tlsData + i, 0);
      for (let i = 0; i < rawSize; i++) cpu.writeU8(tlsData + i, cpu.readU8(info.startVa + i));
      const tlsIndex = 0;
      if (info.indexVa) cpu.writeU32(info.indexVa, tlsIndex);
      if (this.pe64) cpu.writeU64(tlsSlots + tlsIndex * 8, tlsData);
      else cpu.writeU32(tlsSlots + tlsIndex * 4, tlsData);
    }

    return { teb, tlsSlots };
  }

  mapModule(mod) {
    const nxw = mod.nxw;
    const baseHost = mod.host;
    const hdrSize = Math.min(nxw.sizeOfHeaders, nxw.payload.length);
    if (hdrSize > 0) {
      this.memory.set(nxw.payload.subarray(0, hdrSize), baseHost);
    }
    for (const sec of nxw.sections) {
      const srcOff = sec.fileOffset - nxw.payloadStart;
      const dest = baseHost + sec.virtualAddress;
      const rawSize = sec.rawSize >>> 0;
      const virtSize = Math.max(sec.virtualSize >>> 0, rawSize);
      if (srcOff < 0 || srcOff + rawSize > nxw.payload.length) continue;
      if (dest + rawSize > this.memory.length) continue;
      if (rawSize > 0) {
        this.memory.set(nxw.payload.subarray(srcOff, srcOff + rawSize), dest);
      }
      // PE BSS: bytes past rawSize up to virtualSize must be zero.
      if (virtSize > rawSize) {
        const z0 = dest + rawSize;
        const z1 = Math.min(dest + virtSize, this.memory.length);
        if (z1 > z0) this.memory.fill(0, z0, z1);
      }
    }
  }

  applyRelocs(mod) {
    const preferred = Number(mod.nxw.imageBase);
    const actual = Number(mod.base);
    const delta = actual - preferred;
    if (delta === 0) return;

    const relocRva = mod.nxw.manifest.relocRva | 0;
    const relocSize = mod.nxw.manifest.relocSize | 0;
    if (!relocRva || !relocSize) return;

    let off = this.hostOffset(mod.base + relocRva);
    const end = off + relocSize;
    while (off + 8 <= end && off + 8 <= this.memory.length) {
      const pageRva = readU32(this.memory, off);
      const blockSize = readU32(this.memory, off + 4);
      if (blockSize < 8) break;
      const count = (blockSize - 8) / 2;
      for (let i = 0; i < count; i++) {
        const entry = readU16(this.memory, off + 8 + i * 2);
        const type = entry >> 12;
        const rel = entry & 0xfff;
        const host = this.hostOffset(mod.base + pageRva + rel);
        if (type === 0) continue; // ABSOLUTE
        if (type === 3) {
          // HIGHLOW
          const v = (readU32(this.memory, host) + delta) >>> 0;
          writeU32(this.memory, host, v);
        } else if (type === 10) {
          // DIR64
          const v = readU64(this.memory, host) + delta;
          writeU64(this.memory, host, v);
        }
      }
      off += blockSize;
    }
  }

  buildExportMap(mod) {
    const list = mod.nxw.manifest.exports || [];
    for (const e of list) {
      const addr = mod.base + (e.rva >>> 0);
      mod.exports.set(e.name, addr);
      mod.exports.set(e.name.toLowerCase(), addr);
      mod.exportsByOrd.set(e.ordinal >>> 0, addr);
    }
  }

  findModule(dllName) {
    return this.moduleByName.get(normalizeDllName(dllName)) || null;
  }

  resolveExport(dllName, fn) {
    const mod = this.findModule(dllName);
    if (!mod) return null;
    if (typeof fn === "number" || /^ord_\d+$/i.test(fn)) {
      const ord = typeof fn === "number" ? fn : parseInt(String(fn).replace(/^ord_/i, ""), 10);
      return mod.exportsByOrd.get(ord) || null;
    }
    return mod.exports.get(fn) || mod.exports.get(String(fn).toLowerCase()) || null;
  }

  getStubs() {
    if (!this._stubs) this._stubs = createWin32Stubs(this);
    return this._stubs;
  }

  patchImports(mod) {
    const stubs = this.getStubs();
    const base = mod.base;
    const baseHost = this.hostOffset(base);
    const peOff = readU32(this.memory, baseHost + 0x3c);
    const optOff = baseHost + peOff + 24;
    const magic = readU16(this.memory, optOff);
    const pe64 = magic === 0x20b;
    const ddOff = optOff + (pe64 ? 112 : 96);
    const importRva = readU32(this.memory, ddOff + 8);
    if (!importRva) return;

    const rvaToHost = (rva) => this.hostOffset(base + rva);
    const ptrSize = pe64 ? 8 : 4;
    const impHost = rvaToHost(importRva);

    for (let idx = 0; idx < 256; idx++) {
      const desc = impHost + idx * 20;
      const nameRva = readU32(this.memory, desc + 12);
      const iatRva = readU32(this.memory, desc + 16);
      const iltRva = readU32(this.memory, desc);
      if (!nameRva && !iatRva && !iltRva) break;

      const dllHost = rvaToHost(nameRva);
      let dll = "";
      for (let p = dllHost; this.memory[p]; p++) dll += String.fromCharCode(this.memory[p]);

      const thunkRva = iltRva || iatRva;
      const iatHost = rvaToHost(iatRva || thunkRva);
      const lookupHost = rvaToHost(thunkRva);

      for (let t = 0; t < 4096; t++) {
        const to = lookupHost + t * ptrSize;
        let val;
        let isOrd = false;
        if (pe64) {
          val = readU64(this.memory, to);
          if (!val) break;
          isOrd = val >= 0x8000000000000000;
        } else {
          val = readU32(this.memory, to);
          if (!val) break;
          isOrd = !!(val & 0x80000000);
        }

        let fn = "";
        if (isOrd) fn = `ord_${val & 0xffff}`;
        else {
          const nameRvaHint = pe64 ? Number(val) : val;
          const ibn = rvaToHost(nameRvaHint);
          for (let p = ibn + 2; this.memory[p]; p++) fn += String.fromCharCode(this.memory[p]);
        }

        const iatSlot = iatHost + t * ptrSize;

        // Prefer in-package module export
        const exportAddr = this.resolveExport(dll, isOrd ? (val & 0xffff) : fn);
        if (exportAddr) {
          if (pe64) writeU64(this.memory, iatSlot, exportAddr);
          else writeU32(this.memory, iatSlot, exportAddr >>> 0);
          continue;
        }

        const dataAddr = stubs.resolveData?.(dll, fn) || 0;
        if (dataAddr) {
          if (pe64) writeU64(this.memory, iatSlot, dataAddr);
          else writeU32(this.memory, iatSlot, dataAddr >>> 0);
          continue;
        }

        const handler = stubs.resolve(dll, fn);
        const stubAddr = this.nextStub;
        this.nextStub += 32;
        this.importMap.set(this.pe64 ? stubAddr : (stubAddr >>> 0), { dll, fn, handler });
        if (pe64) writeU64(this.memory, iatSlot, stubAddr);
        else writeU32(this.memory, iatSlot, stubAddr >>> 0);
      }
    }
  }

  setupStack() {
    const stackReserve = 0x100000;
    const stackTop = this.imageEnd + stackReserve;
    if (this.pe64) {
      this.cpu.rsp = stackTop;
      this.cpu.rbp = stackTop;
      this.cpu.esp = stackTop >>> 0;
      this.cpu.ebp = stackTop >>> 0;
    } else {
      this.cpu.esp = stackTop >>> 0;
      this.cpu.ebp = stackTop >>> 0;
    }
    this.getStubs().initMemory(this.cpu, this.guestBase, stackTop);
  }

  callDllMain(mod, reason) {
    if (!mod.nxw.entryPoint) return;
    const entry = mod.base + mod.nxw.entryPoint;
    const cpu = this.cpu;
    // UPX NRV unpack + import resolve can take millions of instructions
    const maxSteps = 20_000_000;
    if (this.pe64) {
      cpu.rcx = mod.base;
      cpu.rdx = reason;
      cpu.r8 = 0;
      const retMark = this.imageEnd + 0x20;
      this.memory[this.hostOffset(retMark)] = 0xc3;
      cpu.push64(retMark);
      cpu.rip = entry;
      let n = 0;
      while (!cpu.halted && n < maxSteps) {
        cpu.step();
        cpu.steps++;
        n++;
        if (cpu.rip === retMark) {
          cpu.rsp = Number(cpu.rsp) + 8;
          break;
        }
      }
    } else {
      const retMark = 0xdeadc0de;
      const base = mod.base >>> 0;
      const imageEnd = (base + (mod.nxw.sizeOfImage >>> 0)) >>> 0;
      cpu.push32(0);
      cpu.push32(reason);
      cpu.push32(base);
      cpu.push32(retMark);
      const frameEsp = cpu.esp >>> 0;
      cpu.eip = entry >>> 0;
      let n = 0;
      while (!cpu.halted && n < maxSteps) {
        const eip = cpu.eip >>> 0;
        // Modified UPX: popa; popf; jmp OEP — OEP displacement sometimes
        // decrypts wrong; if jmp leaves the image, treat DllMain as success.
        if (
          eip >= base + 0x1000 &&
          eip < imageEnd &&
          cpu.readU8(eip) === 0xe9 &&
          cpu.readU8(eip - 3) === 0x61 &&
          cpu.readU8(eip - 2) === 0x66 &&
          cpu.readU8(eip - 1) === 0x9d
        ) {
          const rel = cpu.readU32(eip + 1) | 0;
          const dest = (eip + 5 + rel) >>> 0;
          if (dest < base || dest >= imageEnd) {
            cpu.eax = 1;
            cpu.esp = frameEsp;
            cpu.eip = retMark;
            continue;
          }
        }
        cpu.step();
        cpu.steps++;
        n++;
        if (cpu.eip === retMark) {
          cpu.esp = (cpu.esp + 4) >>> 0;
          break;
        }
      }
      if (cpu.halted) {
        cpu.halted = false;
        throw new Error(`DllMain of ${mod.name || "module"} exited during PROCESS_ATTACH`);
      }
    }
  }

  callEmulated(addr, maxSteps = 100000) {
    const cpu = this.cpu;
    if (this.pe64) {
      const retMark = this.imageEnd + 0x10;
      const markHost = this.hostOffset(retMark);
      if (markHost >= 0 && markHost < this.memory.length) this.memory[markHost] = 0xc3;
      // Microsoft x64: 32-byte shadow space below the return address
      const savedRsp = Number(cpu.rsp);
      cpu.rsp = savedRsp - 0x20;
      cpu.esp = cpu.rsp >>> 0;
      cpu.push64(retMark);
      cpu.rip = Number(addr);
      let n = 0;
      while (!cpu.halted && n < maxSteps) {
        cpu.step();
        cpu.steps++;
        n++;
        // Callee `ret` already popped retMark into rip
        if (cpu.rip === retMark) {
          cpu.rsp = savedRsp;
          cpu.esp = savedRsp >>> 0;
          break;
        }
      }
      return Number(cpu.rax) >>> 0;
    }
    const retMark = 0xdeadc0de;
    cpu.push32(retMark);
    cpu.eip = addr >>> 0;
    let n = 0;
    const useJit = !!(cpu.jit && cpu.jitReady && typeof cpu.jit.tryRunBlock === "function");
    if (useJit && typeof cpu.ensureJit === "function") cpu.ensureJit();
    // Host-driven calls (ShowGameSelector etc.) must not stop at the interactive
    // sliceLimit — that truncates long ctors after asset load (steps ≫ 2^31).
    const savedSlice = cpu.sliceLimit;
    cpu.sliceLimit = cpu.steps + maxSteps + 1;
    try {
      while (!cpu.halted && n < maxSteps) {
        if (useJit) {
          const before = cpu.steps;
          try {
            cpu.jit.tryRunBlock();
          } catch (e) {
            // Keep going: CS/Sleep parks during image clones are normal.
            if (!(e && (e.name === "ThreadPark" || e.message === "yield"))) throw e;
            if (typeof this.pumpWorkers === "function") this.pumpWorkers(500_000);
          }
          const advanced = cpu.steps - before;
          n += advanced > 0 ? advanced : 1;
          if (!(advanced > 0)) {
            cpu.step();
            cpu.steps++;
            n++;
          }
        } else {
          cpu.step();
          cpu.steps++;
          n++;
        }
        // Nested RtlUnwind requested abort of SEH handler call
        if (this._sehUnwind) break;
        // Callee `ret` / `ret N` already popped retMark into eip.
        if (cpu.eip === retMark) break;
      }
    } finally {
      cpu.sliceLimit = savedSlice;
    }
    if (cpu.halted) cpu.halted = false;
    return cpu.eax >>> 0;
  }

  /**
   * Synthetic HMODULE for system DLLs that exist only as win32 stubs
   * (kernel32, user32, …) so LoadLibrary/GetProcAddress work at runtime.
   */
  ensureSystemModule(name) {
    const norm = normalizeDllName(name);
    let mod = this.moduleByName.get(norm);
    if (mod) return mod;
    const bare = norm.replace(/\.(dll|exe)$/i, "");
    // Carve a unique fake image base in the stub region
    const base = this.nextStub;
    this.nextStub += 0x1000;
    mod = {
      name: bare + ".dll",
      base,
      exports: new Map(),
      exportsByOrd: new Map(),
      synthetic: true,
      nxw: { sizeOfImage: 0x1000, entryPoint: 0, manifest: {}, flags: 0 },
    };
    this.modules.push(mod);
    this.moduleByName.set(norm, mod);
    this.moduleByName.set(bare, mod);
    this.moduleByName.set(bare + ".dll", mod);
    return mod;
  }

  ensureExportTrampoline(mod, fnName) {
    const n = String(fnName);
    const existing = mod.exports.get(n) || mod.exports.get(n.toLowerCase());
    if (existing) return existing;
    const stubs = this.getStubs();
    const handler = stubs.resolve?.(mod.name, n) || stubs.resolve?.(normalizeDllName(mod.name), n);
    if (!handler) return 0;
    const stubAddr = this.nextStub;
    this.nextStub += 32;
    this.importMap.set(this.pe64 ? stubAddr : (stubAddr >>> 0), {
      dll: mod.name,
      fn: n,
      handler,
    });
    mod.exports.set(n, stubAddr);
    mod.exports.set(n.toLowerCase(), stubAddr);
    return stubAddr;
  }

  loadLibrary(name) {
    let mod = this.findModule(name);
    if (!mod) {
      // Always succeed for LoadLibrary of common system DLLs we stub.
      mod = this.ensureSystemModule(name);
    }
    const handle = this.nextHandle++;
    this.loadedHandles.set(handle, mod);
    this.loadedHandles.set(mod.base >>> 0, mod);
    return mod.base; // HMODULE = image base (Windows convention)
  }

  getProcAddress(moduleBaseOrHandle, nameOrOrd) {
    let mod = null;
    const key = Number(moduleBaseOrHandle);
    for (const m of this.modules) {
      if (m.base === key) { mod = m; break; }
    }
    if (!mod && this.loadedHandles.has(key >>> 0)) {
      mod = this.loadedHandles.get(key >>> 0);
    }
    if (!mod && this.loadedHandles.has(key)) {
      mod = this.loadedHandles.get(key);
    }
    if (!mod) return 0;
    if (typeof nameOrOrd === "number" || (typeof nameOrOrd === "string" && /^\d+$/.test(nameOrOrd))) {
      return mod.exportsByOrd.get(Number(nameOrOrd)) || 0;
    }
    const n = String(nameOrOrd);
    const hit = mod.exports.get(n) || mod.exports.get(n.toLowerCase());
    if (hit) return hit;
    // Lazy trampoline into win32 stubs (incl. SetThreadDescription etc.)
    return this.ensureExportTrampoline(mod, n);
  }

  dispatchImport(addr, cpu) {
    const key = this.pe64 ? Number(addr) : (addr >>> 0);
    const info = this.importMap.get(key);
    if (!info) return 0;
    cpu.importCalls++;
    let result;
    try {
      result = info.handler(cpu);
    } catch (e) {
      // ThreadPark is cooperative scheduling (Sleep/Wait/ExitThread) — must
      // propagate so pumpOneThread can park/resume. Swallowing it made Wait*
      // return WAIT_OBJECT_0 and froze LoadingThreadProc after a few assets.
      if (e && e.message === "thread-park") throw e;
      // Host stub bugs (e.g. Invalid string length) must not kill the tab.
      this.writeConsole(
        `[host] ${info.dll}::${info.fn} threw: ${e?.message || e}\n`
      );
      if (this.pe64) {
        cpu.rax = 0;
        cpu.eax = 0;
      } else {
        cpu.eax = 0;
      }
      return 0;
    }
    if (result === "halt" || result === "yield") return result;
    // { value, stdcall } — stdcall = number of stack args to clean (32-bit WINAPI)
    if (result && typeof result === "object") {
      const v = result.value ?? 0;
      if (this.pe64) {
        cpu.rax = Number(v);
        cpu.eax = v >>> 0;
      } else {
        cpu.eax = v >>> 0;
      }
      return result;
    }
    if (typeof result === "number") {
      if (this.pe64) {
        cpu.rax = Number(result);
        cpu.eax = result >>> 0;
      } else {
        cpu.eax = result >>> 0;
      }
    }
    return result;
  }

  run() {
    this.load();
    const entryMod = this.modules[this.entryIndex];
    const entry = entryMod.base + entryMod.nxw.entryPoint;
    const result = this.cpu.run(entry);
    return {
      ...result,
      consoleOut: this.getConsoleText(),
      gui: !!(this.guiMode || this.display?.hwnd),
      display: this.display,
    };
  }

  /**
   * Run with host yields so the browser stays responsive.
   * Slices CPU work every `sliceSteps`, and also resumes after GUI GetMessage yields.
   * @param {{ onFrame?: () => Promise<void>|void, maxFrames?: number, sliceSteps?: number, maxWallMs?: number }} [opts]
   */
  async runAsync(opts = {}) {
    this.load();
    if (this.cpu && opts.maxSteps != null) this.cpu.maxSteps = opts.maxSteps;
    this.stopRequested = false;
    const entryMod = this.modules[this.entryIndex];
    const entry = entryMod.base + entryMod.nxw.entryPoint;
    const sliceSteps = opts.sliceSteps ?? 500_000;
    const maxFrames = opts.maxFrames ?? 3600;
    const maxWallMs = opts.maxWallMs ?? 120_000;
    const interactive = opts.interactive !== false;
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();

    this.cpu.sliceLimit = this.cpu.steps + sliceSteps;
    let result = this.cpu.run(entry);
    let frames = 0;
    let idleFrames = 0;
    let lastStatusPaint = 0;

    while (!result.halted && !this.stopRequested && frames < maxFrames) {
      const wall = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      if (!interactive && wall >= maxWallMs) break;
      if (!result.yielded) break;

      frames++;
      const stdinWait = !!this.stdinWaiting && !result.sliceYield;
      const guiIdle = result.yielded && !result.sliceYield && !this.stdinWaiting;
      if (guiIdle) idleFrames++;
      else idleFrames = 0;

      const consoleDirty = !!this._consoleDirty;
      // Keep Screen informative while Godot is still in ClassDB / pre-window init.
      if (
        this.display &&
        !this.display.hwnd &&
        !(this.hostGL?.swapCount > 0) &&
        wall - lastStatusPaint > 250
      ) {
        lastStatusPaint = wall;
        const log = this.getConsoleText();
        const errs = log
          .split(/\r?\n/)
          .filter((l) => /ERROR:|WARNING:|MessageBox|ud2|SSE4/.test(l))
          .slice(-6);
        this.display.showInitStatus(
          `Emulating… ${(this.cpu.steps / 1e6).toFixed(1)}M steps`,
          errs.length
            ? errs
            : [
                `${(this.cpu.steps / 1e6).toFixed(1)}M steps · frames=${frames}`,
                "Waiting for CreateWindow / HostGL SwapBuffers",
              ]
        );
      } else {
        this.display?.present();
      }
      this.display?.onHostFrame();
      if (typeof opts.onConsole === "function" && consoleDirty) {
        opts.onConsole(this.getConsoleText());
      }
      if (typeof opts.onStdinWait === "function") opts.onStdinWait(stdinWait);

      if (stdinWait && interactive) {
        await this.waitForStdin();
        if (this.stopRequested) break;
      } else if (typeof opts.onFrame === "function") {
        await opts.onFrame();
      } else if (typeof requestAnimationFrame === "function") {
        await new Promise((r) => requestAnimationFrame(r));
      } else {
        await new Promise((r) => setTimeout(r, 0));
      }

      // Interactive console sessions: don't die on wall clock while the user thinks
      if (interactive && stdinWait) {
        /* keep going */
      } else if (interactive && wall >= maxWallMs && !this.stdinWaiting) {
        // still running compute — extend only while actively waiting for input was handled above
        if (wall >= maxWallMs * 3) break;
      }

      this.cpu.sliceLimit = this.cpu.steps + sliceSteps;
      result = this.cpu.run(false);
    }

    if (result.yielded && !result.halted && this.guiMode && !this.stopRequested) {
      this.display?.postQuit(0);
      this.cpu.sliceLimit = this.cpu.steps + sliceSteps;
      result = this.cpu.run(false);
    }
    this.display?.present();
    if (typeof opts.onStdinWait === "function") opts.onStdinWait(false);

    const gui = !!(this.guiMode || this.display?.hwnd);
    const gpuApis = [
      ...new Set([
        ...(this.graphicsNeeds?.apis || []),
        ...(this.display ? [...this.display.gpuLibraries] : []),
      ]),
    ];
    const glSwaps = this.hostGL?.swapCount || 0;
    // No real guest window/frame — always explain on Screen (ignore stray GDI draws).
    const blankScreen =
      !!this.guiMode &&
      !!this.display &&
      glSwaps === 0 &&
      !this.display.hwnd;
    if (blankScreen) {
      const log = this.getConsoleText();
      const errLines = log
        .split(/\r?\n/)
        .filter((l) => /ERROR:|WARNING:|MessageBox|HostGL|ud2|Unsupported|SSE4/.test(l))
        .slice(-8);
      this.display.showUnsupportedGraphicsNotice(
        gpuApis,
        [
          "Init did not reach CreateWindow — not a missing-GL-only issue.",
          ...errLines,
        ]
      );
      this.writeConsole(
        `[graphics] Screen stayed blank (no HWND yet; HostGL swaps=${glSwaps}).` +
          (gpuApis.length ? ` Guest later wants: ${gpuApis.join(", ")}.` : "") +
          `\n`
      );
    } else if (glSwaps > 0) {
      this.writeConsole(`[HostGL] presented ${glSwaps} swap(s), ${this.hostGL.drawCount} GL draw/clear call(s)\n`);
    }

    return {
      ...result,
      consoleOut: this.getConsoleText(),
      gui,
      display: this.display,
      frames,
      idleFrames,
      stopped: !!this.stopRequested,
      blankScreen: !!blankScreen,
      gpuApis,
      glSwaps,
    };
  }
}

export { isGuiPackage } from "./display.js";

export function runNXW(nxw, options = {}) {
  return new NXWRunner(nxw, options).run();
}

export function runPackage(pkg, options = {}) {
  return new NXWRunner(pkg, options).run();
}

export async function runNXWAsync(nxw, options = {}) {
  return new NXWRunner(nxw, options).runAsync(options);
}

export async function runPackageAsync(pkg, options = {}) {
  return new NXWRunner(pkg, options).runAsync(options);
}
