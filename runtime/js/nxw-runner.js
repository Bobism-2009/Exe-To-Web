import { X86CPU } from "./x86-cpu.js";
import { X64CPU } from "./x64-cpu.js";
import { createWin32Stubs } from "./win32-stubs.js";
import { createBassStubs } from "./gpu/bass-stubs.js";
import { DisplaySurface, isGuiPackage } from "./display.js";
import { detectUnsupportedGraphics } from "./graphics-detect.js";
import { GuestFS, seedDungeonSaveData } from "./guest-fs.js";
import { decodeGifRgbaSync } from "./png-tga.js";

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

function isLoadAssetPath(path) {
  const p = String(path).replace(/\\/g, "/").toLowerCase();
  if (/\.(sig|dll|exe|pak)$/i.test(p)) return false;
  return (
    /\.(gif|wav|png|jpg|jpeg|ogg|compiled|txt|xml|csv)$/i.test(p) ||
    /(^|\/)(images|reanim|particles|sounds|compiled|properties)\//i.test(p)
  );
}

function countFsLoadAssets(fs) {
  if (!fs?.files) return 0;
  let n = 0;
  for (const k of fs.files.keys()) {
    if (k.endsWith("/.")) continue;
    if (/\.(gif|wav|png|jpg|jpeg|compiled)$/i.test(k)) n++;
  }
  return n;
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
    // Seed default SaveData when package ships without installer-generated files.
    if (!this.fs.exists("SaveData/GameData.config")) seedDungeonSaveData(this.fs);
    // PopCap: expand main.pak so ResourceManager can open loose paths when
    // in-guest PakInterface catalog parsing fails under the interpreter.
    if (this.fs.exists("main.pak") && !this.fs.exists("properties/resources.xml")) {
      const n = this.fs.extractPopCapPak("main.pak");
      if (n) this._pakExtracted = n;
    }
    // Bake SetDefaults idprefix into resource ids (XML idprefix attr is skipped
    // by the in-guest parser under this CPU — otherwise IMAGE_BLANK ≠ IMAGES/BLANK).
    if (this.fs.exists("properties/resources.xml")) {
      this.fs.expandPopCapResourceIds("properties/resources.xml");
    }
    // Host PNG→GIF (async — awaited in runAsync). Browser uses createImageBitmap;
    // Node uses zlib. In-guest libpng inflate is still broken.
    if (this._pakExtracted) {
      this._pngGifReady = this.fs.synthesizePngTgaFallbacks().then(async (n) => {
        this._pngTgaFallbacks = n;
        // Host-converted BASS music (MO3 → OGG) for Web Audio playback.
        await this.fs.seedHostMusicFallbacks?.();
        return n;
      });
    }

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
    // pe32 PopCap: defer JIT until DirectSound (jitReady). After that, main and
    // workers both JIT — workers-only made the pre-loader phase crawl.
    this.cpu = this.pe64
      ? new X64CPU(this.memory, this.guestBase, { jit })
      : new X86CPU(this.memory, this.memorySize, {
          jit,
          jitReady: options.jitReady === true,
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
    this.patchPopCapSignatureCheck();
    this.patchPopCapEmptyListLoops();
    this.patchPopCapSoundLoadForceOk();
    this.patchPopCapSkipZombatarDelayLoad();
    if (this._pakExtracted) {
      this.writeConsole(`[fs] extracted ${this._pakExtracted} files from main.pak\n`);
    }
    if (this._pngTgaFallbacks) {
      this.writeConsole(`[fs] synthesized ${this._pngTgaFallbacks} image/sound fallbacks (GIF/WAV)\n`);
    } else if (this._pakExtracted && this._pngGifReady) {
      this.writeConsole(`[fs] PNG→GIF still pending or produced 0 files\n`);
    }

    for (const mod of this.modules) {
      this.patchImports(mod);
    }

    // PopCap audio: real bass.dll dies on OGG/DSound under emulation — host stubs.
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
   * calls into the EAT hit the stub (PvZ resolves BASS by name then CALL eax).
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
    // Aliases not in this bass.dll EAT but still GetProcAddress'd by PopCap.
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

  /** PopCap SexyApp RSA property signatures don't verify under emulation — force OK. */
  patchPopCapSignatureCheck() {
    const mem = this.memory;
    const needle = "Signature check failed";
    for (const mod of this.modules) {
      const start = mod.host;
      const end = Math.min(mem.length, start + (mod.nxw.sizeOfImage >>> 0));
      let strHost = -1;
      for (let i = start; i < end - needle.length; i++) {
        let ok = true;
        for (let j = 0; j < needle.length; j++) {
          if (mem[i + j] !== needle.charCodeAt(j)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          strHost = i;
          break;
        }
      }
      if (strHost < 0) continue;
      const guestStr = (mod.base + (strHost - mod.host)) >>> 0;
      for (let a = start; a < end - 8; a++) {
        if (mem[a] !== 0x68) continue;
        const imm = (mem[a + 1] | (mem[a + 2] << 8) | (mem[a + 3] << 16) | (mem[a + 4] << 24)) >>> 0;
        if (imm !== guestStr) continue;
        // movzx ecx,al / test ecx,ecx / jnz skip_error / push str
        // Force the success path: jnz → jmp (same rel32 target; jmp is 1 byte shorter).
        if (mem[a - 8] === 0x85 && mem[a - 7] === 0xc9 && mem[a - 6] === 0x0f && mem[a - 5] === 0x85) {
          const rel =
            (mem[a - 4] | (mem[a - 3] << 8) | (mem[a - 2] << 16) | (mem[a - 1] << 24)) | 0;
          mem[a - 6] = 0xe9; // jmp rel32
          const newRel = (rel + 1) | 0; // account for 5-byte jmp vs 6-byte jnz
          mem[a - 5] = newRel & 0xff;
          mem[a - 4] = (newRel >>> 8) & 0xff;
          mem[a - 3] = (newRel >>> 16) & 0xff;
          mem[a - 2] = (newRel >>> 24) & 0xff;
          mem[a - 1] = 0x90; // nop
          return;
        }
      }
    }
  }

  /**
   * SexyApp iterates std::list nodes during DD init. Under emulation those lists
   * are often still empty; the "not equal" path then hits checked-iterator aborts
   * forever and never reaches DirectDrawCreateEx. Force the empty-list skip (jz→jmp)
   * only for call sites of the known node-value helper (unique prolog).
   *
   * MUST be restored before LoadingThreadProc — the same pattern is used when
   * defining font CharList/WidthList; leaving jz→jmp makes Define CharList a no-op
   * and fatal "Unable to Dereference CharList".
   */
  patchPopCapEmptyListLoops() {
    if (this.pe64) return;
    const mem = this.memory;
    this._emptyListPatchSites = [];
    // 5c5430-style helper: 55 8B EC 51 89 4D FC 8B 4D FC E8
    const prolog = [0x55, 0x8b, 0xec, 0x51, 0x89, 0x4d, 0xfc, 0x8b, 0x4d, 0xfc, 0xe8];
    let patched = 0;
    for (const mod of this.modules) {
      const start = mod.host;
      const end = Math.min(mem.length, start + (mod.nxw.sizeOfImage >>> 0));
      const helpers = [];
      for (let i = start; i < end - prolog.length; i++) {
        let ok = true;
        for (let j = 0; j < prolog.length; j++) {
          if (mem[i + j] !== prolog[j]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        // Next bytes after first call: 0F B6 C0 85 C0 75 05 E8 … (bool then assert)
        if (mem[i + 15] === 0x0f && mem[i + 16] === 0xb6 && mem[i + 17] === 0xc0) {
          helpers.push((mod.base + (i - mod.host)) >>> 0);
        }
      }
      if (!helpers.length) continue;
      const helperSet = new Set(helpers);
      for (let i = start; i < end - 12; i++) {
        if (mem[i] !== 0xe8) continue;
        const rel = (mem[i + 1] | (mem[i + 2] << 8) | (mem[i + 3] << 16) | (mem[i + 4] << 24)) | 0;
        const tgt = (mod.base + (i - mod.host) + 5 + rel) >>> 0;
        if (!helperSet.has(tgt)) continue;
        // Look back ≤12 bytes for: test r32,r32 / jz rel8 / lea ecx,[ebp-?]
        for (let b = 5; b <= 12; b++) {
          const jz = i - b;
          if (jz < start) break;
          if (mem[jz] === 0x74 && mem[jz - 2] === 0x85 && mem[jz + 2] === 0x8d && mem[jz + 3] === 0x4d) {
            this._emptyListPatchSites.push(jz);
            mem[jz] = 0xeb;
            patched++;
            break;
          }
        }
      }
    }
    if (patched) {
      this.writeConsole(`[patch] PopCap empty-list skips: ${patched}\n`);
    }
  }

  /**
   * SFX load (vtable +0x0c) crashes with GS cookie failure under emulation after
   * opening WAV/OGG. Skip the virtual call and force AL=1 so LoadingThreadProc
   * can continue (BASS stubs still handle music streams).
   */
  patchPopCapSoundLoadForceOk() {
    if (this.pe64) return;
    const mem = this.memory;
    // mov eax,[edx+0xc] / call eax / movzx ecx,al / test ecx,ecx / jnz
    const pat = [0x8b, 0x42, 0x0c, 0xff, 0xd0, 0x0f, 0xb6, 0xc8, 0x85, 0xc9, 0x75];
    let n = 0;
    for (let i = 0x400000; i < Math.min(mem.length, 0x780000) - 12; i++) {
      let ok = true;
      for (let j = 0; j < pat.length; j++) {
        if (mem[i + j] !== pat[j]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const rel = mem[i + 11];
      // mov al,1 / nops / jmp <same success target>
      mem[i + 3] = 0xb0;
      mem[i + 4] = 0x01;
      mem[i + 5] = 0x90;
      mem[i + 6] = 0x90;
      mem[i + 7] = 0x90;
      mem[i + 8] = 0x90;
      mem[i + 9] = 0x90;
      mem[i + 10] = 0xeb;
      mem[i + 11] = rel;
      n++;
    }
    if (n) this.writeConsole(`[patch] PopCap sound-load force-OK: ${n}\n`);
  }

  /**
   * DelayLoad_Zombatar → ResourceManager::LoadGroup. ImageLib FATAL-fails on
   * zombatar_widget_* under emulation and aborts GameSelector before Adventure
   * exists. Zombatar UI is optional for gameplay — skip every LoadGroup site.
   */
  patchPopCapSkipZombatarDelayLoad() {
    if (this.pe64) return;
    const mem = this.memory;
    // push "DelayLoad_Zombatar" (0x6ee8cc) then later call 0x5215c0.
    const sites = [0x44d26a, 0x535b35, 0x5361e0];
    let n = 0;
    for (const callAt of sites) {
      if (mem[callAt] !== 0xe8) continue;
      const rel = mem[callAt + 1] | (mem[callAt + 2] << 8) | (mem[callAt + 3] << 16) | (mem[callAt + 4] << 24);
      const target = (callAt + 5 + rel) >>> 0;
      if (target !== 0x5215c0) continue;
      // xor eax,eax / inc eax / nop nop  (success, no load)
      mem[callAt] = 0x31;
      mem[callAt + 1] = 0xc0;
      mem[callAt + 2] = 0x40;
      mem[callAt + 3] = 0x90;
      mem[callAt + 4] = 0x90;
      n++;
    }
    if (n) this.writeConsole(`[patch] skip DelayLoad_Zombatar LoadGroup x${n}\n`);
  }

  /** Re-enable real list iteration after DD/DSound init (fonts, resources). */
  restorePopCapEmptyListLoops() {
    if (this.pe64 || !this._emptyListPatchSites?.length) return;
    const mem = this.cpu?.mem || this.memory;
    let n = 0;
    for (const jz of this._emptyListPatchSites) {
      if (mem[jz] === 0xeb) {
        mem[jz] = 0x74;
        n++;
      }
    }
    this._emptyListPatchSites = [];
    // Patched bytes may be inside JIT blocks — drop them.
    if (this.cpu?.jit?.cache) this.cpu.jit.cache.clear();
    if (n) this.writeConsole(`[patch] restored ${n} empty-list sites (fonts/resources)\n`);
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

  initLoadProgress() {
    const total = countFsLoadAssets(this.fs);
    this.loadProgress = {
      done: 0,
      total,
      left: total,
      opened: new Set(),
      complete: false,
    };
    if (total > 0) {
      this.writeConsole(`[fs] load progress tracking ${total} asset files\n`);
    }
  }

  noteAssetOpen(path) {
    const lp = this.loadProgress;
    if (!lp || lp.complete) return;
    if (!isLoadAssetPath(path)) return;
    const key = String(path).replace(/\\/g, "/").toLowerCase();
    if (lp.opened.has(key)) return;
    lp.opened.add(key);
    lp.done = lp.opened.size;
    if (lp.done > lp.total) lp.total = lp.done;
    lp.left = Math.max(0, lp.total - lp.done);
    if (typeof this.onLoadProgress === "function") this.onLoadProgress(lp);
  }

  markLoadComplete() {
    const lp = this.loadProgress;
    if (!lp) return;
    lp.complete = true;
    lp.left = 0;
    if (lp.done < lp.total) lp.done = lp.total;
    if (typeof this.onLoadProgress === "function") this.onLoadProgress(lp);
  }

  /**
   * When DD Unlock sees an empty surface, copy host-decoded package GIF pixels
   * of the same size (ARGB 0xAARRGGBB) into the guest surface buffer.
   * Fixes black presents when ImageLib→DD CommitBits writes nothing.
   */
  fillsSurfaceFromHostGif(surf) {
    if (!surf?.pixels || !surf.width || !surf.height || !this.fs?.files || !this.cpu) return false;
    if (!this._hostGifBySize) this._hostGifBySize = new Map();
    const key = `${surf.width}x${surf.height}`;
    // Full-color JPEG host stash only — never present quantized GIF re-decodes.
    const preferTitle = !this._pvzLoadingCompletedCalled;
    const preferBoard = !!this._pvzAdventureStarted;
    const preferPaths = preferBoard
      ? [
          "images/background1@800x600.jpg",
          "images/background1unsodded@800x600",
          "images/background1.jpg",
          "images/background1unsodded.jpg",
          "images/background1.gif",
        ]
      : preferTitle
        ? ["images/titlescreen.jpg", "images/titlescreen.gif"]
        : [
            "images/selector_morewaystoplay_background.gif",
            "reanim/selectorscreen_bg.gif",
            "images/titlescreen.jpg",
            "images/titlescreen.gif",
          ];
    let img = null;
    let imgPath = "";
    const accept = (hit, p, minQ = 2) => {
      if (!hit?.rgba || hit.width !== surf.width || hit.height !== surf.height) return false;
      if ((hit.quality | 0) < minQ) return false;
      img = hit;
      imgPath = p || hit.path || key;
      return true;
    };
    // Full-color only (JPEG / quality≥2). Quantized GIF re-decodes look posterized.
    for (const p of preferPaths) {
      if (accept(this.fs.getHostRgba?.(p) || this.fs.hostRgbaByPath?.get(p), p, 2)) break;
    }
    if (!img && preferBoard) {
      accept(this.fs.getHostRgba?.("images/background1@800x600.jpg"), "images/background1@800x600.jpg", 2);
    }
    if (!img) {
      const sized = this.fs.hostRgbaBySize?.get(key);
      if (sized && (sized.quality | 0) >= 2) accept(sized, sized.path, 2);
    }
    // Last resort: titlescreen JPEG so we never show teal/magenta GIF garbage.
    if (!img) {
      accept(
        this.fs.getHostRgba?.("images/titlescreen.jpg") ||
          this.fs.getHostRgba?.("images/titlescreen.gif"),
        "images/titlescreen.jpg",
        2
      );
    }
    if (!img?.rgba) return false;
    if (!imgPath) imgPath = img.path || key;
    const cpu = this.cpu;
    const pitch = surf.pitch || surf.width * 4;
    for (let y = 0; y < surf.height; y++) {
      for (let x = 0; x < surf.width; x++) {
        const si = (y * surf.width + x) * 4;
        const di = surf.pixels + y * pitch + x * 4;
        cpu.writeU8(di + 0, img.rgba[si + 2]);
        cpu.writeU8(di + 1, img.rgba[si + 1]);
        cpu.writeU8(di + 2, img.rgba[si + 0]);
        cpu.writeU8(di + 3, img.rgba[si + 3] || 0xff);
      }
    }
    // Composite selector wood-sign buttons from package art (ImageLib→DD is empty).
    if (!preferTitle && !preferBoard && surf.width === 800 && surf.height === 600) {
      const overlays = [
        ["reanim/selectorscreen_startadventure_button1.gif", 438, 62],
        ["reanim/selectorscreen_adventure_button.gif", 438, 62],
        ["reanim/selectorscreen_survival_button.gif", 438, 178],
        ["reanim/selectorscreen_challenges_button.gif", 438, 282],
        ["reanim/selectorscreen_woodsign1.gif", 20, 380],
      ];
      const used = new Set();
      for (const [path, ox, oy] of overlays) {
        if (path.includes("adventure") && used.has("adventure")) continue;
        try {
          const data = this.fs.files.get(path);
          if (!data) continue;
          const ov = decodeGifRgbaSync(data);
          if (!ov?.rgba) continue;
          for (let y = 0; y < ov.height; y++) {
            const dy = oy + y;
            if (dy < 0 || dy >= surf.height) continue;
            for (let x = 0; x < ov.width; x++) {
              const dx = ox + x;
              if (dx < 0 || dx >= surf.width) continue;
              const si = (y * ov.width + x) * 4;
              const a = ov.rgba[si + 3];
              const r = ov.rgba[si];
              const g = ov.rgba[si + 1];
              const b = ov.rgba[si + 2];
              // Re-encoded GIFs often lose transparency; treat near-black as key.
              if (a < 16 || (r < 12 && g < 12 && b < 12)) continue;
              const di = surf.pixels + dy * pitch + dx * 4;
              cpu.writeU8(di + 0, ov.rgba[si + 2]);
              cpu.writeU8(di + 1, ov.rgba[si + 1]);
              cpu.writeU8(di + 2, ov.rgba[si + 0]);
              cpu.writeU8(di + 3, a || 0xff);
            }
          }
          if (path.includes("adventure") || path.includes("startadventure")) used.add("adventure");
        } catch {
          /* skip */
        }
      }
    }
    if (!this._hostGifFillLogged || this._hostGifFillPath !== imgPath) {
      this._hostGifFillLogged = true;
      this._hostGifFillPath = imgPath;
      this.writeConsole?.(`[ddraw] filled empty surface from host image ${imgPath}\n`);
    }
    return true;
  }

  /**
   * PVZ: after LoadingThreadProc finishes, main often spins in UpdateFrames
   * (CS enter/leave) and never reaches Process → DrawDirtyStuff → Redraw.
   * Drive the real SexyApp draw path from the host so frames hit the canvas.
   */

  /**
   * GameSelector buttons spawn at x=800 and slide in via Update(). Host draw
   * pump rarely advances that animation, so clicks miss. Snap buttons on-screen
   * and size the selector to 800×600.
   */
  /** Guest pointer in mapped RAM (heap grows past the old 0x0c000000 ceiling). */
  _pvzPtrOk(p) {
    const lim = (this.cpu?.mem?.length || this.memorySize || 0) >>> 0;
    return (p >>> 0) >= 0x10000 && (p >>> 0) + 4 <= lim;
  }

  finishPvzGameSelectorIntro(sel) {
    const cpu = this.cpu;
    if (!sel || !cpu || !this._pvzPtrOk(sel)) return;
    // Widget mX/mY/mWidth/mHeight for this Sexy build live at +0x40..+0x4c.
    cpu.writeU32(sel + 0x40, 0);
    cpu.writeU32(sel + 0x44, 0);
    cpu.writeU32(sel + 0x48, 800);
    cpu.writeU32(sel + 0x4c, 600);
    // Buttons spawn at x=800 for a slide-in that never finishes under the host
    // draw pump. Force final on-screen positions (no Update — it resets X).
    const finals = [
      [0xa8, 438, 62],
      [0xac, 438, 178],
      [0xb0, 438, 282],
      [0xb4, 438, 390],
      [0xb8, 20, 380],
      [0xbc, 20, 480],
      [0xc0, 600, 480],
      [0xc4, 700, 500],
      [0xc8, 50, 50],
      [0xcc, 150, 50],
      [0xd0, 250, 50],
      [0xd4, 350, 50],
      [0xd8, 450, 50],
      [0xdc, 550, 50],
      [0xe0, 650, 50],
    ];
    let moved = 0;
    for (const [off, x, y] of finals) {
      const btn = cpu.readU32(sel + off) >>> 0;
      if (!this._pvzPtrOk(btn)) continue;
      cpu.writeU32(btn + 0x40, x);
      cpu.writeU32(btn + 0x44, y);
      if ((cpu.readU32(btn + 0x48) | 0) < 20) cpu.writeU32(btn + 0x48, 330);
      if ((cpu.readU32(btn + 0x4c) | 0) < 20) cpu.writeU32(btn + 0x4c, 120);
      // Intro leaves mMouseVisible=0 and polygon hits; enable rect hits.
      cpu.writeU8(btn + 0x50, 1); // mVisible
      cpu.writeU8(btn + 0x51, 1); // mMouseVisible
      cpu.writeU8(btn + 0x13c, 0); // mUsePolygonShape
      moved++;
    }
    const adv = cpu.readU32(sel + 0xa8) >>> 0;
    const advX = this._pvzPtrOk(adv) ? cpu.readU32(adv + 0x40) | 0 : -1;
    if (!this._pvzSelectorIntroLogged || advX !== 438) {
      this._pvzSelectorIntroLogged = true;
      this.writeConsole?.(`[pvz] GameSelector intro snap moved=${moved} advX=${advX}\n`);
    }
  }

  /** LawnApp methods in this PE often keep `this` in esi as well as ecx. */
  callPvzLawnApp(fn, args = [], maxSteps = 100_000_000) {
    const cpu = this.cpu;
    const app = cpu.readU32(0x731cdc) >>> 0;
    if (!this._pvzPtrOk(app)) return null;
    const saved = {
      eax: cpu.eax,
      ebx: cpu.ebx,
      ecx: cpu.ecx,
      edx: cpu.edx,
      esi: cpu.esi,
      edi: cpu.edi,
      esp: cpu.esp,
      ebp: cpu.ebp,
      eip: cpu.eip,
      eflags: cpu.eflags,
    };
    const sync = this.threadSync;
    const prevIgnore = !!sync?._pvzIgnoreExitProcess;
    try {
      if (sync) sync._pvzIgnoreExitProcess = true;
      cpu.ecx = app;
      cpu.esi = app;
      for (let i = args.length - 1; i >= 0; i--) cpu.push32(args[i] | 0);
      return this.callEmulated(fn, maxSteps);
    } finally {
      if (sync) sync._pvzIgnoreExitProcess = prevIgnore;
      Object.assign(cpu, saved);
    }
  }

  /**
   * Start Adventure: KillGameSelector + PreNewGame(ADVENTURE, no-save).
   * Host Update rarely finishes the zombie-hand intro, so skip straight in.
   */
  startPvzAdventure() {
    if (this.pe64 || this._pvzAdventureStarted) return false;
    const cpu = this.cpu;
    if (!cpu || cpu.halted) return false;
    const app = cpu.readU32(0x731cdc) >>> 0;
    if (!this._pvzPtrOk(app)) return false;
    this._pvzAdventureStarted = true;
    const sync = this.threadSync;
    try {
      if (sync) sync._pvzIgnoreExitProcess = true;
      const sel = cpu.readU32(app + 0x870) >>> 0;
      if (sel) {
        // GameSelector::ButtonDepress(Adventure) — this = ButtonListener at +0xa0.
        const saved = {
          eax: cpu.eax,
          ebx: cpu.ebx,
          ecx: cpu.ecx,
          edx: cpu.edx,
          esi: cpu.esi,
          edi: cpu.edi,
          esp: cpu.esp,
          ebp: cpu.ebp,
          eip: cpu.eip,
          eflags: cpu.eflags,
        };
        try {
          cpu.ecx = (sel + 0xa0) >>> 0;
          cpu.push32(100);
          this.callEmulated(0x450ee0, 50_000_000);
        } catch (e) {
          this.writeConsole?.(`[pvz] ButtonDepress: ${e?.message || e}\n`);
        } finally {
          Object.assign(cpu, saved);
        }
      }
      // 0x454720 KillGameSelector (esi/ecx = app); 0x4541d0 PreNewGame(mode, lookForSave)
      this.callPvzLawnApp(0x454720, [], 50_000_000);
      this.callPvzLawnApp(0x4541d0, [0, 0], 800_000_000);
      const board = cpu.readU32(app + 0x874) >>> 0;
      const selAfter = cpu.readU32(app + 0x870) >>> 0;
      this.writeConsole?.(
        `[pvz] Adventure started board@+0x874=0x${board.toString(16)} sel@+0x870=0x${selAfter.toString(16)}\n`
      );
      return board !== 0 || selAfter === 0;
    } catch (e) {
      this.writeConsole?.(`[pvz] startPvzAdventure: ${e?.message || e}\n`);
      this._pvzAdventureStarted = false;
      return false;
    } finally {
      if (sync) sync._pvzIgnoreExitProcess = false;
    }
  }

  /**
   * Deliver mouse input via WidgetManager (app+0x320) thiscall mouse slots,
   * plus HWND WndProc, then SexyAppBase::Process.
   */
  injectPvzMouse(x, y, down) {
    if (this.pe64 || !this.threadSync?._pvzLoadDoneLog) return false;
    const cpu = this.cpu;
    const display = this.display;
    if (!cpu || cpu.halted) return false;
    const app = cpu.readU32(0x731cdc) >>> 0;
    if (!this._pvzPtrOk(app)) return false;
    const sel = cpu.readU32(app + 0x870) >>> 0;
    if (sel) NXWRunner.prototype.finishPvzGameSelectorIntro.call(this, sel);
    // Any click after load starts Adventure — menu hit-testing is unreliable
    // under the host pump (buttons offscreen / polygon / no real selector art).
    if (!down && !this._pvzAdventureStarted && sel) {
      return this.startPvzAdventure();
    }
    if (display) {
      display._mouseX = x | 0;
      display._mouseY = y | 0;
      display._mouseButtons = down
        ? (display._mouseButtons | 0) | 1
        : (display._mouseButtons | 0) & ~1;
    }
    const sync = this.threadSync;
    if (sync?.crit) {
      for (const c of sync.crit.values()) {
        if (c.owner === sync.mainThread || (c.count | 0) > 0) {
          c.owner = null;
          c.count = 0;
          if (c.waiters?.length) c.waiters.length = 0;
        }
      }
    }
    const wm = cpu.readU32((app + 0x320) >>> 0) >>> 0;
    const saved = {
      eax: cpu.eax,
      ebx: cpu.ebx,
      ecx: cpu.ecx,
      edx: cpu.edx,
      esi: cpu.esi,
      edi: cpu.edi,
      esp: cpu.esp,
      ebp: cpu.ebp,
      eip: cpu.eip,
      eflags: cpu.eflags,
    };
    try {
      if (this._pvzPtrOk(wm)) {
        const wvt = cpu.readU32(wm) >>> 0;
        // WidgetManager: slot9 MouseDown, slot10 MouseUp, slot11 MouseMove (this PE).
        const mouseMove = cpu.readU32(wvt + 11 * 4) >>> 0;
        const mouseDown = cpu.readU32(wvt + 9 * 4) >>> 0;
        const mouseUp = cpu.readU32(wvt + 10 * 4) >>> 0;
        cpu.ecx = wm;
        cpu.push32(y | 0);
        cpu.push32(x | 0);
        this.callEmulated(mouseMove, 500_000);
        cpu.ecx = wm;
        if (down) {
          cpu.push32(1);
          cpu.push32(y | 0);
          cpu.push32(x | 0);
          this.callEmulated(mouseDown, 2_000_000);
        } else {
          cpu.push32(1);
          cpu.push32(y | 0);
          cpu.push32(x | 0);
          this.callEmulated(mouseUp, 2_000_000);
        }
      }
      if (display?.hwnd && display?.wndProc) {
        const hwnd = display.hwnd >>> 0;
        const proc = display.wndProc >>> 0;
        const lp = ((y & 0xffff) << 16) | (x & 0xffff);
        const savedEsp = cpu.esp >>> 0;
        cpu.push32(lp >>> 0);
        cpu.push32(down ? 1 : 0);
        cpu.push32(down ? 0x0201 : 0x0202);
        cpu.push32(hwnd >>> 0);
        this.callEmulated(proc, 1_000_000);
        cpu.esp = savedEsp;
      }
      // Process clears mBoard after PreNewGame under this host; skip once in-game.
      if (!this._pvzAdventureStarted) {
        cpu.ecx = app;
        this.callEmulated(0x5dca10, 2_000_000);
      }
      if (!this._pvzMouseLogged) {
        this._pvzMouseLogged = true;
        this.writeConsole?.(
          "[pvz] mouse wm " + x + "," + y + " down=" + !!down + " wm=0x" + (wm >>> 0).toString(16) + "\n"
        );
      }
      return true;
    } catch (e) {
      this.writeConsole?.("[pvz] mouse inject: " + (e?.message || e) + "\n");
      return false;
    } finally {
      Object.assign(cpu, saved);
    }
  }

  pumpPvzPresent() {
    if (this.pe64 || !this.threadSync?._pvzLoadDoneLog) return false;
    const cpu = this.cpu;
    if (!cpu || cpu.halted) return false;
    // gSexyAppBase (PVZ 1.2.0.1073 PE)
    const app = cpu.readU32(0x731cdc) >>> 0;
    if (!this._pvzPtrOk(app)) return false;
    // Unstick draw gates: Process 1s throttle, DrawDirtyStuff tick/cursor checks.
    cpu.writeU32(0x7e4f2c, 0);
    cpu.writeU32((app + 0x504) >>> 0, 0); // mLastDrawTick
    cpu.writeU32((app + 0x508) >>> 0, 0); // mNextDrawTick
    cpu.writeU8((app + 0x501) >>> 0, 1);
    cpu.writeU8((app + 0x571) >>> 0, 1); // mCustomCursorDirty
    cpu.writeU8(0x731cf4, 1); // DrawDirtyStuff enable gate
    // Main UpdateFrames holds SexyApp CS (often nested). Drop ownership so
    // host-driven DrawDirtyStuff/Redraw can take AutoCrit without list spins.
    const sync = this.threadSync;
    if (sync?.crit) {
      for (const c of sync.crit.values()) {
        if (c.owner === sync.mainThread || (c.count | 0) > 0) {
          c.owner = null;
          c.count = 0;
          if (c.waiters?.length) c.waiters.length = 0;
        }
      }
    }
    const saved = {
      eax: cpu.eax,
      ebx: cpu.ebx,
      ecx: cpu.ecx,
      edx: cpu.edx,
      esi: cpu.esi,
      edi: cpu.edi,
      ebp: cpu.ebp,
      esp: cpu.esp,
      eip: cpu.eip,
      eflags: cpu.eflags,
    };
    const before = this.display?.contentDraws | 0;
    try {
      // Once: tear down title + ShowGameSelector.
      // vtable LoadingCompleted (0x453e80) no-ops when [app+0x365]!=0.
      // Full body 0x457f20 clears title then crashes into the PE DOS stub while
      // deleting IMAGE_TITLESCREEN (before ShowGameSelector @ 0x457fcd). Do the
      // safe parts here and call ShowGameSelector (0x454630) directly.
      if (!this._pvzLoadingCompletedCalled) {
        this._pvzLoadingCompletedCalled = true;
        const vt = cpu.readU32(app) >>> 0;
        if (vt !== 0x6f19e0) {
          cpu.writeU32(app, 0x6f19e0);
          this.writeConsole?.(`[pvz] restored LawnApp vtable (was 0x${vt.toString(16)})\n`);
        }
        cpu.writeU8((app + 0x56a) >>> 0, 1);
        cpu.writeU8((app + 0x56c) >>> 0, 1);
        cpu.writeU8((app + 0x56d) >>> 0, 1);
        cpu.writeU32((app + 0x360) >>> 0, 0);
        const titleBefore = cpu.readU32(app + 0x86c) >>> 0;
        const wm = cpu.readU32(app + 0x320) >>> 0;
        if (titleBefore && wm > 0x10000) {
          try {
            const wvt = cpu.readU32(wm) >>> 0;
            const remove = cpu.readU32(wvt + 0x10) >>> 0;
            if (remove > 0x401000 && remove < 0x780000) {
              cpu.ecx = wm;
              cpu.push32(titleBefore);
              this.callEmulated(remove, 2_000_000);
            }
          } catch (e) {
            this.writeConsole?.(`[pvz] title RemoveWidget: ${e?.message || e}\n`);
          }
          cpu.writeU32((app + 0x86c) >>> 0, 0);
        }
        const sync = this.threadSync;
        if (sync) sync._pvzIgnoreExitProcess = true;
        const stepsBefore = cpu.steps;
        try {
          cpu.ecx = app;
          // Ctor clones many Images (memset-heavy); needs a large budget.
          this.callEmulated(0x454630, 800_000_000); // LawnApp::ShowGameSelector
        } finally {
          if (sync) sync._pvzIgnoreExitProcess = false;
        }
        const sel = cpu.readU32(app + 0x870) >>> 0;
        this.writeConsole?.(
          `[pvz] ShowGameSelector — title@+0x86c 0x${titleBefore.toString(16)}→0x${(
            cpu.readU32(app + 0x86c) >>> 0
          ).toString(16)} sel@+0x870=0x${sel.toString(16)} steps=${cpu.steps - stepsBefore}\n`
        );
        // Ctor can exceed one budget on image clones — retry a few pumps.
        if (!sel) {
          this._pvzShowGsAttempts = (this._pvzShowGsAttempts | 0) + 1;
          if (this._pvzShowGsAttempts < 8) this._pvzLoadingCompletedCalled = false;
        } else {
          NXWRunner.prototype.finishPvzGameSelectorIntro.call(this, sel);
        }
      }
      // Menu widgets never finish their intro under the host pump, and host fill
      // cannot show a real selector — jump straight into Adventure once ready.
      {
        const sel = cpu.readU32(app + 0x870) >>> 0;
        const board = cpu.readU32(app + 0x874) >>> 0;
        if (!this._pvzAdventureStarted && !board) {
          if (sel) {
            this._pvzMenuReadyPumps = (this._pvzMenuReadyPumps | 0) + 1;
            if (this._pvzMenuReadyPumps >= 1) {
              this.writeConsole?.("[pvz] auto-starting Adventure (menu ready)\n");
              NXWRunner.prototype.startPvzAdventure.call(this);
            }
          } else if ((this._pvzShowGsAttempts | 0) >= 3) {
            this.writeConsole?.("[pvz] auto-starting Adventure (ShowGS failed)\n");
            NXWRunner.prototype.startPvzAdventure.call(this);
          }
        }
      }
      // Draw widgets into the DD draw surface, then flip/Blt to primary.
      cpu.ecx = app;
      this.callEmulated(0x5d5660, 20_000_000); // SexyAppBase::DrawDirtyStuff
      cpu.ecx = app;
      cpu.push32(0);
      this.callEmulated(0x5d4950, 2_000_000); // SexyAppBase::Redraw
      // Draw/Update re-applies the x=800 slide lane — snap after draw so hits work.
      {
        const sel = cpu.readU32(app + 0x870) >>> 0;
        if (sel) NXWRunner.prototype.finishPvzGameSelectorIntro.call(this, sel);
      }
      // Do NOT call SexyAppBase::Process here after PreNewGame — it currently
      // zeros mBoard (@+0x874). Drive Board::Update directly when present.
      if (this._pvzAdventureStarted) {
        const board = cpu.readU32(app + 0x874) >>> 0;
        if (this._pvzPtrOk(board)) {
          try {
            const bvt = cpu.readU32(board) >>> 0;
            // Widget::Update slot — same index as GameSelector (svt 22 → often +0x58).
            const upd = cpu.readU32(bvt + 22 * 4) >>> 0;
            if (upd > 0x401000 && upd < 0x780000) {
              cpu.ecx = board;
              this.callEmulated(upd, 5_000_000);
            }
          } catch {
            /* ignore */
          }
        }
      }
      // ImageLib→DD often leaves surfaces empty; stamp host-decoded package art
      // onto the primary and present so the Screen tab shows real pixels.
      const prim = typeof this._ddPrimary === "function" ? this._ddPrimary() : null;
      if (prim?.pixels) {
        const pitch = prim.pitch || prim.width * 4;
        let nz = 0;
        const n = Math.min(pitch * prim.height, 800 * 600 * 4);
        for (let i = 0; i < n; i += 64) {
          if (cpu.readU8(prim.pixels + i)) {
            nz++;
            if (nz > 8) break;
          }
        }
        let filled = false;
        // Always host-fill for title/menu/board scenes — guest DD stays empty/wrong.
        const needHost =
          nz === 0 ||
          !this._pvzLoadingCompletedCalled ||
          !!this._pvzAdventureStarted ||
          !!(cpu.readU32(app + 0x874) >>> 0);
        if (needHost) {
          filled = NXWRunner.prototype.fillsSurfaceFromHostGif.call(this, prim);
        }
        if (typeof this._ddPresentPrimary === "function") {
          this._ddPresentPrimary(prim);
        } else if ((filled || nz > 0) && this.display?._soft) {
          const w = prim.width;
          const h = prim.height;
          if (this.display.width !== w || this.display.height !== h) this.display.resize(w, h);
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const si = prim.pixels + y * pitch + x * 4;
              const di = (y * w + x) * 4;
              this.display._soft[di] = cpu.readU8(si + 2);
              this.display._soft[di + 1] = cpu.readU8(si + 1);
              this.display._soft[di + 2] = cpu.readU8(si + 0);
              this.display._soft[di + 3] = 255;
            }
          }
          this.display.contentDraws = (this.display.contentDraws | 0) + 1;
          this.display.present?.();
        }
        if (!this._pvzHostFillLogged) {
          this._pvzHostFillLogged = true;
          this.writeConsole?.(
            "[pvz] host fill filled=" +
              filled +
              " nzSample=" +
              nz +
              " present=" +
              typeof this._ddPresentPrimary +
              " draws=" +
              this.display?.contentDraws +
              "\n"
          );
        }
      }
      if (!this._pvzPresentLogged && (this.display?.contentDraws | 0) > before) {
        this._pvzPresentLogged = true;
        this.writeConsole?.(
          `[pvz] presented via host draw pump (draws=${this.display.contentDraws})\n`
        );
      }
      return (this.display?.contentDraws | 0) > before;
    } catch (e) {
      if (!this._pvzPresentErrLogged) {
        this._pvzPresentErrLogged = true;
        this.writeConsole?.(`[pvz] present pump: ${e?.message || e}\n`);
      }
      return false;
    } finally {
      Object.assign(cpu, saved);
    }
  }

  /** Status line for UI: "847 / 3200 loaded (2353 left)". */
  formatLoadProgress() {
    const lp = this.loadProgress;
    if (!lp || lp.total <= 0) return null;
    if (lp.complete) return `${lp.total} / ${lp.total} loaded (done)`;
    const pct = Math.min(100, Math.floor((lp.done * 100) / lp.total));
    return `${lp.done} / ${lp.total} loaded (${lp.left} left, ${pct}%)`;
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
    if (this._pngGifReady) {
      try {
        await this._pngGifReady;
      } catch (e) {
        this.writeConsole(`[fs] PNG→GIF failed: ${e?.message || e}\n`);
      }
    }
    if (this._pakExtracted || this._pngTgaFallbacks) this.initLoadProgress();
    if (this.loadProgress && typeof this.onLoadProgress === "function") {
      this.onLoadProgress(this.loadProgress);
    }
    this.load();
    // Soft-stop was 60M (before PVZ Init images ~129M). Allow long GUI sessions.
    if (this.cpu && (opts.maxSteps != null || this._pakExtracted || this._pngTgaFallbacks)) {
      // PVZ full resource catalog needs multi-billion steps under JIT.
      this.cpu.maxSteps = opts.maxSteps ?? 10_000_000_000;
    }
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
      // PVZ post-load: main may busy-spin without GUI yield; keep pumping presents.
      if (!result.yielded && !this.threadSync?._pvzLoadDoneLog) break;

      frames++;
      const stdinWait = !!this.stdinWaiting && !result.sliceYield;
      const guiIdle = result.yielded && !result.sliceYield && !this.stdinWaiting;
      if (guiIdle) idleFrames++;
      else idleFrames = 0;

      const loadLine = this.formatLoadProgress();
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
          loadLine
            ? `Loading… ${loadLine}`
            : `Emulating… ${(this.cpu.steps / 1e6).toFixed(1)}M steps`,
          errs.length
            ? errs
            : [
                `${(this.cpu.steps / 1e6).toFixed(1)}M steps · frames=${frames}`,
                loadLine
                  ? "Opening pak assets (images / reanim / sounds)…"
                  : "Waiting for CreateWindow / HostGL SwapBuffers",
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

      // PVZ main busy-waits for LoadingThreadProc without Sleep — schedule the
      // loader between host slices or asset load stalls after ~20 CreateFiles.
      // Browser rAF slices are tiny; give the load thread a large quantum or
      // the titlescreen never advances past the first frame.
      if (
        !this.stopRequested &&
        this.threadSync?._pvzLoadForced &&
        !this.threadSync?._pvzLoadDoneLog &&
        typeof this.pumpWorkers === "function"
      ) {
        this.pumpWorkers(Math.max(sliceSteps * 40, 8_000_000));
      }
      if (!this.stopRequested && this.threadSync?._pvzLoadDoneLog) {
        const q = this._pvzPendingMouse;
        if (Array.isArray(q) && q.length) {
          this._pvzPendingMouse = [];
          for (const ev of q) this.injectPvzMouse(ev.x, ev.y, ev.down);
        }
        if (typeof this.pumpPvzPresent === "function") this.pumpPvzPresent();
      } else if (
        !this.stopRequested &&
        !this.threadSync?._pvzLoadDoneLog &&
        typeof this._ddPresentPrimary === "function"
      ) {
        // Keep titlescreen visible with correct colors while assets load.
        const prim = typeof this._ddPrimary === "function" ? this._ddPrimary() : null;
        if (prim?.pixels) {
          NXWRunner.prototype.fillsSurfaceFromHostGif.call(this, prim);
          this._ddPresentPrimary(prim);
        }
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
      !!(this.guiMode || this.display) &&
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
