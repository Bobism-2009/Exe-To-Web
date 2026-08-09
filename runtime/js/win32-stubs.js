import {
  DisplaySurface,
  WM_PAINT,
  WM_DESTROY,
  WM_CLOSE,
  WM_QUIT,
  WM_ERASEBKGND,
  WM_TIMER,
  DT_CENTER,
  DT_VCENTER,
  DT_SINGLELINE,
} from "./display.js";
import { classifyGraphicsLibrary } from "./graphics-detect.js";
import { createOpenGLStubs } from "./gpu/opengl-stubs.js";
import { createDDrawStubs } from "./gpu/ddraw-stubs.js";
import { createDSoundStubs } from "./gpu/dsound-stubs.js";

export function createWin32Stubs(runner) {
  const pe64 = !!runner.pe64;
  if (!runner.display) runner.display = new DisplaySurface();
  const display = runner.display;
  const fs = runner.fs;
  const handles = {
    stdout: 0x100,
    stderr: 0x101,
    stdin: 0x102,
  };
  let lastError = 0;
  /** Named/pagefile section objects for CreateFileMapping / MapViewOfFile. */
  const fileMappings = new Map();
  const namedMappings = new Map();
  let nextMapHandle = 0x5100;

  function createFileMappingImpl(cpu, wide) {
    const hFile = arg(cpu, 0) >>> 0;
    const sizeHigh = arg(cpu, 3) >>> 0;
    let sizeLow = arg(cpu, 4) >>> 0;
    const namePtr = arg(cpu, 5);
    const name = namePtr ? (wide ? readWString(cpu, namePtr) : readCString(cpu, namePtr)) : "";
    let size = sizeHigh * 0x100000000 + sizeLow;
    const file =
      hFile && hFile !== 0xffffffff && fs && fs.handles.has(hFile) ? fs.handles.get(hFile) : null;
    if (!size && file) size = file.data?.length || 0;
    if (!size) size = 0x1000;
    if (size > 256 * 1024 * 1024) size = 256 * 1024 * 1024;
    size = size >>> 0;
    if (name && namedMappings.has(name)) {
      setLastError(183); // ERROR_ALREADY_EXISTS — still return existing handle
      return ret(6, namedMappings.get(name));
    }
    const addr = Number(alloc(size));
    if (file?.data) {
      const n = Math.min(size, file.data.length);
      // Copy file bytes into the section (CreateFileMapping of a real file).
      if (cpu.mem && addr + n <= cpu.mem.length) {
        cpu.mem.set(file.data.subarray(0, n), addr);
      } else {
        for (let i = 0; i < n; i++) cpu.writeU8(addr + i, file.data[i]);
      }
      if (n < size) {
        if (typeof cpu.fillBytes === "function") cpu.fillBytes(addr + n, 0, size - n);
        else for (let i = n; i < size; i++) cpu.writeU8(addr + i, 0);
      }
    } else {
      if (typeof cpu.fillBytes === "function") cpu.fillBytes(addr, 0, size);
      else for (let i = 0; i < size; i++) cpu.writeU8(addr + i, 0);
    }
    const handle = nextMapHandle++;
    fileMappings.set(handle, { addr, size, name, hFile });
    if (name) namedMappings.set(name, handle);
    setLastError(0);
    if (file && !runner._mapFileLogged) {
      runner._mapFileLogged = true;
      runner.writeConsole(`[CreateFileMapping] ${file.path} → ${size} bytes at 0x${addr.toString(16)}\n`);
    }
    return ret(6, handle);
  }
  let localeNameGuest = 0;
  /**
   * Fake CRT FILE with guest-memory buffer for _get_stream_buffer_pointers.
   * Layout at fp: [base*][ptr*][cnt*][...pad...] then buffer bytes follow.
   * @type {Map<number, { path: string, data: Uint8Array, pos: number, writing: boolean, bufGuest: number, baseSlot: number, ptrSlot: number, cntSlot: number }>}
   */
  const crtFiles = new Map();
  let nextFile = 0;
  /** Most recent readable CRT file — streambuf methods don't pass FILE*, so route here. */
  let activeCrtRead = null;
  let latestStreambuf = 0;
  /** @type {Map<number, any>} streambuf* → crt file */
  const sbufFiles = new Map();
  /** @type {Map<number, number>} istream/ios* → streambuf* */
  const iosStreambuf = new Map();

  function bindStreamBuf(iosPtr, sbuf) {
    const self = Number(iosPtr);
    const sb = Number(sbuf);
    if (!self) return;
    iosStreambuf.set(self, sb);
    const cpu = runner.cpu;
    if (!cpu || !sb) return;
    // Only paint a tight set of likely rdbuf slots. Wider paints smash stack
    // frames when istream/ios are locals (Dungeon of Echoes ifstream path).
    for (const off of [0x40, 0x48, 0x50, 0x58, 0x60]) {
      if (pe64) cpu.writeU64(self + off, sb);
      else cpu.writeU32(self + off, sb >>> 0);
    }
  }

  function syncCrtFileFromGuest(f) {
    if (!f.bufGuest || !runner.cpu) return;
    const cpu = runner.cpu;
    const ptr = pe64 ? Number(cpu.readU64(f.ptrSlot)) : cpu.readU32(f.ptrSlot);
    if (ptr && f.bufGuest) f.pos = Math.max(0, Math.min(f.data.length, ptr - f.bufGuest));
  }

  function syncCrtBufferPtrs(f) {
    if (!f.bufGuest || !runner.cpu) return;
    const left = Math.max(0, f.data.length - f.pos);
    const ptr = f.bufGuest + f.pos;
    const cpu = runner.cpu;
    if (pe64) {
      cpu.writeU64(f.ptrSlot, ptr);
      cpu.writeU64(f.cntSlot, left);
      cpu.writeU64(f.baseSlot, f.bufGuest);
    } else {
      cpu.writeU32(f.ptrSlot, ptr >>> 0);
      cpu.writeU32(f.cntSlot, left >>> 0);
      cpu.writeU32(f.baseSlot, f.bufGuest >>> 0);
    }
  }

  function crtReadChar() {
    if (!activeCrtRead) return null;
    syncCrtFileFromGuest(activeCrtRead);
    if (activeCrtRead.pos >= activeCrtRead.data.length) return null;
    const ch = activeCrtRead.data[activeCrtRead.pos++];
    syncCrtBufferPtrs(activeCrtRead);
    return ch;
  }

  function crtPeekChar() {
    if (!activeCrtRead) return null;
    syncCrtFileFromGuest(activeCrtRead);
    if (activeCrtRead.pos >= activeCrtRead.data.length) return null;
    return activeCrtRead.data[activeCrtRead.pos];
  }

  /** Bind streambuf* → file; returns file or null. Never treats file EOF as stdin. */
  function bindActiveFile(sb) {
    const key = Number(sb);
    if (key && sbufFiles.has(key)) {
      activeCrtRead = sbufFiles.get(key);
      return activeCrtRead;
    }
    return null;
  }

  function markIosEofFail(cpu, iosPtr) {
    const self = Number(iosPtr);
    if (!self) return;
    for (const off of [8, 0x10, 0x18, 0x20]) {
      const prev = cpu.readU32(self + off);
      cpu.writeU32(self + off, (prev | 3) >>> 0); // eofbit|failbit
    }
  }

  let localeIdSeq = 1;
  let dummyFacet = 0;
  let dummyLocale = 0;
  let ctypeIdObj = 0;
  let codecvtIdObj = 0;
  let coutObj = 0;
  let cinObj = 0;
  let cerrObj = 0;
  let consoleSbuf = 0;
  /** @type {Map<string, number>} */
  let dataImports = new Map();

  function setLastError(code) {
    lastError = code >>> 0;
    if (fs) fs.lastError = lastError;
  }

  function openCrtFile(path, writing) {
    if (!fs) return 0;
    let data = fs.resolve(path);
    if (!data && !writing) return 0;
    if (!data) data = new Uint8Array(0);
    const copy = new Uint8Array(data.length);
    copy.set(data);
    if (writing) fs.seed(path, copy);

    // Allocate guest FILE meta + content buffer
    const metaSize = 0x40;
    const fp = alloc(metaSize + Math.max(copy.length, 1));
    const bufGuest = fp + metaSize;
    const cpu = runner.cpu;
    for (let i = 0; i < metaSize; i++) cpu.writeU8(fp + i, 0);
    for (let i = 0; i < copy.length; i++) cpu.writeU8(bufGuest + i, copy[i]);

    const baseSlot = alloc(pe64 ? 8 : 4);
    const ptrSlot = alloc(pe64 ? 8 : 4);
    const cntSlot = alloc(pe64 ? 8 : 4);

    const f = {
      path,
      data: copy,
      pos: 0,
      writing: !!writing,
      bufGuest,
      baseSlot,
      ptrSlot,
      cntSlot,
    };
    crtFiles.set(Number(fp), f);
    // initialize pointer slots
    if (pe64) {
      cpu.writeU64(baseSlot, bufGuest);
      cpu.writeU64(ptrSlot, bufGuest);
      cpu.writeU32(cntSlot, copy.length >>> 0); // int _cnt
      cpu.writeU32(cntSlot + 4, 0);
    } else {
      cpu.writeU32(baseSlot, bufGuest >>> 0);
      cpu.writeU32(ptrSlot, bufGuest >>> 0);
      cpu.writeU32(cntSlot, copy.length >>> 0);
    }
    return fp;
  }

  let nextHeap = pe64
    ? (runner.heapBase || (runner.guestBase + runner.nxw.sizeOfImage + 0x200000))
    : 0x01000000;

  const scratch = pe64
    ? runner.guestBase + runner.nxw.sizeOfImage + 0x180000
    : 0x300;

  const mem = {
    argcAddr: scratch,
    /** Guest VA of argv[] pointer table (char**). */
    argvAddr: scratch + 8,
    /** Guest VA of envp[] pointer table (char**), empty → single NULL. */
    environAddr: scratch + 0x28,
    argvData: scratch + 0x100,
    commode: scratch + 0x30,
    fmode: scratch + 0x38,
    acmdlnPtr: scratch + 0x40, // char** style for __p__acmdln
    cmdline: scratch + 0x200, // ANSI GetCommandLineA
    cmdlineW: scratch + 0x300, // UTF-16 GetCommandLineW
    startupInfo: scratch + 0x500,
    iob: 0,
  };

  /** Guest Windows environment — Godot EditorPaths needs APPDATA/LOCALAPPDATA. */
  const envMap = new Map([
    ["APPDATA", "C:\\Users\\Nexa\\AppData\\Roaming"],
    ["LOCALAPPDATA", "C:\\Users\\Nexa\\AppData\\Local"],
    ["USERPROFILE", "C:\\Users\\Nexa"],
    ["HOMEDRIVE", "C:"],
    ["HOMEPATH", "\\Users\\Nexa"],
    ["TEMP", "C:\\Users\\Nexa\\AppData\\Local\\Temp"],
    ["TMP", "C:\\Users\\Nexa\\AppData\\Local\\Temp"],
    ["SystemRoot", "C:\\Windows"],
    ["windir", "C:\\Windows"],
    ["SystemDrive", "C:"],
    ["NUMBER_OF_PROCESSORS", "4"],
    ["PROCESSOR_ARCHITECTURE", "AMD64"],
    ["USERNAME", "Nexa"],
    ["USERDOMAIN", "NEXA"],
    ["COMPUTERNAME", "NEXA-WEB"],
    ["PATH", "C:\\Windows\\System32;C:\\Windows"],
    ["PATHEXT", ".COM;.EXE;.BAT;.CMD"],
  ]);
  let envStringsW = 0;
  let envStringsA = 0;

  // SHGetKnownFolderPath FOLDERID_* (GUID bytes as lowercase hex without dashes)
  const KNOWN_FOLDERS = {
    "3eb685db65f94f35a5e073bdb51e0a69": "C:\\Users\\Nexa\\AppData\\Roaming", // RoamingAppData
    "f1b327856fba4fcf9d557b8e7f157091": "C:\\Users\\Nexa\\AppData\\Local", // LocalAppData
    "fdd39ad0238f46afadb46c85480369c7": "C:\\Users\\Nexa\\Documents", // Documents
    "5e6c858f0e2247609afeea3317b67173": "C:\\Users\\Nexa", // Profile
    "b4bfcc3adb2c424cb0297fe99a87c641": "C:\\Users\\Nexa\\Desktop", // Desktop
    "62ab5d82fdc14dc3a9dd070d1d495d97": "C:\\ProgramData", // ProgramData
    "a520a1a417804ff6bd18167343c5af16": "C:\\Users\\Nexa\\AppData\\LocalLow",
    "374de290123f4565916439c4925e467b": "C:\\Users\\Nexa\\Downloads",
    "905e63b6c1bf494eb29c65b732d3d21a": "C:\\Program Files",
    "f38bf4041d4342f2930567de0b28fc23": "C:\\Windows",
  };

  function guidKeyFromPtr(cpu, ptr) {
    const p = Number(ptr);
    if (!p) return "";
    const d1 = cpu.readU32(p);
    const d2 = cpu.readU16(p + 4);
    const d3 = cpu.readU16(p + 6);
    let hex =
      d1.toString(16).padStart(8, "0") +
      d2.toString(16).padStart(4, "0") +
      d3.toString(16).padStart(4, "0");
    for (let i = 0; i < 8; i++) hex += cpu.readU8(p + 8 + i).toString(16).padStart(2, "0");
    return hex.toLowerCase();
  }

  function envGet(name) {
    if (!name) return null;
    if (envMap.has(name)) return envMap.get(name);
    const up = String(name).toUpperCase();
    for (const [k, v] of envMap) {
      if (k.toUpperCase() === up) return v;
    }
    return null;
  }

  function writeEnvValueW(cpu, name, buf, nChars) {
    const val = envGet(name);
    if (val == null) {
      setLastError(203); // ERROR_ENVVAR_NOT_FOUND
      return 0;
    }
    if (!buf || nChars === 0) return val.length + 1;
    if (nChars < val.length + 1) {
      setLastError(122); // ERROR_INSUFFICIENT_BUFFER
      return val.length + 1;
    }
    for (let i = 0; i < val.length; i++) cpu.writeU16(buf + i * 2, val.charCodeAt(i));
    cpu.writeU16(buf + val.length * 2, 0);
    setLastError(0);
    return val.length;
  }

  function writeEnvValueA(cpu, name, buf, nChars) {
    const val = envGet(name);
    if (val == null) {
      setLastError(203);
      return 0;
    }
    if (!buf || nChars === 0) return val.length + 1;
    if (nChars < val.length + 1) {
      setLastError(122);
      return val.length + 1;
    }
    for (let i = 0; i < val.length; i++) cpu.writeU8(buf + i, val.charCodeAt(i) & 0xff);
    cpu.writeU8(buf + val.length, 0);
    setLastError(0);
    return val.length;
  }

  function buildEnvBlockW(cpu) {
    let chars = 1; // final NUL
    for (const [k, v] of envMap) chars += k.length + 1 + v.length + 1;
    const block = alloc(chars * 2 + 4);
    let at = block;
    for (const [k, v] of envMap) {
      const s = `${k}=${v}`;
      for (let i = 0; i < s.length; i++) cpu.writeU16(at + i * 2, s.charCodeAt(i));
      cpu.writeU16(at + s.length * 2, 0);
      at += (s.length + 1) * 2;
    }
    cpu.writeU16(at, 0);
    envStringsW = block;
    return block;
  }

  function seedGodotPaths() {
    if (!fs) return;
    const dirs = [
      "C:/Godot",
      "C:/Users/Nexa",
      "C:/Users/Nexa/AppData/Roaming",
      "C:/Users/Nexa/AppData/Roaming/Godot",
      "C:/Users/Nexa/AppData/Roaming/Godot/app_userdata",
      "C:/Users/Nexa/AppData/Local",
      "C:/Users/Nexa/AppData/Local/Godot",
      "C:/Users/Nexa/AppData/Local/Temp",
      "C:/Users/Nexa/Documents",
      "C:/Users/Nexa/Desktop",
      "C:/Users/Nexa/Downloads",
      "C:/ProgramData",
      "C:/Program Files",
      "C:/Windows",
      "C:/Windows/System32",
    ];
    for (const d of dirs) fs.createDir(d);
  }

  function arg(cpu, i) {
    if (pe64) {
      if (i === 0) return Number(cpu.rcx);
      if (i === 1) return Number(cpu.rdx);
      if (i === 2) return Number(cpu.r8);
      if (i === 3) return Number(cpu.r9);
      return cpu.readU64(Number(cpu.rsp) + 0x28 + (i - 4) * 8);
    }
    return cpu.readU32(cpu.esp + 4 + i * 4);
  }

  /** 32-bit WINAPI stdcall return; no-op arity on pe64. */
  function ret(nArgs, value = 0) {
    if (pe64) return value >>> 0;
    return { stdcall: nArgs | 0, value: value >>> 0 };
  }

  /** Wrap bare-number handlers so pe32 cleans N stdcall args. */
  function wrapStdcall(nArgs, handler) {
    if (pe64 || !handler || nArgs == null) return handler;
    return (cpu) => {
      const r = handler(cpu);
      if (r === "halt" || r === "yield") return r;
      if (r && typeof r === "object" && "stdcall" in r) return r;
      return { stdcall: nArgs | 0, value: typeof r === "number" ? r >>> 0 : 0 };
    };
  }

  /** Enough en-US / C locale fields for MSVC CRT setlocale / std::locale. */
  function localeInfoValue(lcType) {
    const t = lcType & 0xffff;
    const table = {
      0x0001: "0409",
      0x0002: "English",
      0x0003: "ENU",
      0x0004: "English",
      0x0005: "US",
      0x0006: "United States",
      0x0007: "United States",
      0x0008: "0409",
      0x0009: "1",
      0x000a: "0",
      0x000b: "437",
      0x000c: "0",
      0x000d: "0",
      0x000e: ".",
      0x000f: ",",
      0x0010: "3;0",
      0x0011: "2",
      0x0012: "0",
      0x0013: "0",
      0x0014: "$",
      0x0015: "2",
      0x0016: ".",
      0x0017: ",",
      0x0018: "3;0",
      0x0019: "2",
      0x001a: "$",
      0x001b: "2",
      0x001c: "0",
      0x001d: "1",
      0x001e: "1",
      0x001f: "1",
      0x0020: ":",
      0x0021: ":",
      0x0022: "AM",
      0x0023: "PM",
      0x0024: "MMMM d, yyyy",
      0x0025: "dddd, MMMM d, yyyy",
      0x0026: "M/d/yyyy",
      0x0027: "ddd",
      0x0028: "dddd",
      0x0029: "MMM",
      0x002a: "MMMM",
      0x002b: "0",
      0x002c: "1",
      0x002d: "1",
      0x002e: "1",
      0x002f: "0",
      0x0030: "h:mm:ss tt",
      0x0031: "HH:mm:ss",
      0x0032: "yyyy",
      0x0035: "0",
      0x0036: "0",
      0x0037: "0",
      0x0039: "1",
      0x003a: "1",
      0x003b: "1",
      0x003c: "0",
      0x003e: "180B",
      0x003f: "1",
      0x0040: "1",
      0x0043: "1",
      0x0044: "1",
      0x0045: "1",
      0x0046: "1",
      0x0047: "0",
      0x0048: "0",
      0x0049: "1",
      0x0050: "2",
      0x0057: "2",
      0x0059: "en",
      0x005a: "US",
      0x005b: "Latn",
      0x005c: "en-US",
      0x005d: "en-US",
      0x1001: "English",
      0x1002: "United States",
      0x1004: "1252",
      0x2001: "1252",
    };
    return table[t] ?? (t ? "1" : "0");
  }

  function localeInfoA(cpu) {
    const lcType = arg(cpu, 1) >>> 0;
    const buf = Number(arg(cpu, 2));
    const cch = arg(cpu, 3) | 0;
    if (lcType & 0x20000000) {
      // LOCALE_RETURN_NUMBER
      const n = parseInt(localeInfoValue(lcType), 10) || 0;
      if (!buf || cch < 4) return ret(4, buf ? 0 : 4);
      cpu.writeU32(buf, n >>> 0);
      setLastError(0);
      return ret(4, 4);
    }
    const s = localeInfoValue(lcType);
    if (!buf || cch === 0) return ret(4, s.length + 1);
    if (cch < s.length + 1) {
      setLastError(122);
      return ret(4, 0);
    }
    for (let i = 0; i < s.length; i++) cpu.writeU8(buf + i, s.charCodeAt(i) & 0xff);
    cpu.writeU8(buf + s.length, 0);
    setLastError(0);
    return ret(4, s.length + 1);
  }

  function localeInfoW(cpu) {
    const lcType = arg(cpu, 1) >>> 0;
    const buf = Number(arg(cpu, 2));
    const cch = arg(cpu, 3) | 0;
    if (lcType & 0x20000000) {
      const n = parseInt(localeInfoValue(lcType), 10) || 0;
      if (!buf || cch < 2) return ret(4, buf ? 0 : 2);
      cpu.writeU32(buf, n >>> 0);
      setLastError(0);
      return ret(4, 2);
    }
    const s = localeInfoValue(lcType);
    if (!buf || cch === 0) return ret(4, s.length + 1);
    if (cch < s.length + 1) {
      setLastError(122);
      return ret(4, 0);
    }
    for (let i = 0; i < s.length; i++) cpu.writeU16(buf + i * 2, s.charCodeAt(i));
    cpu.writeU16(buf + s.length * 2, 0);
    setLastError(0);
    return ret(4, s.length + 1);
  }

  /** Build a guest EXCEPTION_RECORD (80 bytes) for SEH dispatch. */
  function makeExceptionRecord(cpu, code, flags, nArgs, argsPtr, excAddr) {
    const rec = alloc(80);
    for (let i = 0; i < 80; i++) cpu.writeU8(rec + i, 0);
    cpu.writeU32(rec, code >>> 0);
    cpu.writeU32(rec + 4, flags >>> 0);
    cpu.writeU32(rec + 8, 0);
    cpu.writeU32(rec + 12, excAddr >>> 0);
    const n = Math.min(15, nArgs >>> 0);
    cpu.writeU32(rec + 16, n);
    for (let i = 0; i < n; i++) {
      cpu.writeU32(rec + 20 + i * 4, argsPtr ? cpu.readU32(argsPtr + i * 4) : 0);
    }
    return rec;
  }

  /** Minimal x86 CONTEXT so frame handlers can read Eip/Esp/Ebp. */
  function makeContext(cpu) {
    const ctx = alloc(0x2cc);
    for (let i = 0; i < 0x2cc; i++) cpu.writeU8(ctx + i, 0);
    // CONTEXT_i386: INTEGER 0x10002 | CONTROL 0x10001
    cpu.writeU32(ctx + 0x00, 0x10017);
    cpu.writeU32(ctx + 0x9c, cpu.edi >>> 0);
    cpu.writeU32(ctx + 0xa0, cpu.esi >>> 0);
    cpu.writeU32(ctx + 0xa4, cpu.ebx >>> 0);
    cpu.writeU32(ctx + 0xa8, cpu.edx >>> 0);
    cpu.writeU32(ctx + 0xac, cpu.ecx >>> 0);
    cpu.writeU32(ctx + 0xb0, cpu.eax >>> 0);
    cpu.writeU32(ctx + 0xb4, cpu.ebp >>> 0);
    cpu.writeU32(ctx + 0xb8, cpu.eip >>> 0);
    cpu.writeU32(ctx + 0xc0, cpu.eflags >>> 0);
    cpu.writeU32(ctx + 0xc4, cpu.esp >>> 0);
    return ctx;
  }

  function callSehHandler(cpu, handler, record, frame, context) {
    // EXCEPTION_DISPOSITION __cdecl Handler(record, frame, context, dispatcher)
    cpu.push32(0);
    cpu.push32(context >>> 0);
    cpu.push32(frame >>> 0);
    cpu.push32(record >>> 0);
    runner._sehUnwind = null;
    const disp = runner.callEmulated(handler, 2_000_000);
    // If RtlUnwind transferred control, stack was rebuilt — don't pop args
    if (runner._sehUnwind) return { unwind: runner._sehUnwind };
    cpu.esp = (cpu.esp + 16) >>> 0;
    return { disp: disp | 0 };
  }

  function dispatchRaiseException(cpu) {
    const code = arg(cpu, 0) >>> 0;
    const flags = arg(cpu, 1) >>> 0;
    const nArgs = arg(cpu, 2) >>> 0;
    const argsPtr = Number(arg(cpu, 3));
    // MSVC C++ exception during PVZ asset load often ends in CRT "Runtime Error"
    // + ExitProcess. log1 continued past the same RaiseException into editbox —
    // treat as unhandled continue so LoadingThreadProc keeps going.
    if (
      code === 0xe06d7363 &&
      sync._pvzLoadForced &&
      !sync._pvzLoadDoneLog
    ) {
      runner.writeConsole(
        `[RaiseException 0x${code.toString(16)} continue (asset load)]\n`
      );
      return ret(4, 0);
    }
    const retAddr = cpu.readU32(cpu.esp) >>> 0;
    const record = makeExceptionRecord(cpu, code, flags, nArgs, argsPtr, retAddr);
    const context = makeContext(cpu);
    const tib = (cpu.fsBase || 0) >>> 0;
    let frame = cpu.readU32(tib) >>> 0;
    if (!runner._raiseLogged) {
      runner._raiseLogged = true;
      runner.writeConsole(`[RaiseException 0x${code.toString(16)} SEH dispatch]\n`);
    }
    runner._sehDispatching = true;
    try {
      while (frame && frame !== 0xffffffff) {
        const prev = cpu.readU32(frame) >>> 0;
        const handler = cpu.readU32(frame + 4) >>> 0;
        if (handler > 0x10000 && handler < 0x80000000) {
          const r = callSehHandler(cpu, handler, record, frame, context);
          if (r.unwind) {
            // RtlUnwind already set eip/esp
            runner._sehUnwind = null;
            return { alreadyTransferred: true };
          }
          // ExceptionContinueExecution
          if (r.disp === 0) return ret(4, 0);
        }
        frame = prev;
      }
    } finally {
      runner._sehDispatching = false;
    }
    runner.writeConsole(`[RaiseException 0x${code.toString(16)} unhandled]\n`);
    return ret(4, 0);
  }

  function dispatchRtlUnwind(cpu) {
    const targetFrame = arg(cpu, 0) >>> 0;
    const targetIp = arg(cpu, 1) >>> 0;
    const excRecord = Number(arg(cpu, 2));
    const returnValue = arg(cpu, 3) >>> 0;
    const tib = (cpu.fsBase || 0) >>> 0;
    if (excRecord) {
      cpu.writeU32(excRecord + 4, (cpu.readU32(excRecord + 4) >>> 0) | 2); // EXCEPTION_UNWINDING
    }
    let frame = cpu.readU32(tib) >>> 0;
    const context = makeContext(cpu);
    while (frame && frame !== 0xffffffff && frame !== targetFrame) {
      const prev = cpu.readU32(frame) >>> 0;
      const handler = cpu.readU32(frame + 4) >>> 0;
      if (handler > 0x10000 && handler < 0x80000000 && excRecord) {
        const saved = runner._sehUnwind;
        runner._sehUnwind = null;
        callSehHandler(cpu, handler, excRecord, frame, context);
        runner._sehUnwind = saved;
      }
      cpu.writeU32(tib, prev);
      frame = prev;
    }
    if (targetFrame) cpu.writeU32(tib, targetFrame);
    if (targetIp) {
      cpu.eax = returnValue >>> 0;
      cpu.esp = targetFrame ? targetFrame >>> 0 : cpu.esp >>> 0;
      cpu.eip = targetIp >>> 0;
      runner._sehUnwind = {
        eip: targetIp >>> 0,
        esp: cpu.esp >>> 0,
        eax: returnValue >>> 0,
      };
      return { alreadyTransferred: true };
    }
    return ret(4, 0);
  }

  function lcMapStringA(cpu) {
    const flags = arg(cpu, 1) >>> 0;
    const src = Number(arg(cpu, 2));
    let cchSrc = arg(cpu, 3) | 0;
    const dst = Number(arg(cpu, 4));
    const cchDest = arg(cpu, 5) | 0;
    let s = "";
    if (cchSrc < 0) s = readCString(cpu, src);
    else {
      if (cchSrc > 1_000_000) cchSrc = 1_000_000;
      const parts = new Uint8Array(cchSrc);
      for (let i = 0; i < cchSrc; i++) parts[i] = cpu.readU8(src + i);
      s = new TextDecoder("latin1").decode(parts);
    }
    if (flags & 0x100) s = s.toLowerCase();
    if (flags & 0x200) s = s.toUpperCase();
    if (!dst || cchDest === 0) return ret(6, s.length + (cchSrc < 0 ? 1 : 0));
    const n = Math.min(s.length, Math.max(0, cchDest));
    for (let i = 0; i < n; i++) cpu.writeU8(dst + i, s.charCodeAt(i) & 0xff);
    if (cchSrc < 0 && n < cchDest) cpu.writeU8(dst + n, 0);
    setLastError(0);
    return ret(6, n + (cchSrc < 0 && n < cchDest ? 1 : 0));
  }

  function lcMapStringW(cpu) {
    const flags = arg(cpu, 1) >>> 0;
    const src = Number(arg(cpu, 2));
    let cchSrc = arg(cpu, 3) | 0;
    const dst = Number(arg(cpu, 4));
    const cchDest = arg(cpu, 5) | 0;
    let s = "";
    if (cchSrc < 0) s = readWString(cpu, src);
    else {
      if (cchSrc > 1_000_000) cchSrc = 1_000_000;
      const units = new Uint16Array(cchSrc);
      for (let i = 0; i < cchSrc; i++) units[i] = cpu.readU16(src + i * 2);
      s = new TextDecoder("utf-16le").decode(units);
    }
    if (flags & 0x100) s = s.toLowerCase();
    if (flags & 0x200) s = s.toUpperCase();
    if (!dst || cchDest === 0) return ret(6, s.length + (cchSrc < 0 ? 1 : 0));
    const n = Math.min(s.length, Math.max(0, cchDest));
    for (let i = 0; i < n; i++) cpu.writeU16(dst + i * 2, s.charCodeAt(i));
    if (cchSrc < 0 && n < cchDest) cpu.writeU16(dst + n * 2, 0);
    setLastError(0);
    return ret(6, n + (cchSrc < 0 && n < cchDest ? 1 : 0));
  }

  const MAX_HOST_CHARS = 1_048_576; // 1 MiB — never build larger JS strings from guest

  function decodeLatin1Range(cpu, addr, len) {
    const n = Math.max(0, Math.min(Number(len) | 0, MAX_HOST_CHARS));
    if (n <= 0) return "";
    const u8 = new Uint8Array(n);
    const base = Number(addr);
    for (let i = 0; i < n; i++) u8[i] = cpu.readU8(base + i);
    return new TextDecoder("latin1").decode(u8);
  }

  function decodeUtf16Range(cpu, addr, nChars) {
    const n = Math.max(0, Math.min(Number(nChars) | 0, MAX_HOST_CHARS));
    if (n <= 0) return "";
    const u16 = new Uint16Array(n);
    const base = Number(addr);
    for (let i = 0; i < n; i++) u16[i] = cpu.readU16(base + i * 2);
    return new TextDecoder("utf-16le").decode(u16);
  }

  function readCString(cpu, ptr) {
    const p = Number(ptr);
    if (!p) return "";
    // Scan for NUL (capped), then decode in one shot — avoids O(n²) += .
    let n = 0;
    while (n < 8192 && cpu.readU8(p + n)) n++;
    return decodeLatin1Range(cpu, p, n);
  }

  function readWString(cpu, ptr) {
    const p = Number(ptr);
    if (!p) return "";
    let n = 0;
    while (n < 4096 && cpu.readU16(p + n * 2)) n++;
    return decodeUtf16Range(cpu, p, n);
  }

  function writeMem(cpu, ptr, bytes) {
    const p = Number(ptr);
    for (let i = 0; i < bytes.length; i++) cpu.writeU8(p + i, bytes[i]);
  }

  function normalizeKey(dll, fn) {
    return `${dll}::${fn}`.toLowerCase().replace(/\.dll/g, "");
  }

  /** @type {Map<number, number>} */
  const allocSizes = new Map();
  let nextThreadId = 0x2000;
  const WAIT_OBJECT_0 = 0;
  const WAIT_TIMEOUT = 258;
  const CREATE_SUSPENDED = 0x4;

  class ThreadPark extends Error {
    constructor(handle) {
      super("thread-park");
      this.handle = handle;
    }
  }

  const sync = {
    /** @type {Map<number, { manual: boolean, signaled: boolean }>} */
    events: new Map(),
    /** @type {Map<number, { count: number, max: number }>} */
    semaphores: new Map(),
    /** @type {Map<number, object>} */
    threads: new Map(),
    /** SRWLOCK guest addr → { exclusive: thread|null, shared: number, waiters: object[] } */
    srw: new Map(),
    /** CRITICAL_SECTION guest addr → { owner: thread|null, count: number } */
    crit: new Map(),
    /** CONDITION_VARIABLE guest addr → { waiters: { thread, lock, isSrw, flags }[] } */
    cond: new Map(),
    /** Currently pumped worker, or null for main. */
    current: null,
    /** Synthetic main-thread identity for lock ownership. */
    mainThread: { handle: 0, tid: 0x1001, status: "running", isMain: true, tlsMap: new Map(), teb: 0 },
    pumping: false,
    exitStub: 0,
    nextHandle: 0x9000,
  };
  // Probe/debug: let the runner inspect cooperative thread state.
  runner.threadSync = sync;
  /**
   * Run guest workers from the host slice loop. PVZ's main thread busy-waits
   * on LoadingThreadProc completion (0x5ec0c2) without Sleep/GetTickCount, so
   * API-hook pumps alone starve the loader after CreateThread's initial kick.
   */
  runner.pumpWorkers = (budget = 500_000) => {
    if (sync.pumping) return 0;
    const cpu = runner.cpu;
    if (!cpu) return 0;
    if (sync._pvzLoadForced) {
      const before = cpu.steps;
      pumpThreads(cpu, budget);
      return (cpu.steps - before) | 0;
    }
    const before = cpu.steps;
    pumpThreads(cpu, Math.min(budget, 100_000));
    return (cpu.steps - before) | 0;
  };

  // Rare encodings must not desync EIP (skipping bytes walks into the weeds).
  // Park the worker instead so the main thread can keep pumping / presenting.
  if (runner.cpu) {
    runner.cpu.onUnsupportedOpcode = (msg) => {
      runner.writeConsole?.(`[cpu] ${msg}\n`);
      if (sync.current) {
        sync.current.status = "done";
        sync.current.exitCode = 0xc000001d; // STATUS_ILLEGAL_INSTRUCTION
        throw new ThreadPark("yield");
      }
      // DOS stub / PE header (e.g. Fail→bad unwind after MessageBox): halt the
      // guest quietly instead of killing the host Node/browser session.
      const eip = runner.cpu.eip >>> 0;
      if (eip >= 0x400000 && eip < 0x401000) {
        runner.cpu.halted = true;
        return;
      }
      throw new Error(msg);
    };
  }

  function currentThread() {
    return sync.current || sync.mainThread;
  }

  function getSrw(addr) {
    const a = Number(addr) >>> 0;
    let s = sync.srw.get(a);
    if (!s) {
      s = { exclusive: null, shared: 0, waiters: [] };
      sync.srw.set(a, s);
    }
    return s;
  }

  function getCrit(addr) {
    const a = Number(addr) >>> 0;
    let c = sync.crit.get(a);
    if (!c) {
      c = { owner: null, count: 0, waiters: [] };
      sync.crit.set(a, c);
    }
    return c;
  }

  function getCond(addr) {
    const a = Number(addr) >>> 0;
    let c = sync.cond.get(a);
    if (!c) {
      c = { waiters: [] };
      sync.cond.set(a, c);
    }
    return c;
  }

  function wakeLockWaiters(list) {
    while (list.length) {
      const t = list.shift();
      if (t && t.status === "waiting") t.status = "runnable";
    }
  }

  /** Bytes reserved below JIT GPR/XMM spill (must not be allocated). */
  const JIT_SPILL_GUARD = 4096;

  function jitSpillLimit(cpu) {
    const jit = cpu?.jit;
    if (!jit || jit.regBase == null) return Infinity;
    // XMM spill starts at regBase-128; keep a full guard below that.
    return (jit.regBase - JIT_SPILL_GUARD) >>> 0;
  }

  function ensureGuestMem(endGuestAddr) {
    const cpu = runner.cpu;
    if (!cpu || !cpu.mem) return;
    // pe32 indexes mem by absolute guest VA; pe64 uses host = guest - guestBase.
    let heapEnd = pe64
      ? Number(endGuestAddr) - (runner.guestBase || 0)
      : Number(endGuestAddr);

    // Pinned JIT spill: grow+relocate only when the heap would collide with it.
    // Growing past the end without moving spill keeps compiled blocks valid.
    if (cpu.jit && typeof cpu.jit.growTo === "function" && cpu.jit.regBase != null) {
      const limit = jitSpillLimit(cpu);
      if (heapEnd > limit) {
        let need = heapEnd + JIT_SPILL_GUARD + 256;
        let newSize = cpu.mem.length || 0x100000;
        while (newSize < need) newSize *= 2;
        const cap = 512 * 1024 * 1024;
        if (newSize > cap) newSize = Math.max(need, cap);
        if (need > newSize) {
          throw new Error(`guest memory exhausted (need ${need}, cap ${cap})`);
        }
        cpu.jit.growTo(newSize, { moveSpill: true });
        runner.memory = cpu.mem;
        runner.memorySize = cpu.mem.length;
        return;
      }
      // Heap fits under pinned spill — still may need a larger wasm buffer for
      // non-heap mappings; only grow length, keep spill pinned.
      if (heapEnd <= cpu.mem.length) return;
      let newSize = cpu.mem.length || 0x100000;
      while (newSize < heapEnd) newSize *= 2;
      const cap = 512 * 1024 * 1024;
      if (newSize > cap) newSize = Math.max(heapEnd, cap);
      cpu.jit.growTo(newSize, { moveSpill: false });
      runner.memory = cpu.mem;
      runner.memorySize = cpu.mem.length;
      return;
    }

    // Keep a permanent guard so VirtualAlloc/heap growth cannot overwrite JIT spills.
    let need = heapEnd;
    if (cpu.jit || cpu.jitEnabled) need += JIT_SPILL_GUARD;
    if (need <= cpu.mem.length) return;
    let newSize = cpu.mem.length || 0x100000;
    while (newSize < need) newSize *= 2;
    // Godot + worker stacks need headroom; keep a hard cap for the browser.
    const cap = 512 * 1024 * 1024;
    if (newSize > cap) newSize = Math.max(need, cap);
    if (need > newSize) {
      throw new Error(`guest memory exhausted (need ${need}, cap ${cap})`);
    }
    if (cpu.jit && typeof cpu.jit.growTo === "function") {
      cpu.jit.growTo(newSize);
      runner.memory = cpu.mem;
      runner.memorySize = cpu.mem.length;
      return;
    }
    const grown = new Uint8Array(newSize);
    grown.set(cpu.mem);
    cpu.mem = grown;
    cpu.view = new DataView(grown.buffer, grown.byteOffset, grown.byteLength);
    runner.memory = grown;
    runner.memorySize = newSize;
    if (typeof cpu.onMemorySwap === "function") cpu.onMemorySwap(grown);
  }

  function alloc(size) {
    const n = Math.max(1, size >>> 0);
    const addr = Number(nextHeap);
    nextHeap = addr + ((n + 15) & ~15);
    ensureGuestMem(nextHeap + 0x10000);
    const cpu = runner.cpu;
    const limit = jitSpillLimit(cpu);
    if (Number.isFinite(limit) && nextHeap > limit) {
      ensureGuestMem(nextHeap + 0x10000);
    } else if (cpu?.mem && nextHeap > cpu.mem.length - JIT_SPILL_GUARD) {
      ensureGuestMem(nextHeap + 0x10000);
    }
    allocSizes.set(addr, n);
    return addr;
  }

  function reallocWithCopy(cpu, oldPtr, newSize) {
    const n = Math.max(1, newSize >>> 0);
    const p = Number(oldPtr);
    if (!p) return alloc(n);
    if (!newSize) {
      allocSizes.delete(p);
      return 0;
    }
    const neu = Number(alloc(n));
    const oldSize = allocSizes.get(p);
    const nbytes = oldSize != null ? Math.min(oldSize, n) : Math.min(n, 0x10000);
    for (let i = 0; i < nbytes; i++) cpu.writeU8(neu + i, cpu.readU8(p + i));
    allocSizes.delete(p);
    return neu;
  }

  function snapCpu(cpu) {
    if (!pe64) {
      return {
        eax: cpu.eax >>> 0,
        ecx: cpu.ecx >>> 0,
        edx: cpu.edx >>> 0,
        ebx: cpu.ebx >>> 0,
        esp: cpu.esp >>> 0,
        ebp: cpu.ebp >>> 0,
        esi: cpu.esi >>> 0,
        edi: cpu.edi >>> 0,
        eip: cpu.eip >>> 0,
        eflags: cpu.eflags >>> 0,
        xmm: cpu.xmm ? cpu.xmm.map((x) => Uint8Array.from(x)) : null,
        fpuSt: cpu.fpuSt ? Float64Array.from(cpu.fpuSt) : null,
        fpuTop: cpu.fpuTop | 0,
        fpuCw: cpu.fpuCw | 0,
        fpuSw: cpu.fpuSw | 0,
      };
    }
    return {
      rax: cpu.rax,
      rcx: cpu.rcx,
      rdx: cpu.rdx,
      rbx: cpu.rbx,
      rsp: cpu.rsp,
      rbp: cpu.rbp,
      rsi: cpu.rsi,
      rdi: cpu.rdi,
      r8: cpu.r8,
      r9: cpu.r9,
      r10: cpu.r10,
      r11: cpu.r11,
      r12: cpu.r12,
      r13: cpu.r13,
      r14: cpu.r14,
      r15: cpu.r15,
      rip: cpu.rip,
      rflags: cpu.rflags ?? cpu.eflags ?? 0x202,
      xmm: cpu.xmm ? cpu.xmm.map((x) => Uint8Array.from(x)) : null,
    };
  }

  function restoreCpu(cpu, s) {
    if (!pe64 || s.eip != null || s.esp != null) {
      // pe32 register snapshot (also used when createFakeThread stored eip/esp)
      if (s.eip != null || s.eax != null) {
        cpu.eax = (s.eax >>> 0);
        cpu.ecx = (s.ecx >>> 0);
        cpu.edx = (s.edx >>> 0);
        cpu.ebx = (s.ebx >>> 0);
        cpu.esp = (s.esp >>> 0);
        cpu.ebp = (s.ebp >>> 0);
        cpu.esi = (s.esi >>> 0);
        cpu.edi = (s.edi >>> 0);
        cpu.eip = (s.eip >>> 0);
        if (s.eflags != null) cpu.eflags = s.eflags >>> 0;
        if (s.xmm && cpu.xmm) {
          for (let i = 0; i < 8 && i < s.xmm.length; i++) cpu.xmm[i].set(s.xmm[i]);
        }
        if (s.fpuSt && cpu.fpuSt) {
          cpu.fpuSt.set(s.fpuSt);
          cpu.fpuTop = s.fpuTop | 0;
          cpu.fpuCw = s.fpuCw | 0;
          cpu.fpuSw = s.fpuSw | 0;
        }
        return;
      }
    }
    cpu.rax = s.rax;
    cpu.rcx = s.rcx;
    cpu.rdx = s.rdx;
    cpu.rbx = s.rbx;
    cpu.rsp = s.rsp;
    cpu.rbp = s.rbp;
    cpu.rsi = s.rsi;
    cpu.rdi = s.rdi;
    cpu.r8 = s.r8;
    cpu.r9 = s.r9;
    cpu.r10 = s.r10;
    cpu.r11 = s.r11;
    cpu.r12 = s.r12;
    cpu.r13 = s.r13;
    cpu.r14 = s.r14;
    cpu.r15 = s.r15;
    cpu.rip = s.rip;
    if (s.rflags != null) {
      cpu.rflags = s.rflags;
      cpu.eflags = s.rflags;
    }
    if (s.xmm && cpu.xmm) {
      for (let i = 0; i < 16 && i < s.xmm.length; i++) cpu.xmm[i].set(s.xmm[i]);
    }
    cpu.eax = Number(cpu.rax) >>> 0;
    cpu.ecx = Number(cpu.rcx) >>> 0;
    cpu.edx = Number(cpu.rdx) >>> 0;
    cpu.esp = Number(cpu.rsp) >>> 0;
    cpu.ebp = Number(cpu.rbp) >>> 0;
  }

  function ensureExitStub() {
    if (sync.exitStub) return sync.exitStub;
    const stub = runner.nextStub;
    runner.nextStub += 32;
    runner.importMap.set(runner.pe64 ? stub : stub >>> 0, {
      dll: "nxw-internal",
      fn: "thread_exit",
      handler: (cpu) => {
        if (sync.current) {
          sync.current.status = "done";
          sync.current.exitCode = pe64 ? Number(cpu.rax) >>> 0 : cpu.eax >>> 0;
        }
        throw new ThreadPark(null);
      },
    });
    sync.exitStub = stub;
    return stub;
  }

  function allocSyncHandle() {
    return sync.nextHandle++;
  }

  function tryAcquire(handle) {
    const h = handle >>> 0;
    const sem = sync.semaphores.get(h);
    if (sem) {
      if (sem.count > 0) {
        sem.count--;
        return true;
      }
      return false;
    }
    const ev = sync.events.get(h);
    if (ev) {
      if (ev.signaled) {
        if (!ev.manual) ev.signaled = false;
        return true;
      }
      return false;
    }
    const thr = sync.threads.get(h);
    if (thr) return thr.status === "done";
    // Unknown / opaque handles: treat as signaled (legacy compat).
    return true;
  }

  function wakeWaiters(handle) {
    const h = handle >>> 0;
    for (const t of sync.threads.values()) {
      if (t.status === "waiting" && (t.waitHandle >>> 0) === h) {
        t.status = "runnable";
      }
    }
  }

  function findRunnableThread() {
    const runnables = [];
    for (const t of sync.threads.values()) {
      if (t.status === "runnable" && t !== sync.current) runnables.push(t);
    }
    if (!runnables.length) return null;
    // PVZ LoadingThreadProc must outrun the cursor Sleep thread or LoaderBar
    // never finishes (main spins waiting while we only pump the sleeper).
    if (sync._pvzLoadForced) {
      const load = runnables.find((t) => t.pvzLoad);
      if (load) return load;
    }
    // Round-robin among remaining workers.
    sync._rr = (sync._rr | 0) % runnables.length;
    const t = runnables[sync._rr];
    sync._rr = (sync._rr + 1) % runnables.length;
    return t;
  }

  /** Run the PVZ load worker for a large quantum (or until done/park). */
  function pumpPvzLoadThread(cpu, maxSteps = 500000) {
    if (!sync._pvzLoadForced || sync.pumping) return false;
    const loadAny = [...sync.threads.values()].find((t) => t.pvzLoad);
    if (loadAny?.status === "done" && !sync._pvzLoadDoneLog) {
      sync._pvzLoadDoneLog = true;
      runner.writeConsole?.(`[pvz] LoadingThreadProc finished\n`);
      if (typeof runner.markLoadComplete === "function") runner.markLoadComplete();
      return false;
    }
    const load = loadAny && (loadAny.status === "runnable" || loadAny.status === "running")
      ? loadAny
      : null;
    if (!load) return false;
    // Temporarily make it the only choice.
    const savedRr = sync._rr;
    const before = load.status;
    const eipBefore = load.regs?.eip >>> 0;
    const ran = pumpOneThread(cpu, maxSteps);
    sync._rr = savedRr;
    sync._pvzLoadPumps = (sync._pvzLoadPumps | 0) + 1;
    if ((sync._pvzLoadPumps % 40) === 0) {
      const eip = (load.regs?.eip >>> 0) || eipBefore || 0;
      runner.writeConsole?.(
        `[pvz] load pump #${sync._pvzLoadPumps} eip=0x${eip.toString(16)} status=${load.status} steps=${cpu.steps}\n`
      );
    }
    return ran || before !== load.status;
  }

  function loadEipOutOfRange(cpu, t) {
    const eip = cpu.eip >>> 0;
    // PVZ image + stubs live well below 192MiB; higher EIPs are stack/heap corruption.
    if (eip >= 0x10000 && eip < 0x0c000000) return false;
    runner.writeConsole?.(
      `[pvz] load EIP out of range 0x${eip.toString(16)} eax=${(cpu.eax >>> 0).toString(16)} ` +
        `ecx=${(cpu.ecx >>> 0).toString(16)} edx=${(cpu.edx >>> 0).toString(16)} ` +
        `esp=${(cpu.esp >>> 0).toString(16)} ebp=${(cpu.ebp >>> 0).toString(16)} steps=${cpu.steps}\n`
    );
    t.status = "done";
    t.regs = snapCpu(cpu);
    return true;
  }

  /**
   * PopCap ImageLib SSE memcpy (movdqa ×128B): `mov ecx,[ebp+10]; shr ecx,7`.
   * A signed size underflow (seen as 0xffff8480 after PvZ_Logo_) becomes a
   * multi-GB copy and stalls the load thread forever. Clamp before entry / mid-loop.
   */
  function clampPopCapImageLibMemcpy(cpu) {
    const eip = cpu.eip >>> 0;
    // ImageLib SSE memcpy (movdqa 128B). Size at [ebp+0x10]. Bail only on
    // signed underflows (e.g. 0xffff84c0 after PvZ_Logo_) — those become
    // multi-GB copies. ESI/EDI are already poisoned, so return to caller.
    if (eip < 0x6abe40 || eip > 0x6abf80) return;
    const ebp = cpu.ebp >>> 0;
    if (ebp < 0x10000) return;
    const sz = cpu.readU32((ebp + 0x10) >>> 0) >>> 0;
    if ((sz & 0x80000000) === 0) return;
    const ret = cpu.readU32((ebp + 4) >>> 0) >>> 0;
    if (ret < 0x400000 || ret > 0x0c000000) return;
    // Safety net after movsx16 fix — bail out of a multi-GB SSE copy.
    sync._memcpyClamps = (sync._memcpyClamps | 0) + 1;
    if (sync._memcpyClamps <= 8) {
      runner.writeConsole?.(
        `[pvz] skipped ImageLib memcpy size 0x${sz.toString(16)} (#${sync._memcpyClamps})\n`
      );
    }
    cpu.writeU32((ebp + 0x10) >>> 0, 0);
    cpu.ecx = 0;
    cpu.eip = ret;
    cpu.esp = (ebp + 8) >>> 0;
    cpu.ebp = cpu.readU32(ebp) >>> 0;
  }

  /** Run one worker until park/done/preempt. Returns true if any work ran. */
  function pumpOneThread(cpu, maxSteps = 30000) {
    const t = findRunnableThread();
    if (!t) return false;
    const saved = snapCpu(cpu);
    const savedGs = cpu.gsBase;
    const savedFs = cpu.fsBase;
    const wasPumping = sync.pumping;
    sync.pumping = true;
    sync.current = t;
    t.status = "running";
    restoreCpu(cpu, t.regs);
    if (t.teb) {
      cpu.gsBase = t.teb;
      cpu.fsBase = t.teb;
    }

    try {
      // LoadingThreadProc runs under this pump — JIT after jitReady (post DSound).
      if (cpu.jitReady && typeof cpu.ensureJit === "function") cpu.ensureJit();
      for (let i = 0; i < maxSteps; ) {
        try {
          clampPopCapImageLibMemcpy(cpu);
          if (cpu.jit && cpu.jitReady) {
            const before = cpu.steps;
            const r = cpu.jit.tryRunBlock();
            if (r === "halt") {
              t.status = "done";
              t.regs = snapCpu(cpu);
              return true;
            }
            if (r === "ok") {
              i += Math.max(1, (cpu.steps - before) | 0);
              // CALL to import ends a JIT block — dispatch before the next compile.
              if (cpu.dispatchImportStub()) {
                i++;
                if (t.pvzLoad && loadEipOutOfRange(cpu, t)) return true;
                if (t.status === "done" || t.status === "waiting") {
                  t.regs = snapCpu(cpu);
                  return true;
                }
                continue;
              }
              if (t.pvzLoad && loadEipOutOfRange(cpu, t)) return true;
              if (t.status === "done" || t.status === "waiting") {
                t.regs = snapCpu(cpu);
                return true;
              }
              continue;
            }
          }
          cpu.step();
          cpu.steps++;
          i++;
          if (t.pvzLoad && loadEipOutOfRange(cpu, t)) return true;
        } catch (e) {
          if (e instanceof ThreadPark) {
            if (t.status !== "done") {
              // Sleep/yield: stay runnable so the next pump can resume.
              if (e.handle === "yield") {
                t.status = "runnable";
                t.waitHandle = 0;
              } else {
                t.status = "waiting";
                t.waitHandle = e.handle;
              }
            }
            t.regs = snapCpu(cpu);
            return true;
          }
          t.regs = snapCpu(cpu);
          t.status = "runnable";
          throw e;
        }
        if (t.status === "done" || t.status === "waiting") {
          t.regs = snapCpu(cpu);
          return true;
        }
      }
      t.regs = snapCpu(cpu);
      if (t.status === "running") t.status = "runnable";
      return true;
    } finally {
      sync.current = null;
      sync.pumping = wasPumping;
      restoreCpu(cpu, saved);
      cpu.gsBase = savedGs;
      cpu.fsBase = savedFs;
    }
  }

  function pumpThreads(cpu, budget = 200000) {
    let used = 0;
    let idle = 0;
    const slice = sync._pvzLoadForced ? 200000 : 30000;
    while (used < budget && idle < 4) {
      const before = used;
      const q = Math.min(slice, budget - used);
      if (sync._pvzLoadForced) {
        if (!pumpPvzLoadThread(cpu, q) && !pumpOneThread(cpu, q)) {
          idle++;
          continue;
        }
      } else if (!pumpOneThread(cpu, q)) {
        idle++;
        continue;
      }
      used += q;
      idle = 0;
      if (used === before) break;
    }
  }

  function waitForSingleObjectImpl(cpu, handle, timeout) {
    const h = Number(handle) >>> 0;
    const to = Number(timeout) >>> 0;

    if (tryAcquire(h)) return WAIT_OBJECT_0;
    if (to === 0) return WAIT_TIMEOUT;

    // Worker hit a blocking wait — park until something wakes us.
    if (sync.current) {
      throw new ThreadPark(h);
    }

    // Main thread: run workers until the object is signaled or we give up.
    const infinite = to === 0xffffffff;
    const maxRounds = infinite ? 500 : Math.max(1, Math.min(200, (to / 5) | 0) || 1);
    for (let round = 0; round < maxRounds; round++) {
      if (!pumpOneThread(cpu, 40000)) {
        // No runnable workers. Still try acquire in case of races.
        if (tryAcquire(h)) return WAIT_OBJECT_0;
        if (!infinite) return WAIT_TIMEOUT;
        // Avoid hard deadlock on main: bail with timeout so caller can progress.
        if (round > 20) return WAIT_TIMEOUT;
        continue;
      }
      if (tryAcquire(h)) return WAIT_OBJECT_0;
    }
    return tryAcquire(h) ? WAIT_OBJECT_0 : WAIT_TIMEOUT;
  }

  /** Create a schedulable guest thread (cooperative on the host). */
  function createFakeThread(cpu, start, param, thrdaddr, initflag = 0) {
    const tid = nextThreadId++;
    if (thrdaddr) cpu.writeU32(Number(thrdaddr), tid >>> 0);

    const handle = allocSyncHandle();
    // 256KiB is enough for Godot workers here; guest heap grows on demand if not.
    const stackSize = 0x40000;
    const stackBase = Number(alloc(stackSize));
    const stackTop = stackBase + stackSize;
    const exitStub = ensureExitStub();

    let regs;
    if (pe64) {
      // Entry: [rsp]=return (exitStub). rcx = thread param.
      const rsp = stackTop - 8;
      cpu.writeU64(rsp, exitStub);
      regs = {
        rax: 0,
        rcx: Number(param) || 0,
        rdx: 0,
        rbx: 0,
        rsp,
        rbp: 0,
        rsi: 0,
        rdi: 0,
        r8: 0,
        r9: 0,
        r10: 0,
        r11: 0,
        r12: 0,
        r13: 0,
        r14: 0,
        r15: 0,
        rip: Number(start) || 0,
        rflags: 0x202,
        xmm: null,
      };
    } else {
      // pe32 ThreadProc stdcall: [esp]=ret, [esp+4]=param
      const esp = stackTop - 8;
      cpu.writeU32(esp, exitStub >>> 0);
      cpu.writeU32(esp + 4, (Number(param) || 0) >>> 0);
      regs = {
        eax: 0,
        ecx: 0,
        edx: 0,
        ebx: 0,
        esp,
        ebp: 0,
        esi: 0,
        edi: 0,
        eip: Number(start) || 0,
        eflags: 0x202,
      };
    }

    const t = {
      handle,
      tid,
      start: Number(start) || 0,
      param: Number(param) || 0,
      status: initflag & CREATE_SUSPENDED ? "suspended" : "runnable",
      waitHandle: 0,
      exitCode: 0,
      stackBase,
      regs,
      teb: 0,
      tlsMap: new Map(),
    };

    // Fresh TEB + PE TLS so thread_local state is not shared with main.
    try {
      if (typeof runner.createThreadTeb === "function") {
        const tebInfo = runner.createThreadTeb();
        t.teb = tebInfo.teb;
      }
    } catch {
      /* keep teb 0 → inherit main (worse, but non-fatal) */
    }

    sync.threads.set(handle, t);

    // Also keep a small header at a guest alloc for CloseHandle/GetExitCodeThread.
    const meta = Number(alloc(32));
    if (pe64) {
      cpu.writeU64(meta, handle);
      cpu.writeU32(meta + 16, tid >>> 0);
    }
    t.meta = meta;

    // Don't pump here — running a worker mid-beginthreadex interleaves with
    // half-initialized engine state. Workers start when main Wait/Sleep/CV.
    return handle;
  }

  // MSVC data exports + locale/facet placeholders (must follow alloc/nextHeap init)
  dummyFacet = alloc(0x40);
  dummyLocale = alloc(0x20);
  ctypeIdObj = alloc(0x10);
  codecvtIdObj = alloc(0x10);
  coutObj = alloc(0x100);
  cinObj = alloc(0x100);
  cerrObj = alloc(0x100);
  consoleSbuf = alloc(0x100);
  // Only locale::id data exports for now — cout/cin need full MSVC object
  // layout (vbtable) and work better as opaque IAT stub addresses.
  dataImports = new Map([
    ["msvcp140::?id@?$ctype@d@std@@2v0locale@2@a", ctypeIdObj],
    ["msvcp140::?id@?$codecvt@ddu_mbstatet@@@std@@2v0locale@2@a", codecvtIdObj],
  ]);

  function wireStdioObjects(cpu) {
    for (let i = 0; i < 0x40; i++) cpu.writeU8(dummyFacet + i, 0);
    for (let i = 0; i < 0x20; i++) cpu.writeU8(dummyLocale + i, 0);
    if (pe64) cpu.writeU64(dummyLocale, dummyFacet);
    else cpu.writeU32(dummyLocale, dummyFacet >>> 0);
    // Pre-wire placeholder istream/ostream objects for any code that materializes them.
    for (const obj of [coutObj, cinObj, cerrObj]) {
      for (let i = 0; i < 0x100; i++) cpu.writeU8(obj + i, 0);
      bindStreamBuf(obj, consoleSbuf);
      for (const off of [8, 0x10, 0x18, 0x20, 0x28, 0x30, 0x38]) {
        if (pe64) cpu.writeU64(obj + off, consoleSbuf);
        else cpu.writeU32(obj + off, consoleSbuf >>> 0);
      }
    }
    iosStreambuf.set(cinObj, consoleSbuf);
    iosStreambuf.set(coutObj, consoleSbuf);
    iosStreambuf.set(cerrObj, consoleSbuf);
    for (let i = 0; i < 0x100; i++) cpu.writeU8(consoleSbuf + i, 0);
    void cpu;
  }

  function writePtr(cpu, addr, v) {
    if (pe64) cpu.writeU64(addr, v);
    else cpu.writeU32(addr, v);
  }

  function fillFindDataW(cpu, ptr, entry) {
    if (!ptr) return;
    const p = Number(ptr);
    for (let i = 0; i < 592; i++) cpu.writeU8(p + i, 0);
    cpu.writeU32(p, entry.attrs >>> 0);
    cpu.writeU32(p + 28, 0);
    cpu.writeU32(p + 32, (entry.size || 0) >>> 0);
    const name = String(entry.name || "");
    for (let i = 0; i < Math.min(name.length, 259); i++) {
      cpu.writeU16(p + 44 + i * 2, name.charCodeAt(i));
    }
  }

  function initMemory(cpu, base, stackTop) {
    const man =
      runner.modules?.[runner.entryIndex || 0]?.nxw?.manifest ||
      runner.nxw?.manifest ||
      {};
    const exeName = String(
      man.moduleName ||
        man.source ||
        man.name ||
        (pe64 ? "app64.exe" : "app32.exe")
    )
      .split(/[/\\]/)
      .pop()
      .replace(/[^\w.-]+/g, "_") || (pe64 ? "app64.exe" : "app32.exe");
    // Keep cmdline/argv on the bump heap — the old scratch slot sits in the stub
    // arena and gets overwritten as import trampolines grow (Godot = many imports).
    // Editor builds expect a real path; bare name alone makes Godot hunt for wrong .pck.
    const prog = pe64 ? `"C:\\Godot\\${exeName}"` : exeName;
    const progZ = `${prog}\0`;
    const progBytes = [...new TextEncoder().encode(progZ)];
    mem.argvData = alloc(Math.max(progBytes.length + 16, 64));
    mem.cmdline = alloc(Math.max(progBytes.length + 16, 64));
    mem.cmdlineW = alloc((prog.length + 4) * 2);
    writeMem(cpu, mem.argvData, progBytes);
    writeMem(cpu, mem.cmdline, progBytes);
    for (let i = 0; i < prog.length; i++) cpu.writeU16(mem.cmdlineW + i * 2, prog.charCodeAt(i));
    cpu.writeU16(mem.cmdlineW + prog.length * 2, 0);
    mem.cwdW = "C:\\Godot";
    mem.modulePathW = `C:\\Godot\\${exeName}`;
    mem.lcCodePagePtr = alloc(4);
    cpu.writeU32(mem.lcCodePagePtr, 1252);
    mem.mbCurMaxPtr = alloc(4);
    cpu.writeU32(mem.mbCurMaxPtr, 1);
    mem.argcAddr = alloc(8);
    mem.argvAddr = alloc(pe64 ? 24 : 12);
    mem.environAddr = alloc(pe64 ? 16 : 8);
    mem.acmdlnPtr = alloc(pe64 ? 8 : 4);
    mem.wcmdlnPtr = alloc(pe64 ? 8 : 4);
    mem.commode = alloc(4);
    mem.fmode = alloc(4);
    mem.startupInfo = alloc(pe64 ? 128 : 68);
    // argv[] = { &prog, NULL }; envp[] = { NULL }
    if (pe64) {
      cpu.writeU32(mem.argcAddr, 1);
      cpu.writeU64(mem.argvAddr, mem.argvData);
      cpu.writeU64(mem.argvAddr + 8, 0);
      cpu.writeU64(mem.environAddr, 0);
      cpu.writeU64(mem.acmdlnPtr, mem.cmdline);
      cpu.writeU64(mem.wcmdlnPtr, mem.cmdlineW);
      cpu.writeU32(mem.commode, 0);
      cpu.writeU32(mem.fmode, 0x4000);
    } else {
      cpu.writeU32(mem.argcAddr, 1);
      cpu.writeU32(mem.argvAddr, mem.argvData);
      cpu.writeU32(mem.argvAddr + 4, 0);
      cpu.writeU32(mem.environAddr, 0);
      cpu.writeU32(mem.acmdlnPtr, mem.cmdline);
      cpu.writeU32(mem.wcmdlnPtr, mem.cmdlineW);
      cpu.writeU32(mem.commode, 0);
      cpu.writeU32(mem.fmode, 0x4000);
    }
    // STARTUPINFOA zeroed
    for (let i = 0; i < (pe64 ? 104 : 68); i++) cpu.writeU8(mem.startupInfo + i, 0);
    cpu.writeU32(mem.startupInfo, pe64 ? 104 : 68); // cb
    // Classic msvcrt FILE _iob[3] (stdin/stdout/stderr handles in first pointer slot)
    mem.iob = alloc(pe64 ? 0x180 : 0xc0);
    for (let i = 0; i < (pe64 ? 0x180 : 0xc0); i++) cpu.writeU8(mem.iob + i, 0);
    const fileStride = pe64 ? 0x80 : 0x40;
    writePtr(cpu, mem.iob + 0 * fileStride, handles.stdin);
    writePtr(cpu, mem.iob + 1 * fileStride, handles.stdout);
    writePtr(cpu, mem.iob + 2 * fileStride, handles.stderr);
    wireStdioObjects(cpu);
    seedGodotPaths();
    if (fs) {
      fs.seed(`C:/Godot/${exeName}`, new Uint8Array([0x4d, 0x5a])); // MZ stub so attributes succeed
      fs.createDir(`C:/Users/Nexa/AppData/Roaming/Godot`);
      fs.createDir(`C:/Users/Nexa/AppData/Local/Godot`);
    }
    void base;
    void stackTop;
  }

  /** @typedef {{ children: Map<string, any>, values: Map<string, { type: number, data: Uint8Array }> }} RegNode */
  /** @type {Map<string, RegNode>} */
  const regRoots = new Map();
  /** @type {Map<number, { path: string, node: RegNode }>} */
  const regHandles = new Map();
  let nextRegHandle = 0x7000;
  const REG_ROOT_NAMES = {
    0x80000000: "HKCR",
    0x80000001: "HKCU",
    0x80000002: "HKLM",
    0x80000003: "HKU",
    0x80000005: "HKCC",
  };
  function makeRegNode() {
    return { children: new Map(), values: new Map() };
  }
  function regRoot(name) {
    let n = regRoots.get(name);
    if (!n) {
      n = makeRegNode();
      regRoots.set(name, n);
    }
    return n;
  }
  for (const n of Object.values(REG_ROOT_NAMES)) regRoot(n);
  // Pre-create PopCap keys + defaults SexyApp queries during video init.
  function seedPopCapKey(rootName) {
    let n = regRoot(rootName);
    for (const part of ["software", "popcap", "plantsvszombies"]) {
      if (!n.children.has(part)) n.children.set(part, makeRegNode());
      n = n.children.get(part);
    }
    const dword = (v) => {
      const d = new Uint8Array(4);
      d[0] = v & 0xff;
      d[1] = (v >> 8) & 0xff;
      d[2] = (v >> 16) & 0xff;
      d[3] = (v >>> 24) & 0xff;
      return d;
    };
    // Is3D=0 → 2D DirectDraw path (our software ddraw stubs).
    if (!n.values.has("is3d")) n.values.set("is3d", { type: 4, data: dword(0) });
    if (!n.values.has("screenmode")) n.values.set("screenmode", { type: 4, data: dword(0) });
    if (!n.values.has("waitforvsync")) n.values.set("waitforvsync", { type: 4, data: dword(0) });
    return n;
  }
  seedPopCapKey("HKCU");
  seedPopCapKey("HKLM");
  function regNormPart(s) {
    return String(s || "")
      .replace(/^\\+|\\+$/g, "")
      .toLowerCase();
  }
  function regSplitPath(sub) {
    return regNormPart(sub)
      .split(/\\+/)
      .filter(Boolean);
  }
  function regResolveHandle(hKey) {
    const h = hKey >>> 0;
    if (REG_ROOT_NAMES[h] != null) {
      const name = REG_ROOT_NAMES[h];
      return { path: name, node: regRoot(name) };
    }
    return regHandles.get(h) || null;
  }
  function regWalk(node, parts, create) {
    let cur = node;
    let pathParts = [];
    for (const p of parts) {
      pathParts.push(p);
      let next = cur.children.get(p);
      if (!next) {
        if (!create) return null;
        next = makeRegNode();
        cur.children.set(p, next);
      }
      cur = next;
    }
    return cur;
  }
  function regAllocHandle(path, node) {
    const h = nextRegHandle++;
    regHandles.set(h, { path, node });
    return h;
  }
  function regOpenKey(cpu, wide, create) {
    // RegOpenKeyEx: (hKey, lpSubKey, ulOptions, samDesired, phkResult)
    const hKey = arg(cpu, 0) >>> 0;
    const subPtr = arg(cpu, 1);
    const phk = Number(arg(cpu, 4));
    const sub = subPtr ? (wide ? readWString(cpu, subPtr) : readCString(cpu, subPtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(5, 6); // ERROR_INVALID_HANDLE
    const parts = regSplitPath(sub);
    const node = regWalk(base.node, parts, create);
    if (!node) return ret(5, 2); // ERROR_FILE_NOT_FOUND
    const path = parts.length ? `${base.path}\\${parts.join("\\")}` : base.path;
    const h = regAllocHandle(path, node);
    if (phk) cpu.writeU32(phk, h);
    return ret(5, 0);
  }
  function regOpenKeyACompat(cpu, wide) {
    // RegOpenKey: (hKey, lpSubKey, phkResult) — 3 args
    const hKey = arg(cpu, 0) >>> 0;
    const subPtr = arg(cpu, 1);
    const phk = Number(arg(cpu, 2));
    const sub = subPtr ? (wide ? readWString(cpu, subPtr) : readCString(cpu, subPtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(3, 6);
    const parts = regSplitPath(sub);
    const node = regWalk(base.node, parts, false);
    if (!node) return ret(3, 2);
    const path = parts.length ? `${base.path}\\${parts.join("\\")}` : base.path;
    const h = regAllocHandle(path, node);
    if (phk) cpu.writeU32(phk, h);
    return ret(3, 0);
  }
  function regCreateKeyEx(cpu, wide) {
    // RegCreateKeyEx: 9 args, phkResult at arg 7, lpdwDisposition at arg 8
    const hKey = arg(cpu, 0) >>> 0;
    const subPtr = arg(cpu, 1);
    const phk = Number(arg(cpu, 7));
    const disp = Number(arg(cpu, 8));
    const sub = subPtr ? (wide ? readWString(cpu, subPtr) : readCString(cpu, subPtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(9, 6);
    const parts = regSplitPath(sub);
    let existed = true;
    let cur = base.node;
    for (const p of parts) {
      if (!cur.children.has(p)) {
        existed = false;
        cur.children.set(p, makeRegNode());
      }
      cur = cur.children.get(p);
    }
    const path = parts.length ? `${base.path}\\${parts.join("\\")}` : base.path;
    const h = regAllocHandle(path, cur);
    if (phk) cpu.writeU32(phk, h);
    if (disp) cpu.writeU32(disp, existed ? 2 : 1); // REG_OPENED_EXISTING_KEY : REG_CREATED_NEW_KEY
    return ret(9, 0);
  }
  function regQueryValueEx(cpu, wide) {
    // (hKey, lpValueName, lpReserved, lpType, lpData, lpcbData)
    const hKey = arg(cpu, 0) >>> 0;
    const namePtr = arg(cpu, 1);
    const typePtr = Number(arg(cpu, 3));
    const dataPtr = Number(arg(cpu, 4));
    const sizePtr = Number(arg(cpu, 5));
    const name = namePtr ? (wide ? readWString(cpu, namePtr) : readCString(cpu, namePtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(6, 6);
    const key = name.toLowerCase();
    const val = base.node.values.get(key);
    if (!val) return ret(6, 2);
    if (typePtr) cpu.writeU32(typePtr, val.type >>> 0);
    const need = val.data.length;
    if (sizePtr) {
      const avail = dataPtr ? cpu.readU32(sizePtr) >>> 0 : 0;
      cpu.writeU32(sizePtr, need);
      if (dataPtr && avail < need) return ret(6, 234); // ERROR_MORE_DATA
    }
    if (dataPtr) {
      for (let i = 0; i < need; i++) cpu.writeU8(dataPtr + i, val.data[i]);
    }
    return ret(6, 0);
  }
  function regSetValueEx(cpu, wide) {
    // (hKey, lpValueName, Reserved, dwType, lpData, cbData)
    const hKey = arg(cpu, 0) >>> 0;
    const namePtr = arg(cpu, 1);
    const type = arg(cpu, 3) >>> 0;
    const dataPtr = Number(arg(cpu, 4));
    const cb = arg(cpu, 5) >>> 0;
    const name = namePtr ? (wide ? readWString(cpu, namePtr) : readCString(cpu, namePtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(6, 6);
    const data = new Uint8Array(cb);
    for (let i = 0; i < cb; i++) data[i] = dataPtr ? cpu.readU8(dataPtr + i) : 0;
    base.node.values.set(name.toLowerCase(), { type, data });
    return ret(6, 0);
  }
  function regDeleteValue(cpu, wide) {
    const hKey = arg(cpu, 0) >>> 0;
    const namePtr = arg(cpu, 1);
    const name = namePtr ? (wide ? readWString(cpu, namePtr) : readCString(cpu, namePtr)) : "";
    const base = regResolveHandle(hKey);
    if (!base) return ret(2, 6);
    base.node.values.delete(name.toLowerCase());
    return ret(2, 0);
  }

  const api = {
    "kernel32::exitprocess": (cpu) => {
      const code = arg(cpu, 0) >>> 0;
      // During PVZ asset load, CRT aborts after some ImageLib failures. log1
      // continued past SEH into editbox — do not mark the load thread done and
      // do not halt the emulator; return to the caller and keep pumping.
      // Also ignore while hosting LoadingCompleted/ShowGameSelector — GetImageThrow
      // Fail→ExitProcess must not kill the session before the menu is live.
      if (
        sync._pvzIgnoreExitProcess ||
        (sync._pvzLoadForced && !sync._pvzLoadDoneLog)
      ) {
        runner.writeConsole(
          `\n[ExitProcess code=${code} ignored — continuing]\n`
        );
        return ret(0, 0);
      }
      runner.writeConsole(`\n[ExitProcess code=${code}]\n`);
      return "halt";
    },
    "kernel32::getstdhandle": (cpu) => {
      // GUI subsystem apps usually have no console — returning fake 0x100/0x101
      // handles leaves CRT _ioinit with ESI=0x100 and later `cmp eax,esi` aborts.
      if (runner.guiMode) {
        setLastError(6); // ERROR_INVALID_HANDLE
        return ret(1, 0xffffffff);
      }
      const which = arg(cpu, 0) >>> 0;
      if (which === 0xfffffff5) return ret(1, handles.stdout);
      if (which === 0xfffffff4) return ret(1, handles.stdin);
      if (which === 0xfffffff6) return ret(1, handles.stderr);
      return ret(1, 0);
    },
    "kernel32::getfiletype": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      if (h === 0 || h === 0xffffffff) {
        setLastError(6);
        return ret(1, 0); // FILE_TYPE_UNKNOWN
      }
      if (h === handles.stdout || h === handles.stderr || h === handles.stdin) {
        return ret(1, 2); // FILE_TYPE_CHAR
      }
      if (fs && fs.handles.has(h)) return ret(1, 1); // FILE_TYPE_DISK
      return ret(1, 1);
    },
    "kernel32::getacp": () => ret(0, 1252),
    "kernel32::getoemcp": () => ret(0, 437),
    "kernel32::getuserdefaultlcid": () => ret(0, 0x409),
    "kernel32::getsystemdefaultlcid": () => ret(0, 0x409),
    "kernel32::getthreadlocale": () => ret(0, 0x409),
    "kernel32::setthreadlocale": () => ret(1, 1),
    "kernel32::sethandlecount": (cpu) => ret(1, arg(cpu, 0) >>> 0),
    "kernel32::isvalidcodepage": (cpu) => {
      const cp = arg(cpu, 0) >>> 0;
      return ret(1, cp === 0 || cp === 1 || cp === 437 || cp === 1252 || cp === 65001 || cp < 65536 ? 1 : 0);
    },
    "kernel32::getcpinfo": (cpu) => {
      const cp = arg(cpu, 0) >>> 0;
      const p = Number(arg(cpu, 1));
      if (!p) return ret(2, 0);
      cpu.writeU32(p, cp === 65001 ? 0 : 1); // MaxCharSize
      cpu.writeU8(p + 4, 0x3f); // DefaultChar '?'
      cpu.writeU8(p + 5, 0);
      for (let i = 6; i < 18; i++) cpu.writeU8(p + i, 0);
      return ret(2, 1);
    },
    "kernel32::outputdebugstringa": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      if (s) runner.writeConsole(`[OutputDebugString] ${s}\n`);
      return ret(1, 0);
    },
    "kernel32::outputdebugstringw": (cpu) => {
      const s = readWString(cpu, arg(cpu, 0));
      if (s) runner.writeConsole(`[OutputDebugString] ${s}\n`);
      return ret(1, 0);
    },
    "kernel32::openprocess": () => ret(3, 0),
    // Registry: in-memory store (PopCap writes SOFTWARE\\PopCap\\… during init).
    // Bare `() => 0` fallbacks for RegCreate/Set were returning ERROR_SUCCESS without
    // stdcall cleanup — that smashed the stack and aborted later in SexyApp.
    "advapi32::regopenkeyexa": (cpu) => regOpenKey(cpu, false, false),
    "advapi32::regopenkeyexw": (cpu) => regOpenKey(cpu, true, false),
    "advapi32::regopenkeya": (cpu) => regOpenKeyACompat(cpu, false),
    "advapi32::regopenkeyw": (cpu) => regOpenKeyACompat(cpu, true),
    "advapi32::regcreatekeyexa": (cpu) => regCreateKeyEx(cpu, false),
    "advapi32::regcreatekeyexw": (cpu) => regCreateKeyEx(cpu, true),
    "advapi32::regqueryvalueexa": (cpu) => regQueryValueEx(cpu, false),
    "advapi32::regqueryvalueexw": (cpu) => regQueryValueEx(cpu, true),
    "advapi32::regsetvalueexa": (cpu) => regSetValueEx(cpu, false),
    "advapi32::regsetvalueexw": (cpu) => regSetValueEx(cpu, true),
    "advapi32::regdeletevaluea": (cpu) => regDeleteValue(cpu, false),
    "advapi32::regdeletevaluew": (cpu) => regDeleteValue(cpu, true),
    "advapi32::regclosekey": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      if (h >= 0x7000) regHandles.delete(h);
      return ret(1, 0);
    },
    "kernel32::getstringtypew": (cpu) => {
      // BOOL GetStringTypeW(dwInfoType, lpSrcStr, cchSrc, lpCharType)
      const src = Number(arg(cpu, 1));
      let cch = arg(cpu, 2) | 0;
      const out = Number(arg(cpu, 3));
      if (cch < 0) cch = readWString(cpu, src).length;
      if (out) {
        for (let i = 0; i < cch; i++) {
          const ch = cpu.readU16(src + i * 2);
          let t = 0;
          if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) t |= 0x102; // alpha|C3
          if (ch >= 0x30 && ch <= 0x39) t |= 0x004; // digit
          if (ch === 0x20 || (ch >= 9 && ch <= 13)) t |= 0x008; // space
          if (ch >= 0x41 && ch <= 0x5a) t |= 0x001; // upper
          if (ch >= 0x61 && ch <= 0x7a) t |= 0x002; // lower
          cpu.writeU16(out + i * 2, t);
        }
      }
      return ret(4, 1);
    },
    "kernel32::getstringtypea": (cpu) => {
      const src = Number(arg(cpu, 2));
      let cch = arg(cpu, 3) | 0;
      const out = Number(arg(cpu, 4));
      if (cch < 0) cch = readCString(cpu, src).length;
      if (out) {
        for (let i = 0; i < cch; i++) {
          const ch = cpu.readU8(src + i);
          let t = 0;
          if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) t |= 0x102;
          if (ch >= 0x30 && ch <= 0x39) t |= 0x004;
          if (ch === 0x20 || (ch >= 9 && ch <= 13)) t |= 0x008;
          if (ch >= 0x41 && ch <= 0x5a) t |= 0x001;
          if (ch >= 0x61 && ch <= 0x7a) t |= 0x002;
          cpu.writeU16(out + i * 2, t);
        }
      }
      return ret(5, 1);
    },
    "kernel32::writefile": (cpu) => {
      // WriteFile(h, buf, len, written, overlapped) — 5 stdcall args
      const handle = arg(cpu, 0) >>> 0;
      const buf = arg(cpu, 1);
      const len = arg(cpu, 2) >>> 0;
      const writtenPtr = arg(cpu, 3);
      if (handle === handles.stdout || handle === handles.stderr) {
        const n = Math.min(len, 65536);
        const bytes = new Uint8Array(n);
        const base = Number(buf);
        for (let i = 0; i < n; i++) bytes[i] = cpu.readU8(base + i);
        let out = new TextDecoder("latin1").decode(bytes);
        if (len > n) out += `…[+${len - n} bytes]\n`;
        runner.writeConsole(out);
        if (writtenPtr) cpu.writeU32(writtenPtr, len);
        setLastError(0);
        return ret(5, 1);
      }
      if (fs && fs.handles.has(handle)) {
        const n = fs.write(handle, cpu, buf, len);
        if (writtenPtr) cpu.writeU32(writtenPtr, n);
        setLastError(fs.lastError);
        return ret(5, n >= 0 ? 1 : 0);
      }
      setLastError(6);
      return ret(5, 0);
    },
    "kernel32::readfile": (cpu) => {
      // ReadFile(h, buf, len, read, overlapped) — 5 stdcall args
      const handle = arg(cpu, 0) >>> 0;
      const buf = arg(cpu, 1);
      const len = arg(cpu, 2) >>> 0;
      const readPtr = arg(cpu, 3);
      if (handle === handles.stdin) {
        if (runner.peekStdin() === null) return runner.blockStdin() ? "yield" : ret(5, 0);
        let n = 0;
        while (n < len) {
          const ch = runner.readStdin();
          if (ch === null) break;
          cpu.writeU8(Number(buf) + n, ch);
          n++;
        }
        if (readPtr) cpu.writeU32(readPtr, n);
        setLastError(0);
        return ret(5, 1);
      }
      if (!fs || !fs.handles.has(handle)) {
        setLastError(6);
        return ret(5, 0);
      }
      const n = fs.read(handle, cpu, buf, len);
      if (readPtr) cpu.writeU32(readPtr, n);
      setLastError(0);
      return ret(5, 1);
    },
    "kernel32::closehandle": (cpu) => {
      const handle = arg(cpu, 0) >>> 0;
      if (handle === handles.stdout || handle === handles.stderr || handle === handles.stdin) return ret(1, 1);
      if (fileMappings.has(handle)) {
        const m = fileMappings.get(handle);
        if (m?.name) namedMappings.delete(m.name);
        fileMappings.delete(handle);
        setLastError(0);
        return ret(1, 1);
      }
      if (fs && fs.handles.has(handle)) {
        fs.close(handle);
        setLastError(0);
        return ret(1, 1);
      }
      return ret(1, 1);
    },
    "kernel32::createfilew": (cpu) => {
      if (!fs) { setLastError(2); return ret(7, 0xffffffff); }
      const path = readWString(cpu, arg(cpu, 0));
      if (/\.sig$/i.test(path)) {
        setLastError(2);
        return ret(7, 0xffffffff);
      }
      const access = arg(cpu, 1) >>> 0;
      const disposition = arg(cpu, 4) >>> 0;
      const h = fs.createFile(path, access, disposition || 3);
      setLastError(fs.lastError);
      if (h === 0xffffffff) runner.writeConsole(`[CreateFileW fail: ${path}]\n`);
      else {
        runner.writeConsole(`[CreateFileW: ${path}]\n`);
        if (typeof runner.noteAssetOpen === "function") runner.noteAssetOpen(path);
      }
      return ret(7, h === 0xffffffff ? 0xffffffff : h);
    },
    "kernel32::createfilea": (cpu) => {
      if (!fs) { setLastError(2); return ret(7, 0xffffffff); }
      const path = readCString(cpu, arg(cpu, 0));
      // PopCap SexyApp CheckSignature: missing .sig → skip check (fopen NULL).
      // Emulated RSA/hash over the XML buffer does not match; hide sig files.
      if (/\.sig$/i.test(path)) {
        setLastError(2);
        return ret(7, 0xffffffff);
      }
      const access = arg(cpu, 1) >>> 0;
      const disposition = arg(cpu, 4) >>> 0;
      const h = fs.createFile(path, access, disposition || 3);
      setLastError(fs.lastError);
      // Log loader-visible assets (CreateFileW already logs everything).
      if (
        h !== 0xffffffff &&
        /title|logo|loadbar|dirt|grass|SodRoll|Brianne|\.ogg|\.gif|\.reanim/i.test(path)
      ) {
        runner.writeConsole(`[CreateFileA: ${path}]\n`);
      }
      if (h !== 0xffffffff && typeof runner.noteAssetOpen === "function") {
        runner.noteAssetOpen(path);
      }
      return ret(7, h === 0xffffffff ? 0xffffffff : h);
    },
    "kernel32::getfilesize": (cpu) => {
      const handle = arg(cpu, 0) >>> 0;
      const highPtr = arg(cpu, 1);
      if (!fs) { setLastError(6); return ret(2, 0xffffffff); }
      const size = fs.getSize(handle);
      if (size === 0xffffffff) { setLastError(fs.lastError); return ret(2, 0xffffffff); }
      if (highPtr) cpu.writeU32(highPtr, 0);
      setLastError(0);
      return ret(2, size >>> 0);
    },
    "kernel32::getfilesizeex": (cpu) => {
      const handle = arg(cpu, 0) >>> 0;
      const out = arg(cpu, 1);
      if (!fs || !out) { setLastError(6); return ret(2, 0); }
      const size = fs.getSize(handle);
      if (size === 0xffffffff) { setLastError(fs.lastError); return ret(2, 0); }
      cpu.writeU32(out, size);
      cpu.writeU32(out + 4, 0);
      setLastError(0);
      return ret(2, 1);
    },
    "kernel32::setfilepointer": (cpu) => {
      // SetFilePointer(h, dist, high, method) — 4 stdcall args
      const handle = arg(cpu, 0) >>> 0;
      const dist = arg(cpu, 1) | 0;
      const highPtr = arg(cpu, 2);
      const method = arg(cpu, 3) >>> 0;
      if (!fs) { setLastError(6); return ret(4, 0xffffffff); }
      let d = dist;
      if (highPtr) d = (cpu.readU32(highPtr) * 0x100000000) + (dist >>> 0);
      const pos = fs.seek(handle, d, method);
      setLastError(fs.lastError);
      return ret(4, pos >>> 0);
    },
    "kernel32::setfilepointerex": (cpu) => {
      // pe32: LARGE_INTEGER is 8 bytes on the stack → 5 stdcall slots total
      const handle = arg(cpu, 0) >>> 0;
      const distLow = arg(cpu, 1) >>> 0;
      const distHigh = pe64
        ? Number(BigInt.asUintN(64, typeof cpu.rdx === "bigint" ? cpu.rdx : BigInt(Math.trunc(Number(cpu.rdx)))) >> 32n)
        : (arg(cpu, 2) | 0);
      void distHigh;
      const dist = pe64 ? Number(cpu.rdx) : distLow;
      const out = pe64 ? arg(cpu, 2) : arg(cpu, 3);
      const method = pe64 ? arg(cpu, 3) >>> 0 : arg(cpu, 4) >>> 0;
      if (!fs) { setLastError(6); return ret(pe64 ? 4 : 5, 0); }
      const pos = fs.seek(handle, dist, method);
      if (out) {
        cpu.writeU32(out, pos >>> 0);
        cpu.writeU32(out + 4, 0);
      }
      setLastError(fs.lastError);
      return ret(pe64 ? 4 : 5, pos === 0xffffffff ? 0 : 1);
    },
    "kernel32::createdirectoryw": (cpu) => {
      const path = readWString(cpu, arg(cpu, 0));
      if (!fs) return ret(2, 1);
      fs.createDir(path);
      setLastError(0);
      return ret(2, 1);
    },
    "kernel32::createdirectorya": (cpu) => {
      if (!fs) return ret(2, 1);
      fs.createDir(readCString(cpu, arg(cpu, 0)));
      setLastError(0);
      return ret(2, 1);
    },
    "kernel32::findfirstfileexw": (cpu) => {
      // FindFirstFileExW(lpFileName, fInfoLevelId, lpFindFileData, fSearchOp, lpSearchFilter, dwAdditionalFlags)
      if (!fs) { setLastError(2); return ret(6, 0xffffffff); }
      const pattern = readWString(cpu, arg(cpu, 0));
      const dataPtr = arg(cpu, 2);
      const found = fs.findFirst(pattern);
      if (!found) {
        setLastError(fs.lastError || 2);
        return ret(6, 0xffffffff);
      }
      fillFindDataW(cpu, dataPtr, found);
      setLastError(0);
      return ret(6, found.handle);
    },
    "kernel32::findfirstfilew": (cpu) => {
      if (!fs) { setLastError(2); return ret(2, 0xffffffff); }
      const pattern = readWString(cpu, arg(cpu, 0));
      const dataPtr = arg(cpu, 1);
      const found = fs.findFirst(pattern);
      if (!found) {
        setLastError(fs.lastError || 2);
        runner.writeConsole(`[FindFirstFileW miss: ${pattern}]\n`);
        return ret(2, 0xffffffff);
      }
      fillFindDataW(cpu, dataPtr, found);
      setLastError(0);
      runner.writeConsole(`[FindFirstFileW: ${pattern} → ${found.name}]\n`);
      return ret(2, found.handle);
    },
    "kernel32::findnextfilew": (cpu) => {
      if (!fs) { setLastError(18); return ret(2, 0); }
      const handle = arg(cpu, 0) >>> 0;
      const dataPtr = arg(cpu, 1);
      const found = fs.findNext(handle);
      if (!found) { setLastError(fs.lastError || 18); return ret(2, 0); }
      fillFindDataW(cpu, dataPtr, found);
      setLastError(0);
      return ret(2, 1);
    },
    "kernel32::findclose": (cpu) => {
      if (fs) fs.findClose(arg(cpu, 0) >>> 0);
      return ret(1, 1);
    },
    "kernel32::getconsolewindow": () => 0,
    "user32::messageboxw": (cpu) => {
      const text = readWString(cpu, arg(cpu, 1));
      const caption = readWString(cpu, arg(cpu, 2));
      runner.writeConsole(`[MessageBox] ${caption}: ${text}\n`);
      return 1; // IDOK
    },
    "user32::messageboxa": (cpu) => {
      const text = readCString(cpu, arg(cpu, 1));
      const caption = readCString(cpu, arg(cpu, 2));
      runner.writeConsole(`[MessageBox] ${caption}: ${text}\n`);
      return 1;
    },
    "shell32::shellexecutea": () => 33, // SE_ERR_NOASSOC-ish success > 32
    // ---- MSVCP140 iostream (console-backed) ----
    "msvcp140::?sputn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAA_JPEBD_J@Z": (cpu) => {
      const buf = Number(arg(cpu, 1));
      const count = Number(arg(cpu, 2));
      // Guard against SSO-bits-as-pointer / null rdbuf call sites.
      const n = Math.max(0, Math.min(count | 0, MAX_HOST_CHARS));
      if (!buf || buf < 0x10000 || !Number.isFinite(n)) return 0;
      const out = decodeLatin1Range(cpu, buf, n);
      runner.writeConsole(out);
      if (
        /please name|character named|select a race|main menu|enter command|type a command|setup complete|what will you do|choose an option|>\s*$/i.test(
          out
        )
      ) {
        runner.enableStdin("prompt");
      }
      return n;
    },
    "msvcp140::?xsputn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JPEBD_J@Z": (cpu) =>
      api["msvcp140::?sputn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAA_JPEBD_J@Z"](cpu),
    "msvcp140::?sputc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHD@Z": (cpu) => {
      const ch = arg(cpu, 1) & 0xff;
      runner.writeConsole(String.fromCharCode(ch));
      return ch;
    },
    "msvcp140::?setstate@?$basic_ios@DU?$char_traits@D@std@@@std@@QEAAXH_N@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const state = arg(cpu, 1) | 0;
      // Merge into ios_base::_Mystate (offset varies; paint common slots).
      for (const off of [8, 0x10, 0x18, 0x20]) {
        const prev = cpu.readU32(self + off);
        cpu.writeU32(self + off, (prev | state) >>> 0);
      }
      return 0;
    },
    "msvcp140::?clear@?$basic_ios@DU?$char_traits@D@std@@@std@@QEAAXH_N@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const state = arg(cpu, 1) | 0;
      for (const off of [8, 0x10, 0x18, 0x20]) cpu.writeU32(self + off, state >>> 0);
      return 0;
    },
    "msvcp140::?_osfx@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAXXZ": () => 0,
    "msvcp140::?uncaught_exceptions@std@@YAHXZ": () => 0,
    "msvcp140::??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@P6AAEAV01@AEAV01@@Z@Z": (cpu) => arg(cpu, 0),
    "msvcp140::??6?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@H@Z": (cpu) => {
      const self = arg(cpu, 0);
      runner.writeConsole(String(arg(cpu, 1) | 0));
      return self;
    },
    "msvcp140::?flush@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@XZ": (cpu) => arg(cpu, 0),
    "msvcp140::?put@?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@D@Z": (cpu) => {
      const self = arg(cpu, 0);
      runner.writeConsole(String.fromCharCode(arg(cpu, 1) & 0xff));
      return self;
    },
    "msvcp140::?widen@?$basic_ios@DU?$char_traits@D@std@@@std@@QEBADD@Z": (cpu) => arg(cpu, 1) & 0xff,
    "msvcp140::?sgetc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      const fileCh = crtPeekChar();
      if (fileCh !== null) return fileCh;
      if (file) return -1; // file EOF — never steal console stdin
      const ch = runner.peekStdin();
      if (ch === null) return runner.blockStdin() ? "yield" : -1;
      return ch;
    },
    "msvcp140::?sbumpc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      const fileCh = crtReadChar();
      if (fileCh !== null) return fileCh;
      if (file) return -1;
      const ch = runner.readStdin();
      if (ch === null) return runner.blockStdin() ? "yield" : -1;
      return ch;
    },
    "msvcp140::?uflow@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHXZ": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      const fileCh = crtReadChar();
      if (fileCh !== null) return fileCh;
      if (file) return -1;
      const ch = runner.readStdin();
      if (ch === null) return runner.blockStdin() ? "yield" : -1;
      return ch;
    },
    "msvcp140::?snextc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@QEAAHXZ": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      if (crtPeekChar() !== null) {
        crtReadChar();
        const next = crtPeekChar();
        return next === null ? -1 : next;
      }
      if (file) return -1;
      if (runner.peekStdin() === null) return runner.blockStdin() ? "yield" : -1;
      runner.readStdin();
      const next = runner.peekStdin();
      if (next === null) return runner.blockStdin() ? "yield" : -1;
      return next;
    },
    "msvcp140::?xsgetn@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JPEAD_J@Z": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      const buf = arg(cpu, 1);
      const count = Number(arg(cpu, 2));
      if (count <= 0) return 0;
      let n = 0;
      while (n < count) {
        const fileCh = crtReadChar();
        if (fileCh !== null) {
          cpu.writeU8(Number(buf) + n, fileCh);
          n++;
          continue;
        }
        break;
      }
      if (n || file) return n;
      if (runner.peekStdin() === null) return runner.blockStdin() ? "yield" : 0;
      while (n < count) {
        const ch = runner.readStdin();
        if (ch === null) break;
        cpu.writeU8(Number(buf) + n, ch);
        n++;
      }
      return n;
    },
    "msvcp140::?showmanyc@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAA_JXZ": (cpu) => {
      const file = bindActiveFile(arg(cpu, 0));
      if (file) return Math.max(0, file.data.length - file.pos);
      if (activeCrtRead) return Math.max(0, activeCrtRead.data.length - activeCrtRead.pos);
      return runner.stdinBuf.length;
    },
    "msvcp140::?_ipfx@?$basic_istream@DU?$char_traits@D@std@@@std@@QEAA_N_N@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const noskip = (arg(cpu, 1) | 0) !== 0;
      const sb = iosStreambuf.get(self);
      const file = sb ? bindActiveFile(sb) : null;
      const isFileStream = !!file;
      const peek = () => {
        const f = crtPeekChar();
        if (f !== null) return f;
        if (isFileStream) return null;
        return runner.peekStdin();
      };
      const take = () => {
        if (crtPeekChar() !== null) return crtReadChar();
        if (isFileStream) return null;
        return runner.readStdin();
      };
      if (peek() === null) {
        if (isFileStream) {
          markIosEofFail(cpu, self);
          // Keep sbufFiles mapping until fclose/destructor — just report fail.
          return 0;
        }
        if (runner.blockStdin()) return "yield";
        return 0;
      }
      if (!noskip) {
        for (;;) {
          const ch = peek();
          if (ch === null) {
            if (isFileStream) {
              markIosEofFail(cpu, self);
              return 0;
            }
            return runner.blockStdin() ? "yield" : 0;
          }
          if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d && ch !== 0x0c) break;
          take();
        }
      }
      return 1;
    },
    "msvcp140::??5?$basic_istream@DU?$char_traits@D@std@@@std@@QEAAAEAV01@AEAH@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const outPtr = arg(cpu, 1);
      const sb = iosStreambuf.get(self);
      const file = sb ? bindActiveFile(sb) : (activeCrtRead || null);
      const peek = () => {
        const f = crtPeekChar();
        if (f !== null) return f;
        if (file) return null;
        return runner.peekStdin();
      };
      const take = () => {
        if (crtPeekChar() !== null) return crtReadChar();
        if (file) return null;
        return runner.readStdin();
      };
      if (peek() === null) {
        if (file) {
          markIosEofFail(cpu, self);
          return self;
        }
        return runner.blockStdin() ? "yield" : self;
      }
      for (;;) {
        const ch = peek();
        if (ch === null) break;
        if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) break;
        take();
      }
      let sign = 1;
      let ch = peek();
      if (ch === 0x2d || ch === 0x2b) {
        if (ch === 0x2d) sign = -1;
        take();
      }
      let val = 0;
      let digits = 0;
      for (;;) {
        ch = peek();
        if (ch === null) break;
        if (ch < 0x30 || ch > 0x39) break;
        take();
        val = val * 10 + (ch - 0x30);
        digits++;
      }
      if (outPtr && digits) cpu.writeU32(outPtr, (sign * val) | 0);
      else if (!digits) markIosEofFail(cpu, self);
      return self;
    },
    "msvcp140::?ignore@?$basic_istream@DU?$char_traits@D@std@@@std@@QEAAAEAV12@_JH@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      let count = Number(arg(cpu, 1));
      const delim = arg(cpu, 2) | 0;
      const sb = iosStreambuf.get(self);
      const file = sb ? bindActiveFile(sb) : null;
      if (!Number.isFinite(count) || count < 0) count = 0x7fffffff;
      while (count-- > 0) {
        let ch = crtPeekChar();
        if (ch !== null) {
          crtReadChar();
          if (ch === delim) break;
          continue;
        }
        if (file) {
          markIosEofFail(cpu, self);
          break;
        }
        ch = runner.peekStdin();
        if (ch === null) return runner.blockStdin() ? "yield" : self;
        runner.readStdin();
        if (ch === delim) break;
      }
      return self;
    },
    "msvcp140::?_pninc@?$basic_streambuf@du?$char_traits@d@std@@@std@@ieaapeadxz": (cpu) => {
      // Return a 1-byte scratch put slot so writers don't deref null.
      const slot = alloc(4);
      cpu.writeU8(slot, 0);
      return slot;
    },
    "msvcp140::?setbuf@?$basic_streambuf@du?$char_traits@d@std@@@std@@meapeav12@pead_j@z": (cpu) =>
      arg(cpu, 0),
    "msvcp140::?imbue@?$basic_streambuf@du?$char_traits@d@std@@@std@@meaaxaebvlocale@2@@z": () => 0,
    "msvcp140::?getloc@ios_base@std@@qeba?avlocale@2@xz": () => dummyLocale,
    "msvcp140::?getloc@?$basic_streambuf@du?$char_traits@d@std@@@std@@qeba?avlocale@2@xz": () =>
      dummyLocale,
    "msvcp140::?_getcat@?$ctype@d@std@@sa_kpeapebvfacet@locale@2@pebv42@@z": (cpu) => {
      const ppf = Number(arg(cpu, 0));
      if (ppf) writePtr(cpu, ppf, dummyFacet);
      return 2; // ctype category bit
    },
    "msvcp140::?_getcat@?$codecvt@ddu_mbstatet@@@std@@sa_kpeapebvfacet@locale@2@pebv42@@z": (cpu) => {
      const ppf = Number(arg(cpu, 0));
      if (ppf) writePtr(cpu, ppf, dummyFacet);
      return 4; // codecvt category bit
    },
    "msvcp140::?always_noconv@codecvt_base@std@@qeba_nxz": () => 1,
    "msvcp140::??bid@locale@std@@qeaa_kxz": () => localeIdSeq++,
    "msvcp140::?_getgloballocale@locale@std@@capeav_locimp@12@xz": () => dummyLocale,
    "msvcp140::?out@?$codecvt@ddu_mbstatet@@@std@@qebahaeau_mbstatet@@pebd1aeapebdpead3aeapead@z": (cpu) => {
      // noconv: copy input→output
      const from = Number(arg(cpu, 2));
      const fromEnd = Number(arg(cpu, 3));
      const fromNext = Number(arg(cpu, 4));
      const to = Number(arg(cpu, 5));
      const toEnd = Number(arg(cpu, 6));
      const toNext = Number(arg(cpu, 7));
      let i = 0;
      const n = Math.min(fromEnd - from, toEnd - to);
      for (; i < n; i++) cpu.writeU8(to + i, cpu.readU8(from + i));
      if (fromNext) writePtr(cpu, fromNext, from + i);
      if (toNext) writePtr(cpu, toNext, to + i);
      return 3; // noconv
    },
    "msvcp140::?in@?$codecvt@ddu_mbstatet@@@std@@qebahaeau_mbstatet@@pebd1aeapebdpead3aeapead@z": (cpu) =>
      api["msvcp140::?out@?$codecvt@ddu_mbstatet@@@std@@qebahaeau_mbstatet@@pebd1aeapebdpead3aeapead@z"](cpu),
    "msvcp140::?unshift@?$codecvt@ddu_mbstatet@@@std@@qebahaeau_mbstatet@@pead1aeapead@z": (cpu) => {
      const to = Number(arg(cpu, 2));
      const toNext = Number(arg(cpu, 4));
      if (toNext) writePtr(cpu, toNext, to);
      return 3;
    },
    "msvcp140::_xtime_get_ticks": () => Date.now() * 10000,
    "msvcp140::_query_perf_counter": (cpu) => {
      const out = Number(arg(cpu, 0));
      const t = BigInt(Math.floor(performance.now() * 1000));
      if (out) {
        cpu.writeU32(out, Number(t & 0xffffffffn));
        cpu.writeU32(out + 4, Number((t >> 32n) & 0xffffffffn));
      }
      return 1;
    },
    "msvcp140::_query_perf_frequency": (cpu) => {
      const out = Number(arg(cpu, 0));
      if (out) {
        cpu.writeU32(out, 1_000_000);
        cpu.writeU32(out + 4, 0);
      }
      return 1;
    },
    "msvcp140::_thrd_sleep": () => 0,
    "msvcp140::?_syserror_map@std@@yapebdh@z": () => 0,
    "msvcp140::?_winerror_map@std@@yahh@z": (cpu) => arg(cpu, 0),
    "msvcp140::?_xlength_error@std@@yaxpebd@z": () => "halt",
    "msvcp140::?_xout_of_range@std@@yaxpebd@z": () => "halt",
    "msvcp140::?_xinvalid_argument@std@@yaxpebd@z": () => "halt",
    "msvcp140::?_xbad_alloc@std@@yaxxz": () => "halt",
    "api-ms-win-crt-convert-l1-1-0::strtol": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const endptr = Number(arg(cpu, 1));
      let base = arg(cpu, 2) | 0;
      const m = /^\s*([+-]?)/.exec(s);
      let i = m ? m[0].length : 0;
      if (base === 0) {
        if (s[i] === "0" && (s[i + 1] === "x" || s[i + 1] === "X")) {
          base = 16;
          i += 2;
        } else if (s[i] === "0") base = 8;
        else base = 10;
      }
      let val = 0;
      const start = i;
      const digits = "0123456789abcdefghijklmnopqrstuvwxyz";
      for (; i < s.length; i++) {
        const d = digits.indexOf(s[i].toLowerCase());
        if (d < 0 || d >= base) break;
        val = val * base + d;
      }
      if (endptr) writePtr(cpu, endptr, Number(arg(cpu, 0)) + (i > start || m ? i : 0));
      const sign = m && m[1] === "-" ? -1 : 1;
      return (sign * val) | 0;
    },
    "api-ms-win-crt-string-l1-1-0::tolower": (cpu) => {
      const c = arg(cpu, 0) | 0;
      if (c >= 0x41 && c <= 0x5a) return c + 0x20;
      return c & 0xff;
    },
    // MSVC CRT: these return the UINT/int values directly (not pointers).
    "api-ms-win-crt-locale-l1-1-0::___lc_codepage_func": () => 1252,
    "msvcrt::___lc_codepage_func": () => 1252,
    "api-ms-win-crt-locale-l1-1-0::___mb_cur_max_func": () => 1,
    "msvcrt::___mb_cur_max_func": () => 1,
    "api-ms-win-crt-runtime-l1-1-0::_errno": () => {
      const p = alloc(4);
      return p;
    },
    "msvcp140::?_lock@?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAAXXZ": () => 0,
    "msvcp140::?_unlock@?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAAXXZ": () => 0,
    "msvcp140::?sync@?$basic_streambuf@DU?$char_traits@D@std@@@std@@MEAAHXZ": () => 0,
    "msvcp140::?_init@?$basic_streambuf@DU?$char_traits@D@std@@@std@@IEAAXXZ": () => 0,
    "msvcp140::??0?$basic_streambuf@DU?$char_traits@D@std@@@std@@IEAA@XZ": (cpu) => {
      const self = Number(arg(cpu, 0));
      latestStreambuf = self;
      // Do NOT memset large regions — ifstream/filebuf live on the guest stack and
      // oversized wipes destroy the /GS cookie (0xC0000409).
      return self;
    },
    "msvcp140::??0?$basic_ios@DU?$char_traits@D@std@@@std@@IEAA@XZ": (cpu) => {
      const self = Number(arg(cpu, 0));
      // Clear only ios state bits; leave the rest of the stack frame alone.
      for (const off of [8, 0x10, 0x18, 0x20]) cpu.writeU32(self + off, 0);
      return self;
    },
    "msvcp140::??0?$basic_istream@DU?$char_traits@D@std@@@std@@QEAA@PEAV?$basic_streambuf@DU?$char_traits@D@std@@@1@_N@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const sb = Number(arg(cpu, 1));
      for (const off of [8, 0x10, 0x18, 0x20]) cpu.writeU32(self + off, 0);
      bindStreamBuf(self, sb || latestStreambuf);
      return self;
    },
    "msvcp140::??0?$basic_ostream@DU?$char_traits@D@std@@@std@@QEAA@PEAV?$basic_streambuf@DU?$char_traits@D@std@@@1@_N@Z": (cpu) => {
      const self = Number(arg(cpu, 0));
      const sb = Number(arg(cpu, 1));
      for (const off of [8, 0x10, 0x18, 0x20]) cpu.writeU32(self + off, 0);
      bindStreamBuf(self, sb || latestStreambuf);
      return self;
    },
    "msvcp140::??1?$basic_istream@DU?$char_traits@D@std@@@std@@UEAA@XZ": () => 0,
    "msvcp140::??1?$basic_ostream@DU?$char_traits@D@std@@@std@@UEAA@XZ": () => 0,
    "msvcp140::??1?$basic_ios@DU?$char_traits@D@std@@@std@@UEAA@XZ": () => 0,
    "msvcp140::??1?$basic_streambuf@DU?$char_traits@D@std@@@std@@UEAA@XZ": () => 0,
    "msvcp140::??0_lockit@std@@QEAA@H@Z": () => 0,
    "msvcp140::??1_lockit@std@@QEAA@XZ": () => 0,
    "msvcp140::?_fiopen@std@@yapeau_iobuf@@pebdhh@z": (cpu) => {
      const path = readCString(cpu, arg(cpu, 0));
      const mode = arg(cpu, 1) | 0;
      const writing = !!(mode & 0x02) || !!(mode & 0x08) || !!(mode & 0x10);
      const fp = openCrtFile(path, writing);
      if (!fp) {
        runner.writeConsole(`[Fiopen fail: ${path}]\n`);
        return 0;
      }
      const f = crtFiles.get(Number(fp));
      if (f && !writing) {
        activeCrtRead = f;
        if (latestStreambuf) sbufFiles.set(latestStreambuf, f);
      }
      runner.writeConsole(`[Fiopen: ${path}]\n`);
      return fp;
    },
    "api-ms-win-crt-stdio-l1-1-0::_get_stream_buffer_pointers": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const baseOut = Number(arg(cpu, 1));
      const ptrOut = Number(arg(cpu, 2));
      const cntOut = Number(arg(cpu, 3));
      const f = crtFiles.get(fp);
      if (!f) return 22; // EINVAL
      syncCrtBufferPtrs(f);
      if (baseOut) writePtr(cpu, baseOut, f.baseSlot);
      if (ptrOut) writePtr(cpu, ptrOut, f.ptrSlot);
      if (cntOut) writePtr(cpu, cntOut, f.cntSlot);
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::ungetc": (cpu) => {
      const ch = arg(cpu, 0) & 0xff;
      const fp = Number(arg(cpu, 1));
      const f = crtFiles.get(fp) || activeCrtRead;
      if (!f || f.pos <= 0) return -1;
      f.pos--;
      f.data[f.pos] = ch;
      syncCrtBufferPtrs(f);
      return ch;
    },
    "api-ms-win-crt-stdio-l1-1-0::fclose": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const f = crtFiles.get(fp);
      if (!f) return 0;
      if (f.writing && fs) fs.seed(f.path, f.data);
      if (activeCrtRead === f) activeCrtRead = null;
      for (const [sb, file] of sbufFiles) {
        if (file === f) sbufFiles.delete(sb);
      }
      crtFiles.delete(fp);
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::fgetc": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const f = crtFiles.get(fp);
      if (f) {
        syncCrtFileFromGuest(f);
        if (f.pos >= f.data.length) return -1;
        const ch = f.data[f.pos++];
        syncCrtBufferPtrs(f);
        return ch;
      }
      const fileCh = crtReadChar();
      if (fileCh !== null) return fileCh;
      const ch = runner.readStdin();
      if (ch === null) return runner.blockStdin() ? "yield" : -1;
      return ch;
    },
    "api-ms-win-crt-stdio-l1-1-0::fread": (cpu) => {
      const buf = arg(cpu, 0);
      const size = arg(cpu, 1) >>> 0;
      const count = arg(cpu, 2) >>> 0;
      const fp = Number(arg(cpu, 3));
      const total = size * count;
      if (!total) return 0;
      const f = crtFiles.get(fp);
      if (f) {
        syncCrtFileFromGuest(f);
        let n = 0;
        while (n < total && f.pos < f.data.length) {
          cpu.writeU8(Number(buf) + n, f.data[f.pos++]);
          n++;
        }
        syncCrtBufferPtrs(f);
        return size ? Math.floor(n / size) : 0;
      }
      if (runner.peekStdin() === null) return runner.blockStdin() ? "yield" : 0;
      let n = 0;
      while (n < total) {
        const ch = runner.readStdin();
        if (ch === null) break;
        cpu.writeU8(Number(buf) + n, ch);
        n++;
      }
      return size ? Math.floor(n / size) : 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::fwrite": (cpu) => {
      const buf = arg(cpu, 0);
      const size = arg(cpu, 1) >>> 0;
      const count = arg(cpu, 2) >>> 0;
      const fp = Number(arg(cpu, 3));
      // Guard overflow: size*count can exceed 2^32 with corrupted args.
      const total = Math.min(Math.max(0, size) * Math.max(0, count), 64 * 1024 * 1024);
      const f = crtFiles.get(fp);
      if (!f) {
        runner.writeConsole(decodeLatin1Range(cpu, buf, Math.min(total, 65536)));
        return count;
      }
      const need = f.pos + total;
      if (need > f.data.length) {
        if (need > 256 * 1024 * 1024) return 0;
        const bigger = new Uint8Array(need);
        bigger.set(f.data);
        f.data = bigger;
      }
      for (let i = 0; i < total; i++) f.data[f.pos++] = cpu.readU8(Number(buf) + i);
      f.writing = true;
      syncCrtBufferPtrs(f);
      return count;
    },
    "api-ms-win-crt-stdio-l1-1-0::_fseeki64": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const off = Number(arg(cpu, 1));
      const whence = arg(cpu, 2) | 0;
      const f = crtFiles.get(fp);
      if (!f) return -1;
      let pos = f.pos;
      if (whence === 0) pos = off;
      else if (whence === 1) pos = f.pos + off;
      else if (whence === 2) pos = f.data.length + off;
      f.pos = Math.max(0, pos);
      syncCrtBufferPtrs(f);
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::fgetpos": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const out = arg(cpu, 1);
      const f = crtFiles.get(fp);
      if (!f || !out) return -1;
      syncCrtFileFromGuest(f);
      cpu.writeU32(out, f.pos >>> 0);
      cpu.writeU32(out + 4, 0);
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::fsetpos": (cpu) => {
      const fp = Number(arg(cpu, 0));
      const posPtr = arg(cpu, 1);
      const f = crtFiles.get(fp);
      if (!f || !posPtr) return -1;
      f.pos = cpu.readU32(posPtr) >>> 0;
      syncCrtBufferPtrs(f);
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::fflush": () => 0,
    "api-ms-win-crt-stdio-l1-1-0::fputc": (cpu) => {
      const ch = arg(cpu, 0) & 0xff;
      const fp = Number(arg(cpu, 1));
      const f = crtFiles.get(fp);
      if (!f) {
        runner.writeConsole(String.fromCharCode(ch));
        return ch;
      }
      if (f.pos >= f.data.length) {
        const bigger = new Uint8Array(f.pos + 1);
        bigger.set(f.data);
        f.data = bigger;
      }
      f.data[f.pos++] = ch;
      f.writing = true;
      syncCrtBufferPtrs(f);
      return ch;
    },
    "api-ms-win-crt-filesystem-l1-1-0::_lock_file": () => 0,
    "api-ms-win-crt-filesystem-l1-1-0::_unlock_file": () => 0,

    "kernel32::createfilemappinga": (cpu) => createFileMappingImpl(cpu, false),
    "kernel32::createfilemappingw": (cpu) => createFileMappingImpl(cpu, true),
    "kernel32::openfilemappinga": (cpu) => {
      const name = readCString(cpu, arg(cpu, 2));
      if (name && namedMappings.has(name)) {
        setLastError(0);
        return ret(3, namedMappings.get(name));
      }
      setLastError(2); // ERROR_FILE_NOT_FOUND
      return ret(3, 0);
    },
    "kernel32::openfilemappingw": (cpu) => {
      const name = readWString(cpu, arg(cpu, 2));
      if (name && namedMappings.has(name)) {
        setLastError(0);
        return ret(3, namedMappings.get(name));
      }
      setLastError(2);
      return ret(3, 0);
    },
    "kernel32::mapviewoffile": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const offHigh = arg(cpu, 2) >>> 0;
      const offLow = arg(cpu, 3) >>> 0;
      const bytes = arg(cpu, 4) >>> 0;
      const m = fileMappings.get(h);
      if (!m) {
        setLastError(6); // ERROR_INVALID_HANDLE
        return ret(5, 0);
      }
      const off = ((offHigh * 0x100000000) + offLow) >>> 0;
      if (off >= m.size) {
        setLastError(87);
        return ret(5, 0);
      }
      void bytes;
      setLastError(0);
      return ret(5, (m.addr + off) >>> 0);
    },
    "kernel32::mapviewoffileex": (cpu) => {
      // Ignore preferred base; same as MapViewOfFile
      const h = arg(cpu, 0) >>> 0;
      const offHigh = arg(cpu, 2) >>> 0;
      const offLow = arg(cpu, 3) >>> 0;
      const m = fileMappings.get(h);
      if (!m) {
        setLastError(6);
        return ret(6, 0);
      }
      const off = ((offHigh * 0x100000000) + offLow) >>> 0;
      setLastError(0);
      return ret(6, (m.addr + off) >>> 0);
    },
    "kernel32::unmapviewoffile": () => ret(1, 1),
    "kernel32::virtualalloc": (cpu) => {
      // LPVOID VirtualAlloc(lpAddress, dwSize, flAllocationType, flProtect)
      const hint = Number(arg(cpu, 0));
      const size = Number(arg(cpu, 1)) >>> 0;
      const type = arg(cpu, 2) >>> 0;
      // Drivers/ANGLE probe max commit by doubling until VirtualAlloc fails.
      // Honour that: refuse huge commits so they settle on a sane size.
      const MAX_COMMIT = 256 * 1024 * 1024;
      if (!size || size > MAX_COMMIT) {
        setLastError(8); // ERROR_NOT_ENOUGH_MEMORY
        return ret(4, 0);
      }
      const commit = !!(type & 0x1000) || type === 0;
      try {
        const addr = alloc(Math.max(size, 0x1000));
        if (commit && typeof cpu.fillBytes === "function") cpu.fillBytes(addr, 0, size);
        else if (commit) for (let i = 0; i < size; i++) cpu.writeU8(Number(addr) + i, 0);
        setLastError(0);
        void hint;
        return ret(4, addr);
      } catch (e) {
        setLastError(8);
        return ret(4, 0);
      }
    },
    "kernel32::virtualfree": (cpu) => ret(3, 1),
    "kernel32::virtualprotect": (cpu) => {
      const out = arg(cpu, 3);
      if (out) cpu.writeU32(out, 0x40);
      return ret(4, 1);
    },
    "kernel32::virtualquery": (cpu) => {
      // SIZE_T VirtualQuery(lpAddress, lpBuffer, dwLength)
      const addr = Number(arg(cpu, 0));
      const buf = Number(arg(cpu, 1));
      const len = arg(cpu, 2) >>> 0;
      if (!buf || len < 48) return ret(3, 0);
      // MEMORY_BASIC_INFORMATION (x64)
      const base = addr & ~0xffff;
      writePtr(cpu, buf, base);
      writePtr(cpu, buf + 8, base);
      cpu.writeU32(buf + 16, 0x40); // PAGE_EXECUTE_READWRITE
      writePtr(cpu, buf + 24, 0x10000);
      cpu.writeU32(buf + 32, 0x1000); // MEM_COMMIT
      cpu.writeU32(buf + 36, 0x40);
      cpu.writeU32(buf + 40, 0x20000); // MEM_PRIVATE
      return ret(3, Math.min(len, 48));
    },
    "kernel32::getprocessheap": () => ret(0, 0x2a00),
    "kernel32::heapcreate": () => ret(3, 0x2a01),
    "kernel32::heapdestroy": () => ret(1, 1),
    "kernel32::heapalloc": (cpu) => {
      // LPVOID HeapAlloc(hHeap, dwFlags, dwBytes)
      const flags = arg(cpu, 1) >>> 0;
      const size = Math.max(1, Number(arg(cpu, 2)) >>> 0);
      const addr = alloc(size);
      if (flags & 0x8) {
        if (typeof cpu.fillBytes === "function") cpu.fillBytes(addr, 0, size);
        else for (let i = 0; i < size; i++) cpu.writeU8(Number(addr) + i, 0);
      }
      return ret(3, addr);
    },
    "kernel32::heaprealloc": (cpu) => {
      const flags = arg(cpu, 1) >>> 0;
      const old = Number(arg(cpu, 2));
      const size = Math.max(1, Number(arg(cpu, 3)) >>> 0);
      const addr = Number(reallocWithCopy(cpu, old, size));
      if (!old && flags & 0x8) {
        for (let i = 0; i < size; i++) cpu.writeU8(addr + i, 0);
      }
      return ret(4, addr);
    },
    "kernel32::heapfree": () => ret(3, 1),
    "kernel32::heapsize": (cpu) => {
      // SIZE_T HeapSize(hHeap, dwFlags, lpMem) — unknown exact size; return a plausible block size
      void arg(cpu, 0); void arg(cpu, 1); void arg(cpu, 2);
      return ret(3, 0x1000);
    },
    "kernel32::globalalloc": (cpu) => {
      const size = Math.max(1, Number(arg(cpu, 1)) >>> 0);
      const addr = alloc(size);
      for (let i = 0; i < size; i++) cpu.writeU8(Number(addr) + i, 0);
      return ret(2, addr);
    },
    "kernel32::globallock": (cpu) => ret(1, Number(arg(cpu, 0))),
    "kernel32::globalunlock": () => ret(1, 1),
    "kernel32::globalfree": () => ret(1, 0),
    "kernel32::globalsize": () => ret(1, 0),
    "kernel32::globalmemorystatusex": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (!p) return ret(1, 0);
      // MEMORYSTATUSEX — report a large fake physical memory set
      cpu.writeU32(p + 0, 64); // dwLength
      cpu.writeU32(p + 4, 20); // dwMemoryLoad
      if (pe64) {
        cpu.writeU64(p + 8, 16 * 1024 * 1024 * 1024); // ullTotalPhys
        cpu.writeU64(p + 16, 8 * 1024 * 1024 * 1024);
        cpu.writeU64(p + 24, 32 * 1024 * 1024 * 1024);
        cpu.writeU64(p + 32, 16 * 1024 * 1024 * 1024);
        cpu.writeU64(p + 40, 16 * 1024 * 1024 * 1024);
        cpu.writeU64(p + 48, 8 * 1024 * 1024 * 1024);
      }
      return ret(1, 1);
    },
    "kernel32::loadlibrarya": (cpu) => {
      const name = readCString(cpu, arg(cpu, 0));
      return loadGpuOrModule(name, false);
    },
    "kernel32::loadlibraryw": (cpu) => {
      const name = readWString(cpu, arg(cpu, 0));
      return loadGpuOrModule(name, true);
    },
    "kernel32::loadlibraryexw": (cpu) => api["kernel32::loadlibraryw"](cpu),
    "kernel32::getmodulehandlew": (cpu) => {
      const ptr = arg(cpu, 0);
      if (!ptr) return runner.modules[runner.entryIndex].base;
      return runner.findModule(readWString(cpu, ptr))?.base || 0;
    },
    "kernel32::getsysteminfo": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (!p) return 0;
      // SYSTEM_INFO (x64): zero then fill fields Godot actually reads.
      for (let i = 0; i < 48; i++) cpu.writeU8(p + i, 0);
      cpu.writeU16(p + 0, 9); // PROCESSOR_ARCHITECTURE_AMD64
      cpu.writeU32(p + 4, 0x1000); // dwPageSize
      if (pe64) {
        cpu.writeU64(p + 8, 0x10000); // lpMinimumApplicationAddress
        cpu.writeU64(p + 16, 0x7fffffffffff); // lpMaximumApplicationAddress
        cpu.writeU64(p + 24, 0xff); // dwActiveProcessorMask
        cpu.writeU32(p + 32, 1); // dwNumberOfProcessors
        cpu.writeU32(p + 36, 8664); // PROCESSOR_AMD_X8664
        cpu.writeU32(p + 40, 0x10000); // dwAllocationGranularity
        cpu.writeU16(p + 44, 6); // wProcessorLevel
        cpu.writeU16(p + 46, 0x3f01); // wProcessorRevision
      } else {
        cpu.writeU32(p + 8, 0x10000);
        cpu.writeU32(p + 12, 0x7ffe0000);
        cpu.writeU32(p + 16, 0xf);
        cpu.writeU32(p + 20, 4);
        cpu.writeU32(p + 24, 586);
        cpu.writeU32(p + 28, 0x10000);
      }
      return 0;
    },
    "kernel32::getnativesysteminfo": (cpu) => api["kernel32::getsysteminfo"](cpu),
    "kernel32::isprocessorfeaturepresent": (cpu) => {
      const f = arg(cpu, 0) >>> 0;
      // 0 = PF_FLOATING_POINT_PRECISION_ERRATA → must be FALSE
      // 23 = PF_RDWRFSGSBASE_AVAILABLE — claiming this makes UCET/CFG code use
      //     wrfsbase/rdfsbase which we don't emulate → __fastfail.
      if (f === 0 || f === 23) return 0;
      // Explicit SSE family (Godot 4 x64 checks PF_SSE4_2 = 38 and/or CPUID).
      // 6 XMM/SSE, 10 SSE2, 13 SSE3, 37 SSE4.1, 38 SSE4.2
      if (
        f === 6 ||
        f === 7 ||
        f === 8 ||
        f === 9 ||
        f === 10 ||
        f === 12 ||
        f === 13 ||
        f === 37 ||
        f === 38
      ) {
        return 1;
      }
      if (f > 0 && f <= 40) return 1;
      return 0;
    },
    "kernel32::getfileattributesexw": (cpu) => {
      const path = readWString(cpu, arg(cpu, 0));
      const info = arg(cpu, 2);
      if (!fs) { setLastError(2); return 0; }
      const attr = fs.getAttributes(path);
      if (!attr) {
        setLastError(2);
        runner.writeConsole(`[GetFileAttributesExW miss: ${path}]\n`);
        return 0;
      }
      if (info) {
        cpu.writeU32(info, attr.attrs);
        for (let i = 4; i < 28; i += 4) cpu.writeU32(info + i, 0);
        cpu.writeU32(info + 28, attr.sizeHigh);
        cpu.writeU32(info + 32, attr.sizeLow);
      }
      setLastError(0);
      runner.writeConsole(`[GetFileAttributesExW ok: ${path}]\n`);
      return 1;
    },
    "kernel32::getfileattributesw": (cpu) => {
      const path = readWString(cpu, arg(cpu, 0));
      if (!fs) { setLastError(2); return 0xffffffff; }
      const attr = fs.getAttributes(path);
      if (!attr) {
        setLastError(2);
        return 0xffffffff;
      }
      setLastError(0);
      return attr.attrs;
    },
    "kernel32::getfileattributesexa": (cpu) => {
      const path = readCString(cpu, arg(cpu, 0));
      const info = arg(cpu, 2);
      if (!fs) { setLastError(2); return 0; }
      const attr = fs.getAttributes(path);
      if (!attr) { setLastError(2); return 0; }
      if (info) {
        cpu.writeU32(info, attr.attrs);
        for (let i = 4; i < 28; i += 4) cpu.writeU32(info + i, 0);
        cpu.writeU32(info + 28, attr.sizeHigh);
        cpu.writeU32(info + 32, attr.sizeLow);
      }
      setLastError(0);
      return 1;
    },
    "kernel32::getfileattributesa": (cpu) => {
      const path = readCString(cpu, arg(cpu, 0));
      if (!fs) { setLastError(2); return 0xffffffff; }
      const attr = fs.getAttributes(path);
      if (!attr) { setLastError(2); return 0xffffffff; }
      setLastError(0);
      return attr.attrs;
    },
    // multibytetowidechar / widechartomultibyte defined once below (safe capped).
    "kernel32::initializeslisthead": () => 0,
    "kernel32::rtlcapturecontext": () => 0,
    "kernel32::rtllookupfunctionentry": () => 0,
    "kernel32::unhandledexceptionfilter": () => 1,
    "kernel32::terminateprocess": (cpu) => {
      const code = arg(cpu, 1) >>> 0;
      // Fail-fast / GS / invalid-parameter — common under imperfect emulation.
      if (
        code === 0xc0000409 || // STATUS_STACK_BUFFER_OVERRUN
        code === 0xc0000417 || // STATUS_INVALID_CRUNTIME_PARAMETER
        code === 0xc0000005 ||
        code === 0xc000001d
      ) {
        runner.writeConsole(
          `[TerminateProcess 0x${code.toString(16)} ignored — continuing] steps=${cpu.steps}\n`
        );
        // __report_gsfailure is noreturn. Simulate its `leave; ret` so we resume
        // the caller of the security cookie check instead of re-entering a dead frame.
        if (sync.current) {
          sync.current.status = "runnable";
          throw new ThreadPark("yield");
        }
        const ebp = cpu.ebp >>> 0;
        const savedEbp = cpu.readU32(ebp) >>> 0;
        const retAddr = cpu.readU32(ebp + 4) >>> 0;
        return {
          jump: retAddr,
          stdcall: 2,
          value: 1,
          esp: (ebp + 8) >>> 0,
          ebp: savedEbp,
        };
      }
      runner.writeConsole(`\n[TerminateProcess code=0x${code.toString(16)}]\n`);
      return "halt";
    },
    "kernel32::arefileapisansi": () => 1,
    "api-ms-win-crt-stdio-l1-1-0::_set_fmode": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_get_initial_narrow_environment": () => mem.environAddr,
    "vcruntime140::memcpy": (cpu) => api["api-ms-win-crt-private-l1-1-0::memcpy"](cpu),
    "vcruntime140::memmove": (cpu) => api["api-ms-win-crt-private-l1-1-0::memmove"](cpu),
    "vcruntime140::memchr": (cpu) => {
      const ptr = Number(arg(cpu, 0));
      const ch = arg(cpu, 1) & 0xff;
      const n = Number(arg(cpu, 2));
      if (!ptr || n <= 0) return 0;
      for (let i = 0; i < n; i++) {
        if (cpu.readU8(ptr + i) === ch) return ptr + i;
      }
      return 0;
    },
    "vcruntime140::memcmp": (cpu) => {
      const a = Number(arg(cpu, 0));
      const b = Number(arg(cpu, 1));
      const n = Number(arg(cpu, 2));
      for (let i = 0; i < n; i++) {
        const d = cpu.readU8(a + i) - cpu.readU8(b + i);
        if (d) return d < 0 ? -1 : 1;
      }
      return 0;
    },
    "vcruntime140::memset": (cpu) => {
      const dst = arg(cpu, 0);
      const val = arg(cpu, 1) & 0xff;
      const n = arg(cpu, 2) >>> 0;
      if (typeof cpu.fillBytes === "function") cpu.fillBytes(dst, val, n);
      else for (let i = 0; i < n; i++) cpu.writeU8(Number(dst) + i, val);
      return dst;
    },
    "kernel32::getprocaddress": (cpu) => {
      const mod = arg(cpu, 0);
      const namePtr = arg(cpu, 1);
      if (namePtr < 0x10000) {
        return runner.getProcAddress(mod, namePtr >>> 0) || 0;
      }
      const name = readCString(cpu, namePtr);
      const fromMod = runner.getProcAddress(mod, name);
      if (fromMod) return fromMod;
      // Extension / delayed GL procs often queried against opengl32
      if (runner._glStubs) return runner._glStubs.resolveProc(name) || 0;
      return 0;
    },
    "kernel32::getmodulehandlea": (cpu) => {
      const ptr = arg(cpu, 0);
      if (!ptr) return runner.modules[runner.entryIndex].base;
      const name = readCString(cpu, ptr);
      const mod = runner.findModule(name) || runner.ensureSystemModule(name);
      return mod ? mod.base : 0;
    },
    "kernel32::getmodulehandlew": (cpu) => {
      const ptr = arg(cpu, 0);
      if (!ptr) return runner.modules[runner.entryIndex].base;
      const name = readWString(cpu, ptr);
      const mod = runner.findModule(name) || runner.ensureSystemModule(name);
      return mod ? mod.base : 0;
    },
    "kernel32::setthreaddescription": () => 0, // HRESULT S_OK
    "kernel32::getthreaddescription": () => 0x80004001, // E_NOTIMPL
    "kernel32::freelibrary": () => 1,
    "kernel32::setunhandledexceptionfilter": () => ret(1, 0),
    "kernel32::isdebuggerpresent": () => ret(0, 0),
    "kernel32::getlasterror": () => ret(0, lastError || (fs ? fs.lastError : 0)),
    "kernel32::setlasterror": (cpu) => {
      setLastError(arg(cpu, 0));
      return ret(1, 0);
    },
    "kernel32::raiseexception": (cpu) => dispatchRaiseException(cpu),
    "kernel32::rtlunwind": (cpu) => dispatchRtlUnwind(cpu),
    "kernel32::getlocaleinfoa": (cpu) => localeInfoA(cpu),
    "kernel32::getlocaleinfow": (cpu) => localeInfoW(cpu),
    "kernel32::isvalidlocale": (cpu) => {
      void arg(cpu, 0); void arg(cpu, 1);
      return ret(2, 1);
    },
    "kernel32::enumsystemlocalesa": (cpu) => {
      const cb = Number(arg(cpu, 0));
      if (cb) {
        if (!mem.localeEnumBuf) {
          mem.localeEnumBuf = alloc(16);
          const s = "00000409";
          for (let i = 0; i < s.length; i++) cpu.writeU8(mem.localeEnumBuf + i, s.charCodeAt(i));
          cpu.writeU8(mem.localeEnumBuf + s.length, 0);
        }
        // stdcall EnumLocalesProc(LPSTR) — push arg, then callEmulated's retMark
        cpu.push32(mem.localeEnumBuf >>> 0);
        runner.callEmulated(cb, 100000);
      }
      return ret(2, 1);
    },
    "kernel32::lcmapstringa": (cpu) => lcMapStringA(cpu),
    "kernel32::lcmapstringw": (cpu) => lcMapStringW(cpu),
    "mscoree::corexitprocess": (cpu) => {
      // CRT probes this via GetProcAddress before ExitProcess; no-op.
      void arg(cpu, 0);
      return ret(1, 0);
    },
    "kernel32::sleep": () => 0,
    "kernel32::tlsgetvalue": () => 0,
    "kernel32::tlsalloc": () => 1,
    "kernel32::initializecriticalsection": () => 1,
    "kernel32::initializecriticalsectionex": () => 1,
    "kernel32::entercriticalsection": () => 0,
    "kernel32::leavecriticalsection": () => 0,
    "kernel32::deletecriticalsection": () => 0,
    "kernel32::querypeformancecounter": (cpu) => {
      const p = Number(arg(cpu, 0));
      const now = BigInt(Math.floor((typeof performance !== "undefined" ? performance.now() : Date.now()) * 10000));
      if (p) {
        cpu.writeU32(p, Number(now & 0xffffffffn));
        cpu.writeU32(p + 4, Number((now >> 32n) & 0xffffffffn));
      }
      return 1;
    },
    "kernel32::querypeformancefrequency": (cpu) => {
      const p = Number(arg(cpu, 0));
      // 10 MHz tick matching the counter scale above
      if (p) {
        cpu.writeU32(p, 10_000_000);
        cpu.writeU32(p + 4, 0);
      }
      return 1;
    },
    "kernel32::getcurrentprocess": () => 0xffffffff,
    "kernel32::getcurrentprocessid": () => 1,
    "kernel32::getcurrentthreadid": () => 1,
    "kernel32::getsystemtimeasfiletime": () => 0,
    "kernel32::getstartupinfow": (cpu) => {
      const p = Number(arg(cpu, 0));
      for (let i = 0; i < (pe64 ? 104 : 68); i++) cpu.writeU8(p + i, cpu.readU8(mem.startupInfo + i));
      return 0;
    },
    "kernel32::getstartupinfoa": (cpu) => api["kernel32::getstartupinfow"](cpu),
    "kernel32::getcommandlinea": () => mem.cmdline,
    "kernel32::getcommandlinew": () => mem.cmdlineW,
    "kernel32::localfree": () => 0,
    "kernel32::localalloc": (cpu) => alloc(Math.max(1, arg(cpu, 1) >>> 0)),
    "kernel32::getcurrentdirectoryw": (cpu) => {
      const n = arg(cpu, 0) >>> 0;
      const buf = Number(arg(cpu, 1));
      const path = mem.cwdW || "C:\\Godot";
      if (!buf || n === 0) return ret(2, path.length + 1);
      if (n < path.length + 1) return ret(2, path.length + 1);
      for (let i = 0; i < path.length; i++) cpu.writeU16(buf + i * 2, path.charCodeAt(i));
      cpu.writeU16(buf + path.length * 2, 0);
      return ret(2, path.length);
    },
    "kernel32::getcurrentdirectorya": (cpu) => {
      const n = arg(cpu, 0) >>> 0;
      const buf = Number(arg(cpu, 1));
      const path = mem.cwdW || "C:\\Godot";
      if (!buf || n === 0) return ret(2, path.length + 1);
      if (n < path.length + 1) return ret(2, path.length + 1);
      for (let i = 0; i < path.length; i++) cpu.writeU8(buf + i, path.charCodeAt(i) & 0xff);
      cpu.writeU8(buf + path.length, 0);
      return ret(2, path.length);
    },
    "kernel32::setcurrentdirectoryw": (cpu) => {
      const path = readWString(cpu, arg(cpu, 0));
      if (path) mem.cwdW = path;
      return ret(1, 1);
    },
    "kernel32::setcurrentdirectorya": (cpu) => {
      const path = readCString(cpu, arg(cpu, 0));
      if (path) mem.cwdW = path;
      return ret(1, 1);
    },
    "kernel32::getlongpathnamew": (cpu) => {
      const src = readWString(cpu, arg(cpu, 0));
      const dst = Number(arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      if (!dst || n === 0) return ret(3, src.length + 1);
      if (n < src.length + 1) return ret(3, src.length + 1);
      for (let i = 0; i < src.length; i++) cpu.writeU16(dst + i * 2, src.charCodeAt(i));
      cpu.writeU16(dst + src.length * 2, 0);
      return ret(3, src.length);
    },
    "kernel32::getfullpathnamew": (cpu) => {
      // DWORD GetFullPathNameW(LPCWSTR, DWORD, LPWSTR, LPWSTR*)
      const src = readWString(cpu, arg(cpu, 0)) || ".";
      const n = arg(cpu, 1) >>> 0;
      const dst = Number(arg(cpu, 2));
      let full = src;
      if (!/^[A-Za-z]:[\\/]/.test(full) && !full.startsWith("\\\\")) {
        full = `${mem.cwdW || "C:\\Godot"}\\${src}`.replace(/\\+/g, "\\");
      }
      if (!dst || n === 0) return ret(4, full.length + 1);
      if (n < full.length + 1) return ret(4, full.length + 1);
      for (let i = 0; i < full.length; i++) cpu.writeU16(dst + i * 2, full.charCodeAt(i));
      cpu.writeU16(dst + full.length * 2, 0);
      const filePart = Number(arg(cpu, 3));
      if (filePart) {
        const slash = Math.max(full.lastIndexOf("\\"), full.lastIndexOf("/"));
        cpu.writeU32(filePart, slash >= 0 ? dst + (slash + 1) * 2 : dst);
      }
      return ret(4, full.length);
    },
    "kernel32::getfullpathnamea": (cpu) => {
      const src = readCString(cpu, arg(cpu, 0)) || ".";
      const n = arg(cpu, 1) >>> 0;
      const dst = Number(arg(cpu, 2));
      let full = src;
      if (!/^[A-Za-z]:[\\/]/.test(full) && !full.startsWith("\\\\")) {
        full = `${mem.cwdW || "C:\\Godot"}\\${src}`.replace(/\\+/g, "\\");
      }
      if (!dst || n === 0) return ret(4, full.length + 1);
      if (n < full.length + 1) return ret(4, full.length + 1);
      for (let i = 0; i < full.length; i++) cpu.writeU8(dst + i, full.charCodeAt(i) & 0xff);
      cpu.writeU8(dst + full.length, 0);
      const filePart = Number(arg(cpu, 3));
      if (filePart) {
        const slash = Math.max(full.lastIndexOf("\\"), full.lastIndexOf("/"));
        cpu.writeU32(filePart, slash >= 0 ? dst + slash + 1 : dst);
      }
      return ret(4, full.length);
    },
    "kernel32::getmodulefilenamew": (cpu) => {
      const buf = Number(arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      const path = mem.modulePathW || "C:\\Godot\\PlantsVsZombies.exe";
      if (!buf || n === 0) return ret(3, 0);
      const copy = path.slice(0, Math.max(0, n - 1));
      for (let i = 0; i < copy.length; i++) cpu.writeU16(buf + i * 2, copy.charCodeAt(i));
      cpu.writeU16(buf + copy.length * 2, 0);
      return ret(3, copy.length);
    },
    "kernel32::getmodulefilenamea": (cpu) => {
      const buf = Number(arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      const path = mem.modulePathW || "C:\\Godot\\PlantsVsZombies.exe";
      if (!buf || n === 0) return ret(3, 0);
      const copy = path.slice(0, Math.max(0, n - 1));
      for (let i = 0; i < copy.length; i++) cpu.writeU8(buf + i, copy.charCodeAt(i) & 0xff);
      cpu.writeU8(buf + copy.length, 0);
      return ret(3, copy.length);
    },
    "kernel32::widechartomultibyte": (cpu) => {
      const wide = Number(arg(cpu, 2));
      const cchWide = arg(cpu, 3) | 0;
      const multi = Number(arg(cpu, 4));
      const cbMulti = arg(cpu, 5) | 0;
      const s = cchWide < 0 ? readWString(cpu, wide) : decodeUtf16Range(cpu, wide, cchWide);
      const enc = new TextEncoder().encode(s);
      const bytes = cchWide < 0 ? new Uint8Array(enc.length + 1) : enc;
      if (cchWide < 0) {
        bytes.set(enc);
        bytes[enc.length] = 0;
      }
      if (!multi || cbMulti === 0) return bytes.length;
      const n = Math.min(cbMulti, bytes.length);
      for (let i = 0; i < n; i++) cpu.writeU8(multi + i, bytes[i]);
      return n;
    },
    "kernel32::multibytetowidechar": (cpu) => {
      const mb = Number(arg(cpu, 2));
      const cbMb = arg(cpu, 3) | 0;
      const wide = Number(arg(cpu, 4));
      const cchWide = arg(cpu, 5) | 0;
      const s = cbMb < 0 ? readCString(cpu, mb) : decodeLatin1Range(cpu, mb, cbMb);
      const need = s.length + (cbMb < 0 ? 1 : 0);
      if (!wide || cchWide === 0) return need;
      const n = Math.min(cchWide, s.length);
      for (let i = 0; i < n; i++) cpu.writeU16(wide + i * 2, s.charCodeAt(i));
      if (cbMb < 0 && n < cchWide) cpu.writeU16(wide + n * 2, 0);
      return cbMb < 0 ? Math.min(cchWide, need) : n;
    },
    "kernel32::attachconsole": () => 1,
    "kernel32::setconsoleoutputcp": () => 1,
    "kernel32::setconsolecp": () => 1,
    "ole32::coinitializeex": () => 0, // S_OK
    "ole32::coinitialize": () => 0,
    "ole32::couninitialize": () => 0,
    "ole32::cotaskmemalloc": (cpu) => alloc(Math.max(1, Number(arg(cpu, 0)) >>> 0)),
    "ole32::cotaskmemfree": () => 0,
    "ole32::cotaskmemrealloc": (cpu) =>
      reallocWithCopy(cpu, arg(cpu, 0), Math.max(1, Number(arg(cpu, 1)) >>> 0)),
    "shell32::shgetknownfolderpath": (cpu) => {
      // HRESULT SHGetKnownFolderPath(REFKNOWNFOLDERID, DWORD, HANDLE, PWSTR*)
      const key = guidKeyFromPtr(cpu, arg(cpu, 0));
      const outPtr = Number(arg(cpu, 3));
      const path = KNOWN_FOLDERS[key] || envMap.get("USERPROFILE") || "C:\\Users\\Nexa";
      const block = alloc((path.length + 1) * 2);
      for (let i = 0; i < path.length; i++) cpu.writeU16(block + i * 2, path.charCodeAt(i));
      cpu.writeU16(block + path.length * 2, 0);
      if (outPtr) writePtr(cpu, outPtr, block);
      if (fs) fs.createDir(path);
      return 0; // S_OK
    },
    "kernel32::getenvironmentvariablew": (cpu) => {
      const name = readWString(cpu, arg(cpu, 0));
      return writeEnvValueW(cpu, name, Number(arg(cpu, 1)), arg(cpu, 2) >>> 0);
    },
    "kernel32::getenvironmentvariablea": (cpu) => {
      const name = readCString(cpu, arg(cpu, 0));
      return writeEnvValueA(cpu, name, Number(arg(cpu, 1)), arg(cpu, 2) >>> 0);
    },
    "kernel32::setenvironmentvariablew": (cpu) => {
      const name = readWString(cpu, arg(cpu, 0));
      const valPtr = arg(cpu, 1);
      if (!name) { setLastError(87); return 0; }
      if (!valPtr) envMap.delete(name);
      else envMap.set(name, readWString(cpu, valPtr));
      envStringsW = 0;
      setLastError(0);
      return 1;
    },
    "kernel32::setenvironmentvariablea": (cpu) => {
      const name = readCString(cpu, arg(cpu, 0));
      const valPtr = arg(cpu, 1);
      if (!name) { setLastError(87); return 0; }
      if (!valPtr) envMap.delete(name);
      else envMap.set(name, readCString(cpu, valPtr));
      envStringsW = 0;
      setLastError(0);
      return 1;
    },
    "kernel32::getenvironmentstringsw": (cpu) => buildEnvBlockW(cpu),
    "kernel32::getenvironmentstringsa": (cpu) => {
      let bytes = 1;
      for (const [k, v] of envMap) bytes += k.length + 1 + v.length + 1;
      const block = alloc(bytes + 4);
      let at = block;
      for (const [k, v] of envMap) {
        const s = `${k}=${v}`;
        for (let i = 0; i < s.length; i++) cpu.writeU8(at + i, s.charCodeAt(i) & 0xff);
        cpu.writeU8(at + s.length, 0);
        at += s.length + 1;
      }
      cpu.writeU8(at, 0);
      envStringsA = block;
      return block;
    },
    "kernel32::freeenvironmentstringsw": () => 1,
    "kernel32::freeenvironmentstringsa": () => 1,
    "kernel32::gettemppathw": (cpu) => {
      const n = arg(cpu, 0) >>> 0;
      const buf = Number(arg(cpu, 1));
      const path = (envMap.get("TEMP") || "C:\\Users\\Nexa\\AppData\\Local\\Temp") + "\\";
      if (!buf || n === 0) return path.length + 1;
      if (n < path.length + 1) {
        setLastError(122);
        return path.length + 1;
      }
      for (let i = 0; i < path.length; i++) cpu.writeU16(buf + i * 2, path.charCodeAt(i));
      cpu.writeU16(buf + path.length * 2, 0);
      setLastError(0);
      return path.length;
    },
    "kernel32::gettemppatha": (cpu) => {
      const n = arg(cpu, 0) >>> 0;
      const buf = Number(arg(cpu, 1));
      const path = (envMap.get("TEMP") || "C:\\Users\\Nexa\\AppData\\Local\\Temp") + "\\";
      if (!buf || n === 0) return path.length + 1;
      if (n < path.length + 1) {
        setLastError(122);
        return path.length + 1;
      }
      for (let i = 0; i < path.length; i++) cpu.writeU8(buf + i, path.charCodeAt(i) & 0xff);
      cpu.writeU8(buf + path.length, 0);
      setLastError(0);
      return path.length;
    },
    "kernel32::gettempfilenamew": (cpu) => {
      const dir = readWString(cpu, arg(cpu, 0)) || (envMap.get("TEMP") || "C:\\Temp");
      const prefix = readWString(cpu, arg(cpu, 1)) || "tmp";
      const buf = Number(arg(cpu, 3));
      const name = `${dir.replace(/[\\/]+$/, "")}\\${prefix}${((Math.random() * 0xffff) | 0).toString(16)}.tmp`;
      if (buf) {
        for (let i = 0; i < name.length; i++) cpu.writeU16(buf + i * 2, name.charCodeAt(i));
        cpu.writeU16(buf + name.length * 2, 0);
      }
      if (fs) fs.seed(name, new Uint8Array(0));
      return 1;
    },
    "kernel32::gettempfilenamea": (cpu) => {
      const dir = readCString(cpu, arg(cpu, 0)) || (envMap.get("TEMP") || "C:\\Temp");
      const prefix = readCString(cpu, arg(cpu, 1)) || "tmp";
      const buf = Number(arg(cpu, 3));
      const name = `${dir.replace(/[\\/]+$/, "")}\\${prefix}${((Math.random() * 0xffff) | 0).toString(16)}.tmp`;
      if (buf) {
        for (let i = 0; i < name.length; i++) cpu.writeU8(buf + i, name.charCodeAt(i) & 0xff);
        cpu.writeU8(buf + name.length, 0);
      }
      if (fs) fs.seed(name, new Uint8Array(0));
      return 1;
    },
    // Pseudo-handles (Windows): process = -1, thread = -2
    "kernel32::getcurrentprocess": () => 0xffffffff,
    "kernel32::getcurrentthread": () => 0xfffffffe,
    "kernel32::getcurrentprocessid": () => 0x1000,
    "kernel32::getcurrentthreadid": () => 0x1001,
    "kernel32::createeventa": (cpu) => {
      void arg(cpu, 0);
      const manual = arg(cpu, 1);
      const signaled = arg(cpu, 2);
      const handle = allocSyncHandle();
      sync.events.set(handle, { manual: !!manual, signaled: !!signaled });
      // Keep legacy mem.events alias for any older paths
      if (!mem.events) mem.events = sync.events;
      return handle;
    },
    "kernel32::createeventw": (cpu) => api["kernel32::createeventa"](cpu),
    "kernel32::setevent": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const ev = sync.events.get(h);
      if (ev) {
        ev.signaled = true;
        wakeWaiters(h);
      }
      return 1;
    },
    "kernel32::resetevent": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const ev = sync.events.get(h);
      if (ev) ev.signaled = false;
      return 1;
    },
    "kernel32::createsemaphorea": (cpu) => {
      void arg(cpu, 0);
      const initial = Number(arg(cpu, 1)) | 0;
      const maximum = Number(arg(cpu, 2)) | 0;
      const handle = allocSyncHandle();
      sync.semaphores.set(handle, {
        count: Math.max(0, initial),
        max: Math.max(1, maximum || 0x7fffffff),
      });
      return handle;
    },
    "kernel32::createsemaphorew": (cpu) => api["kernel32::createsemaphorea"](cpu),
    "kernel32::createsemaphoreexw": (cpu) => {
      void arg(cpu, 0);
      const initial = Number(arg(cpu, 1)) | 0;
      const maximum = Number(arg(cpu, 2)) | 0;
      const handle = allocSyncHandle();
      sync.semaphores.set(handle, {
        count: Math.max(0, initial),
        max: Math.max(1, maximum || 0x7fffffff),
      });
      return handle;
    },
    "kernel32::releasesemaphore": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const release = Math.max(1, Number(arg(cpu, 1)) | 0);
      const prevPtr = Number(arg(cpu, 2));
      const sem = sync.semaphores.get(h);
      if (!sem) {
        setLastError(6);
        return 0;
      }
      if (prevPtr) cpu.writeU32(prevPtr, sem.count >>> 0);
      sem.count = Math.min(sem.max, sem.count + release);
      wakeWaiters(h);
      // Opportunistically run waiters now.
      if (!sync.pumping) pumpThreads(cpu, 80000);
      return 1;
    },
    "kernel32::duplicatehandle": (cpu) => {
      // BOOL DuplicateHandle(hSrcProc, hSrc, hTgtProc, lpTarget, access, inherit, options)
      const src = arg(cpu, 1) >>> 0;
      const out = Number(arg(cpu, 3));
      let dup = src;
      if (src === 0xffffffff || src === 0xfffffffe) dup = src; // pseudo
      else if (sync.events.has(src)) {
        const ev = sync.events.get(src);
        dup = allocSyncHandle();
        sync.events.set(dup, { ...ev });
      } else if (sync.semaphores.has(src)) {
        const sem = sync.semaphores.get(src);
        dup = allocSyncHandle();
        sync.semaphores.set(dup, { ...sem });
      } else if (!src) {
        setLastError(6); // ERROR_INVALID_HANDLE
        return 0;
      } else {
        dup = src; // opaque passthrough
      }
      if (out) writePtr(cpu, out, dup);
      setLastError(0);
      return 1;
    },
    "kernel32::tlsalloc": () => {
      if (mem.nextTls == null) mem.nextTls = 1;
      const idx = mem.nextTls++;
      // Reserve slot in all known thread TLS maps
      if (!sync.mainThread.tlsMap) sync.mainThread.tlsMap = new Map();
      sync.mainThread.tlsMap.set(idx, 0);
      for (const t of sync.threads.values()) {
        if (!t.tlsMap) t.tlsMap = new Map();
        t.tlsMap.set(idx, 0);
      }
      return idx;
    },
    "kernel32::tlsfree": (cpu) => {
      const idx = arg(cpu, 0) >>> 0;
      sync.mainThread.tlsMap?.delete(idx);
      for (const t of sync.threads.values()) t.tlsMap?.delete(idx);
      return 1;
    },
    "kernel32::tlsgetvalue": (cpu) => {
      const idx = arg(cpu, 0) >>> 0;
      const map = currentThread().tlsMap || sync.mainThread.tlsMap;
      return map?.get(idx) || 0;
    },
    "kernel32::tlssetvalue": (cpu) => {
      const idx = arg(cpu, 0) >>> 0;
      const val = arg(cpu, 1);
      const thr = currentThread();
      if (!thr.tlsMap) thr.tlsMap = new Map();
      thr.tlsMap.set(idx, val);
      return 1;
    },
    "kernel32::initializecriticalsection": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (p) getCrit(p);
      return 1;
    },
    "kernel32::initializecriticalsectionandspincount": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (p) getCrit(p);
      return 1;
    },
    "kernel32::entercriticalsection": (cpu) => {
      const p = Number(arg(cpu, 0));
      const c = getCrit(p);
      const self = currentThread();
      if (c.owner === self) {
        c.count++;
        return 0;
      }
      if (c.owner && c.owner !== self) {
        if (sync.current) {
          c.waiters.push(sync.current);
          throw new ThreadPark(p);
        }
        // Main waits: pump until free
        c.waiters.push(sync.mainThread);
        for (let i = 0; i < 500; i++) {
          if (!c.owner || c.owner === self) break;
          if (!pumpOneThread(cpu, 30000)) break;
        }
        // Remove main from waiters if still there
        const idx = c.waiters.indexOf(sync.mainThread);
        if (idx >= 0) c.waiters.splice(idx, 1);
        if (c.owner && c.owner !== self) {
          // Steal to avoid deadlock with broken workers
          c.owner = self;
          c.count = 1;
          return 0;
        }
      }
      c.owner = self;
      c.count = 1;
      return 0;
    },
    "kernel32::leavecriticalsection": (cpu) => {
      const p = Number(arg(cpu, 0));
      const c = getCrit(p);
      const self = currentThread();
      if (c.owner !== self) return 0;
      c.count--;
      if (c.count <= 0) {
        c.count = 0;
        c.owner = null;
        const hadWaiters = c.waiters.length > 0;
        wakeLockWaiters(c.waiters);
        // PVZ pe32: main often spins on CS without Sleep/Wait while a load
        // worker is runnable. After Init (~150M), opportunistically pump so
        // LoaderBar/titlescreen can finish. Underscore CreateFile probes after
        // a GIF open are ImageLib alpha-channel search, not decode failure.
        if (!sync.current && !sync.pumping && sync.threads.size >= 1 && (cpu.steps | 0) > 150000000) {
          const loadHeavy = !!sync._pvzLoadForced;
          if (hadWaiters || loadHeavy) {
            if (loadHeavy) pumpPvzLoadThread(cpu, 500000);
            else pumpOneThread(cpu, 50000);
          } else {
            sync._csPump = (sync._csPump | 0) + 1;
            if ((sync._csPump & 0x1f) === 0) pumpOneThread(cpu, 40000);
          }
        }
      }
      return 0;
    },
    "kernel32::deletecriticalsection": (cpu) => {
      sync.crit.delete(Number(arg(cpu, 0)) >>> 0);
      return 0;
    },
    "kernel32::tryentercriticalsection": (cpu) => {
      const p = Number(arg(cpu, 0));
      const c = getCrit(p);
      const self = currentThread();
      if (!c.owner || c.owner === self) {
        c.owner = self;
        c.count = (c.count || 0) + 1;
        return 1;
      }
      return 0;
    },
    "kernel32::initializesrwlock": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (p) {
        // Zero the SRWLOCK guest object and track it
        if (pe64) cpu.writeU64(p, 0);
        else cpu.writeU32(p, 0);
        getSrw(p);
      }
      return 0;
    },
    "kernel32::acquiresrwlockexclusive": (cpu) => {
      const p = Number(arg(cpu, 0));
      const s = getSrw(p);
      const self = currentThread();
      if (s.exclusive === self) return 0;
      if (s.exclusive || s.shared > 0) {
        if (sync.current) {
          s.waiters.push(sync.current);
          throw new ThreadPark(p);
        }
        s.waiters.push(sync.mainThread);
        for (let i = 0; i < 500; i++) {
          if (!s.exclusive && s.shared === 0) break;
          if (!pumpOneThread(cpu, 30000)) break;
        }
        const idx = s.waiters.indexOf(sync.mainThread);
        if (idx >= 0) s.waiters.splice(idx, 1);
      }
      s.exclusive = self;
      return 0;
    },
    "kernel32::releasesrwlockexclusive": (cpu) => {
      const p = Number(arg(cpu, 0));
      const s = getSrw(p);
      if (s.exclusive === currentThread()) s.exclusive = null;
      // Wake only threads blocked on this lock; never opportunistic-pump.
      wakeLockWaiters(s.waiters);
      return 0;
    },
    "kernel32::acquiresrwlockshared": (cpu) => {
      const p = Number(arg(cpu, 0));
      const s = getSrw(p);
      if (s.exclusive) {
        if (sync.current) {
          s.waiters.push(sync.current);
          throw new ThreadPark(p);
        }
        for (let i = 0; i < 500 && s.exclusive; i++) {
          if (!pumpOneThread(cpu, 30000)) break;
        }
      }
      s.shared++;
      return 0;
    },
    "kernel32::releasesrwlockshared": (cpu) => {
      const p = Number(arg(cpu, 0));
      const s = getSrw(p);
      if (s.shared > 0) s.shared--;
      if (s.shared === 0) {
        wakeLockWaiters(s.waiters);
      }
      return 0;
    },
    "kernel32::tryacquiresrwlockexclusive": (cpu) => {
      const p = Number(arg(cpu, 0));
      const s = getSrw(p);
      if (s.exclusive || s.shared > 0) return 0;
      s.exclusive = currentThread();
      return 1;
    },
    "kernel32::initializeconditionvariable": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (p) {
        if (pe64) cpu.writeU64(p, 0);
        else cpu.writeU32(p, 0);
        getCond(p);
      }
      return 0;
    },
    "kernel32::sleepconditionvariablesrw": (cpu) => {
      // BOOL SleepConditionVariableSRW(CV*, SRWLOCK*, dwMilliseconds, Flags)
      const cv = Number(arg(cpu, 0));
      const lock = Number(arg(cpu, 1));
      const timeout = arg(cpu, 2) >>> 0;
      const flags = arg(cpu, 3) >>> 0; // CONDITION_VARIABLE_LOCKMODE_SHARED = 1
      const sharedMode = !!(flags & 1);
      const self = currentThread();
      const srw = getSrw(lock);

      // Resume path after WakeConditionVariable parked us mid-stub.
      if (self.cvWake && self.cvWake.cv === cv) {
        if (sharedMode) {
          if (srw.exclusive) {
            if (sync.current) {
              srw.waiters.push(sync.current);
              throw new ThreadPark(lock);
            }
            while (srw.exclusive) {
              if (!pumpOneThread(cpu, 20000)) break;
            }
          }
          srw.shared++;
        } else {
          if (srw.exclusive || srw.shared > 0) {
            if (sync.current) {
              srw.waiters.push(sync.current);
              throw new ThreadPark(lock);
            }
            while (srw.exclusive || srw.shared > 0) {
              if (!pumpOneThread(cpu, 20000)) break;
            }
          }
          srw.exclusive = self;
        }
        self.cvWake = null;
        return 1;
      }

      const cond = getCond(cv);

      // Release the SRW lock atomically before sleeping.
      if (sharedMode) {
        if (srw.shared > 0) srw.shared--;
      } else if (srw.exclusive === self) {
        srw.exclusive = null;
      }
      wakeLockWaiters(srw.waiters);

      const waiter = { thread: self, lock, isSrw: true, sharedMode, done: false };
      cond.waiters.push(waiter);

      if (sync.current) {
        self.cvWake = null; // clear; set on actual wake
        self.cvPending = { cv, lock, sharedMode, waiter };
        throw new ThreadPark(cv);
      }

      // Main thread: pump workers then spurious-wakeup (legal for CVs;
      // std::thread handshake + Godot waits recheck predicates).
      pumpThreads(cpu, 120000);
      const idx = cond.waiters.indexOf(waiter);
      if (idx >= 0) cond.waiters.splice(idx, 1);

      if (sharedMode) {
        while (srw.exclusive) {
          if (!pumpOneThread(cpu, 20000)) break;
        }
        srw.shared++;
      } else {
        while (srw.exclusive || srw.shared > 0) {
          if (!pumpOneThread(cpu, 20000)) break;
        }
        srw.exclusive = self;
      }
      void timeout;
      return 1;
    },
    "kernel32::sleepconditionvariablecs": (cpu) => {
      const cv = Number(arg(cpu, 0));
      const cs = Number(arg(cpu, 1));
      const timeout = arg(cpu, 2) >>> 0;
      const self = currentThread();
      const crit = getCrit(cs);

      if (self.cvWake && self.cvWake.cv === cv) {
        if (crit.owner && crit.owner !== self) {
          if (sync.current) {
            crit.waiters.push(sync.current);
            throw new ThreadPark(cs);
          }
          while (crit.owner && crit.owner !== self) {
            if (!pumpOneThread(cpu, 20000)) break;
          }
        }
        crit.owner = self;
        crit.count = 1;
        self.cvWake = null;
        return 1;
      }

      const cond = getCond(cv);
      if (crit.owner === self) {
        crit.count = 0;
        crit.owner = null;
        wakeLockWaiters(crit.waiters);
      }

      const waiter = { thread: self, lock: cs, isSrw: false, sharedMode: false, done: false };
      cond.waiters.push(waiter);
      if (sync.current) {
        self.cvPending = { cv, lock: cs, sharedMode: false, waiter };
        throw new ThreadPark(cv);
      }

      pumpThreads(cpu, 120000);
      const idx = cond.waiters.indexOf(waiter);
      if (idx >= 0) cond.waiters.splice(idx, 1);

      while (crit.owner && crit.owner !== self) {
        if (!pumpOneThread(cpu, 20000)) break;
      }
      crit.owner = self;
      crit.count = 1;
      void timeout;
      return 1;
    },
    "kernel32::wakeconditionvariable": (cpu) => {
      const cv = Number(arg(cpu, 0));
      const cond = getCond(cv);
      const w = cond.waiters.shift();
      if (w) {
        w.done = true;
        if (w.thread) {
          w.thread.cvWake = { cv, lock: w.lock, sharedMode: w.sharedMode };
          w.thread.cvPending = null;
          if (w.thread.status === "waiting") w.thread.status = "runnable";
        }
      }
      if (!sync.pumping) pumpThreads(cpu, 60000);
      return 0;
    },
    "kernel32::wakeallconditionvariable": (cpu) => {
      const cv = Number(arg(cpu, 0));
      const cond = getCond(cv);
      while (cond.waiters.length) {
        const w = cond.waiters.shift();
        w.done = true;
        if (w.thread) {
          w.thread.cvWake = { cv, lock: w.lock, sharedMode: w.sharedMode };
          w.thread.cvPending = null;
          if (w.thread.status === "waiting") w.thread.status = "runnable";
        }
      }
      if (!sync.pumping) pumpThreads(cpu, 100000);
      return 0;
    },
    "kernel32::getcurrentthreadid": () => (sync.current ? sync.current.tid : 0x1001),
    "kernel32::waitforsingleobject": (cpu) =>
      waitForSingleObjectImpl(cpu, arg(cpu, 0), arg(cpu, 1)),
    "kernel32::waitforsingleobjectex": (cpu) =>
      waitForSingleObjectImpl(cpu, arg(cpu, 0), arg(cpu, 1)),
    "kernel32::waitformultipleobjects": (cpu) => {
      const count = arg(cpu, 0) >>> 0;
      const ptr = Number(arg(cpu, 1));
      const waitAll = arg(cpu, 2);
      const timeout = arg(cpu, 3) >>> 0;
      if (!count || !ptr) return WAIT_TIMEOUT;
      const handles = [];
      for (let i = 0; i < Math.min(count, 64); i++) {
        handles.push(Number(cpu.readU64(ptr + i * (pe64 ? 8 : 4))) >>> 0);
      }
      const tryAll = () => {
        if (waitAll) {
          // Only succeed if all are acquirable; for simplicity check without consuming
          // non-semaphore objects, then acquire all.
          for (const h of handles) {
            const sem = sync.semaphores.get(h);
            const ev = sync.events.get(h);
            const thr = sync.threads.get(h);
            if (sem && sem.count <= 0) return false;
            if (ev && !ev.signaled) return false;
            if (thr && thr.status !== "done") return false;
          }
          for (const h of handles) tryAcquire(h);
          return true;
        }
        for (let i = 0; i < handles.length; i++) {
          if (tryAcquire(handles[i])) return i;
        }
        return false;
      };
      let r = tryAll();
      if (r === true) return WAIT_OBJECT_0;
      if (typeof r === "number") return WAIT_OBJECT_0 + r;
      if (timeout === 0) return WAIT_TIMEOUT;
      if (sync.current) throw new ThreadPark(handles[0]);
      const infinite = timeout === 0xffffffff;
      const maxRounds = infinite ? 500 : 50;
      for (let round = 0; round < maxRounds; round++) {
        if (!pumpOneThread(cpu, 40000) && !infinite) return WAIT_TIMEOUT;
        r = tryAll();
        if (r === true) return WAIT_OBJECT_0;
        if (typeof r === "number") return WAIT_OBJECT_0 + r;
      }
      return WAIT_TIMEOUT;
    },
    "kernel32::sleep": (cpu) => {
      void arg(cpu, 0);
      // Main Sleep: run workers. Worker Sleep: return immediately; the
      // pump quantum preempts so main can progress (do not park on the
      // stub eip — that would re-enter Sleep forever without RET).
      if (!sync.pumping) {
        pumpThreads(cpu, sync._pvzLoadForced ? 2_000_000 : 60000);
      }
      return 0;
    },
    "kernel32::switchtothread": (cpu) => {
      const ran = pumpOneThread(cpu, 20000);
      return ran ? 1 : 0;
    },
    "kernel32::createthread": (cpu) => {
      const start = arg(cpu, 2) >>> 0;
      const param = arg(cpu, 3) >>> 0;
      const flags = arg(cpu, 4) >>> 0;
      const tidAddr = arg(cpu, 5) >>> 0;
      const handle = createFakeThread(cpu, start, param, tidAddr, flags);
      // PVZ: StartLoadingThread uses CRT _beginthread → CreateThread(0x6a5ab0 trampoline).
      // That trampoline only runs CursorThreadProc (GetCursorPos/Sleep). LawnApp::
      // LoadingThreadProc (LoaderBar/titlescreen) never runs. Schedule it ourselves
      // with the real app pointer stored at CRT thread-block +0x58.
      if (!pe64 && start === 0x6a5ab0 && param && !sync._pvzLoadForced) {
        const app = cpu.readU32((param + 0x58) >>> 0) >>> 0;
        const userStart = cpu.readU32((param + 0x54) >>> 0) >>> 0;
        if (app > 0x10000 && userStart === 0x5dc190) {
          sync._pvzLoadForced = true;
          const stub = alloc(48);
          // stdcall ThreadProc(lpParam):
          //   push ebp / mov ebp,esp
          //   mov ecx, [ebp+8]          ; LawnApp*
          //   push ecx
          //   call 0x457aa0             ; LoadingThreadProc (thiscall)
          //   pop ecx
          //   mov byte [ecx+0x56a], 1   ; load-ready (LoadingCompleted requires this)
          //   mov byte [ecx+0x56c], 1   ; mLoadingThreadStarted
          //   mov byte [ecx+0x56d], 1   ; mLoadingThreadCompleted
          //   xor eax, eax / pop ebp / ret 4
          const code = [
            0x55, 0x8b, 0xec, 0x8b, 0x4d, 0x08, 0x51, 0xe8, 0, 0, 0, 0, 0x59,
            0xc6, 0x81, 0x6a, 0x05, 0x00, 0x00, 0x01,
            0xc6, 0x81, 0x6c, 0x05, 0x00, 0x00, 0x01,
            0xc6, 0x81, 0x6d, 0x05, 0x00, 0x00, 0x01,
            0x33, 0xc0, 0x5d, 0xc2, 0x04, 0x00,
          ];
          for (let i = 0; i < code.length; i++) cpu.writeU8(stub + i, code[i]);
          const callAt = stub + 7;
          const rel = (0x457aa0 - (callAt + 5)) | 0;
          cpu.writeU32(callAt + 1, rel >>> 0);
          const loadHandle = createFakeThread(cpu, stub, app, 0, 0);
          const loadThr = sync.threads.get(loadHandle >>> 0);
          if (loadThr) loadThr.pvzLoad = true;
          runner.writeConsole?.(
            `[pvz] forced LoadingThreadProc app=0x${app.toString(16)} stub=0x${stub.toString(16)}\n`
          );
          // Kick the loader hard now — Sleep/CS pumping alone starves it behind
          // the cursor thread and the GUI looks frozen for minutes.
          if (!sync.pumping) {
            for (let i = 0; i < 200; i++) {
              const thr = [...sync.threads.values()].find((t) => t.pvzLoad);
              if (!thr || thr.status === "done") break;
              // If the loader parked on Wait/CS, pump peers that may signal it,
              // then continue — do not abort the kick on the first park.
              if (thr.status === "waiting") {
                if (!pumpOneThread(cpu, 200000) && !pumpPvzLoadThread(cpu, 500000)) {
                  // Still parked with nothing runnable: give up this kick;
                  // runAsync.pumpWorkers will resume once main yields a slice.
                  break;
                }
                continue;
              }
              if (!pumpPvzLoadThread(cpu, 500000) && !pumpOneThread(cpu, 500000)) break;
            }
          }
        }
      }
      return ret(6, handle);
    },
    "kernel32::resumethread": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const t = sync.threads.get(h);
      if (!t) return 0xffffffff;
      const prev = t.status === "suspended" ? 1 : 0;
      if (t.status === "suspended") {
        t.status = "runnable";
        if (!sync.pumping) pumpThreads(cpu, 100000);
      }
      return prev;
    },
    "kernel32::suspendthread": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const t = sync.threads.get(h);
      if (!t) return 0xffffffff;
      if (t.status === "running" || t.status === "runnable") t.status = "suspended";
      return 0;
    },
    "kernel32::terminatethread": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const t = sync.threads.get(h);
      if (t) {
        t.status = "done";
        t.exitCode = arg(cpu, 1) >>> 0;
        wakeWaiters(h);
      }
      return 1;
    },
    "kernel32::exitthread": (cpu) => {
      if (sync.current) {
        sync.current.status = "done";
        sync.current.exitCode = arg(cpu, 0) >>> 0;
        throw new ThreadPark(null);
      }
      return 0;
    },
    "kernel32::getexitcodethread": (cpu) => {
      const h = arg(cpu, 0) >>> 0;
      const out = Number(arg(cpu, 1));
      const t = sync.threads.get(h);
      const code = t ? (t.status === "done" ? t.exitCode : 259) : 0; // STILL_ACTIVE=259
      if (out) cpu.writeU32(out, code >>> 0);
      return 1;
    },
    "msvcrt::_beginthreadex": (cpu) =>
      createFakeThread(cpu, arg(cpu, 2), arg(cpu, 3), arg(cpu, 5), arg(cpu, 4) >>> 0),
    "msvcrt::_beginthread": (cpu) => createFakeThread(cpu, arg(cpu, 0), arg(cpu, 1), 0, 0),
    "msvcrt::_endthreadex": (cpu) => {
      if (sync.current) {
        sync.current.status = "done";
        sync.current.exitCode = arg(cpu, 0) >>> 0;
        throw new ThreadPark(null);
      }
      return 0;
    },
    "msvcrt::_endthread": (cpu) => api["msvcrt::_endthreadex"](cpu),
    "api-ms-win-core-synch-l1-2-0::waitonaddress": () => 1,
    "api-ms-win-core-synch-l1-2-0::wakebyaddresssingle": () => 0,
    "api-ms-win-core-synch-l1-2-0::wakebyaddressall": () => 0,
    "shell32::commandlinetoargvw": (cpu) => {
      // LPWSTR* CommandLineToArgvW(LPCWSTR lpCmdLine, int *pNumArgs)
      const cmdPtr = arg(cpu, 0);
      const argcPtr = Number(arg(cpu, 1));
      const cmd = (cmdPtr ? readWString(cpu, cmdPtr) : "") || "godot.exe";
      const args = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (ch === '"') {
          inQ = !inQ;
          continue;
        }
        if (!inQ && (ch === " " || ch === "\t")) {
          if (cur) {
            args.push(cur);
            cur = "";
          }
          continue;
        }
        cur += ch;
      }
      if (cur) args.push(cur);
      if (!args.length) args.push("godot.exe");

      const ptrSize = pe64 ? 8 : 4;
      const tableSize = (args.length + 1) * ptrSize;
      let strBytes = 0;
      for (const a of args) strBytes += (a.length + 1) * 2;
      const block = Number(alloc(tableSize + strBytes + 16));
      let strAt = block + tableSize;
      for (let i = 0; i < args.length; i++) {
        writePtr(cpu, block + i * ptrSize, strAt);
        for (let j = 0; j < args[i].length; j++) cpu.writeU16(strAt + j * 2, args[i].charCodeAt(j));
        cpu.writeU16(strAt + args[i].length * 2, 0);
        strAt += (args[i].length + 1) * 2;
      }
      writePtr(cpu, block + args.length * ptrSize, 0);
      if (argcPtr) cpu.writeU32(argcPtr, args.length);
      return block;
    },
    "api-ms-win-crt-runtime-l1-1-0::__p__acmdln": () => mem.acmdlnPtr,
    "api-ms-win-crt-runtime-l1-1-0::__p__wcmdln": () => mem.wcmdlnPtr || mem.acmdlnPtr,
    "msvcrt::printf": (cpu) => {
      const fmt = readCString(cpu, arg(cpu, 0));
      let out = fmt.replace(/%s/g, () => readCString(cpu, arg(cpu, 1)))
        .replace(/%d/g, () => String(arg(cpu, 1) >>> 0));
      runner.writeConsole(out);
      return out.length;
    },
    "msvcrt::puts": (cpu) => api["api-ms-win-crt-stdio-l1-1-0::puts"](cpu),
    // Godot (and many MSVC apps) import the old msvcrt.dll names directly.
    "msvcrt::__set_app_type": () => 0,
    "msvcrt::__getmainargs": (cpu) => {
      // int __getmainargs(int *argc, char ***argv, char ***envp, int wild, _startupinfo *)
      const argcPtr = Number(arg(cpu, 0));
      const argvPtr = Number(arg(cpu, 1));
      const envpPtr = Number(arg(cpu, 2));
      if (argcPtr) cpu.writeU32(argcPtr, 1);
      if (argvPtr) writePtr(cpu, argvPtr, mem.argvAddr);
      if (envpPtr) writePtr(cpu, envpPtr, mem.environAddr);
      return 0;
    },
    "msvcrt::__wgetmainargs": (cpu) => api["msvcrt::__getmainargs"](cpu),
    "msvcrt::__iob_func": () => mem.iob || handles.stdout,
    "msvcrt::_amsg_exit": (cpu) => {
      const code = arg(cpu, 0) >>> 0;
      runner.writeConsole(`[msvcrt _amsg_exit R60${code}]\n`);
      return "halt";
    },
    "msvcrt::_cexit": () => 0,
    "msvcrt::_c_exit": () => 0,
    "msvcrt::_exit": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::exit"](cpu),
    "msvcrt::exit": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::exit"](cpu),
    "msvcrt::abort": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::abort"](cpu),
    "msvcrt::_initterm": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::_initterm"](cpu),
    "msvcrt::atexit": () => 0,
    "msvcrt::malloc": (cpu) => alloc(Math.max(1, arg(cpu, 0) >>> 0)),
    "msvcrt::calloc": (cpu) => api["api-ms-win-crt-heap-l1-1-0::calloc"](cpu),
    "msvcrt::realloc": (cpu) => reallocWithCopy(cpu, arg(cpu, 0), arg(cpu, 1) >>> 0),
    "msvcrt::free": () => 0,
    "msvcrt::_aligned_malloc": (cpu) => {
      const size = arg(cpu, 0) >>> 0;
      const align = Math.max(16, arg(cpu, 1) >>> 0);
      const raw = Number(alloc(size + align + 16));
      return (raw + align) & ~(align - 1);
    },
    "msvcrt::_aligned_free": () => 0,
    "msvcrt::_lock": () => 0,
    "msvcrt::_unlock": () => 0,
    "msvcrt::signal": () => 0,
    "msvcrt::_set_error_mode": () => 0,
    "msvcrt::__setusermatherr": () => 0,
    "msvcrt::__initenv": () => mem.environAddr,
    "msvcrt::_errno": () => {
      if (!mem.errnoAddr) mem.errnoAddr = alloc(8);
      return mem.errnoAddr;
    },
    "msvcrt::memcpy": (cpu) => api["api-ms-win-crt-private-l1-1-0::memcpy"](cpu),
    "msvcrt::memmove": (cpu) => api["api-ms-win-crt-private-l1-1-0::memmove"](cpu),
    "msvcrt::memset": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const val = arg(cpu, 1) & 0xff;
      const n = arg(cpu, 2) >>> 0;
      if (typeof cpu.fillBytes === "function") cpu.fillBytes(dst, val, n);
      else for (let i = 0; i < n; i++) cpu.writeU8(dst + i, val);
      return dst;
    },
    "msvcrt::memcmp": (cpu) => {
      const a = Number(arg(cpu, 0));
      const b = Number(arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      for (let i = 0; i < n; i++) {
        const d = cpu.readU8(a + i) - cpu.readU8(b + i);
        if (d) return d;
      }
      return 0;
    },
    "msvcrt::memchr": (cpu) => {
      const p = Number(arg(cpu, 0));
      const c = arg(cpu, 1) & 0xff;
      const n = arg(cpu, 2) >>> 0;
      for (let i = 0; i < n; i++) if (cpu.readU8(p + i) === c) return p + i;
      return 0;
    },
    "msvcrt::strlen": (cpu) => readCString(cpu, arg(cpu, 0)).length,
    "msvcrt::strcmp": (cpu) => {
      const a = readCString(cpu, arg(cpu, 0));
      const b = readCString(cpu, arg(cpu, 1));
      return a < b ? -1 : a > b ? 1 : 0;
    },
    "msvcrt::strncmp": (cpu) => {
      const n = arg(cpu, 2) >>> 0;
      const a = readCString(cpu, arg(cpu, 0)).slice(0, n);
      const b = readCString(cpu, arg(cpu, 1)).slice(0, n);
      return a < b ? -1 : a > b ? 1 : 0;
    },
    "msvcrt::wcslen": (cpu) => readWString(cpu, arg(cpu, 0)).length,
    "msvcrt::wcscmp": (cpu) => {
      const a = readWString(cpu, arg(cpu, 0));
      const b = readWString(cpu, arg(cpu, 1));
      return a < b ? -1 : a > b ? 1 : 0;
    },
    "msvcrt::wcscoll": (cpu) => api["msvcrt::wcscmp"](cpu),
    "msvcrt::wcscpy": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const src = readWString(cpu, arg(cpu, 1));
      for (let i = 0; i < src.length; i++) cpu.writeU16(dst + i * 2, src.charCodeAt(i));
      cpu.writeU16(dst + src.length * 2, 0);
      return dst;
    },
    "msvcrt::wcscpy_s": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const n = arg(cpu, 1) >>> 0;
      const src = readWString(cpu, arg(cpu, 2));
      if (!dst || n === 0) return 22;
      const copy = src.slice(0, Math.max(0, n - 1));
      for (let i = 0; i < copy.length; i++) cpu.writeU16(dst + i * 2, copy.charCodeAt(i));
      cpu.writeU16(dst + copy.length * 2, 0);
      return 0;
    },
    "msvcrt::_strnicmp": (cpu) => {
      const n = arg(cpu, 2) >>> 0;
      const a = readCString(cpu, arg(cpu, 0)).slice(0, n).toLowerCase();
      const b = readCString(cpu, arg(cpu, 1)).slice(0, n).toLowerCase();
      return a < b ? -1 : a > b ? 1 : 0;
    },
    "msvcrt::_memicmp": (cpu) => {
      const a = Number(arg(cpu, 0));
      const b = Number(arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      for (let i = 0; i < n; i++) {
        let ca = cpu.readU8(a + i);
        let cb = cpu.readU8(b + i);
        if (ca >= 65 && ca <= 90) ca += 32;
        if (cb >= 65 && cb <= 90) cb += 32;
        if (ca !== cb) return ca - cb;
      }
      return 0;
    },
    "msvcrt::strrchr": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const ch = arg(cpu, 1) & 0xff;
      const idx = s.lastIndexOf(String.fromCharCode(ch));
      return idx < 0 ? 0 : Number(arg(cpu, 0)) + idx;
    },
    "msvcrt::strncat": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const base = readCString(cpu, dst);
      const src = readCString(cpu, arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      const add = src.slice(0, n);
      for (let i = 0; i < add.length; i++) cpu.writeU8(dst + base.length + i, add.charCodeAt(i));
      cpu.writeU8(dst + base.length + add.length, 0);
      return dst;
    },
    "msvcrt::strcspn": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const reject = readCString(cpu, arg(cpu, 1));
      for (let i = 0; i < s.length; i++) if (reject.includes(s[i])) return i;
      return s.length;
    },
    "msvcrt::strpbrk": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const accept = readCString(cpu, arg(cpu, 1));
      for (let i = 0; i < s.length; i++) {
        if (accept.includes(s[i])) return Number(arg(cpu, 0)) + i;
      }
      return 0;
    },
    "msvcrt::strcoll": (cpu) => api["msvcrt::strcmp"](cpu),
    "msvcrt::strcpy_s": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const n = arg(cpu, 1) >>> 0;
      const src = readCString(cpu, arg(cpu, 2));
      if (!dst || n === 0) return 22;
      const copy = src.slice(0, Math.max(0, n - 1));
      for (let i = 0; i < copy.length; i++) cpu.writeU8(dst + i, copy.charCodeAt(i));
      cpu.writeU8(dst + copy.length, 0);
      return 0;
    },
    "msvcrt::strcat_s": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const n = arg(cpu, 1) >>> 0;
      const base = readCString(cpu, dst);
      const src = readCString(cpu, arg(cpu, 2));
      if (!dst || n === 0 || base.length + src.length + 1 > n) return 34;
      for (let i = 0; i < src.length; i++) cpu.writeU8(dst + base.length + i, src.charCodeAt(i));
      cpu.writeU8(dst + base.length + src.length, 0);
      return 0;
    },
    "msvcrt::strtol": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0)).trim();
      const endp = Number(arg(cpu, 1));
      let base = arg(cpu, 2) | 0;
      if (base === 0) base = /^0x/i.test(s) ? 16 : /^0/.test(s) ? 8 : 10;
      const m = s.match(/^[+-]?[0-9A-Fa-f]+/);
      const num = parseInt(m ? m[0] : s, base || 10) || 0;
      if (endp && m) {
        const start = Number(arg(cpu, 0)) + s.indexOf(m[0]) + m[0].length;
        writePtr(cpu, endp, start);
      }
      return num | 0;
    },
    "msvcrt::strtoul": (cpu) => api["msvcrt::strtol"](cpu) >>> 0,
    "msvcrt::_strtoi64": (cpu) => api["msvcrt::strtol"](cpu),
    "msvcrt::_strtoui64": (cpu) => api["msvcrt::strtol"](cpu),
    "msvcrt::mbstowcs": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const src = readCString(cpu, arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      if (!dst) return src.length;
      const lim = Math.min(n, src.length);
      for (let i = 0; i < lim; i++) cpu.writeU16(dst + i * 2, src.charCodeAt(i));
      if (lim < n) cpu.writeU16(dst + lim * 2, 0);
      return lim;
    },
    "msvcrt::wcstombs": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const src = readWString(cpu, arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      if (!dst) return src.length;
      const lim = Math.min(n, src.length);
      for (let i = 0; i < lim; i++) cpu.writeU8(dst + i, src.charCodeAt(i) & 0xff);
      if (lim < n) cpu.writeU8(dst + lim, 0);
      return lim;
    },
    "kernel32::lstrlenw": (cpu) => readWString(cpu, arg(cpu, 0)).length,
    "kernel32::lstrlena": (cpu) => readCString(cpu, arg(cpu, 0)).length,
    "kernel32::comparestringordinal": (cpu) => {
      // int CompareStringOrdinal(LPCWCH, int, LPCWCH, int, BOOL)
      const p1 = Number(arg(cpu, 0));
      const cch1 = arg(cpu, 1) | 0;
      const p2 = Number(arg(cpu, 2));
      const cch2 = arg(cpu, 3) | 0;
      const ignoreCase = arg(cpu, 4);
      let a = cch1 < 0 ? readWString(cpu, p1) : decodeUtf16Range(cpu, p1, cch1);
      let b = cch2 < 0 ? readWString(cpu, p2) : decodeUtf16Range(cpu, p2, cch2);
      if (ignoreCase) {
        a = a.toLowerCase();
        b = b.toLowerCase();
      }
      if (a < b) return 1; // CSTR_LESS_THAN
      if (a > b) return 3; // CSTR_GREATER_THAN
      return 2; // CSTR_EQUAL
    },
    "msvcrt::strcpy": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const src = readCString(cpu, arg(cpu, 1));
      for (let i = 0; i < src.length; i++) cpu.writeU8(dst + i, src.charCodeAt(i));
      cpu.writeU8(dst + src.length, 0);
      return dst;
    },
    "msvcrt::strncpy": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const src = readCString(cpu, arg(cpu, 1));
      const n = arg(cpu, 2) >>> 0;
      for (let i = 0; i < n; i++) cpu.writeU8(dst + i, i < src.length ? src.charCodeAt(i) : 0);
      return dst;
    },
    "msvcrt::strcat": (cpu) => {
      const dst = Number(arg(cpu, 0));
      const base = readCString(cpu, dst);
      const src = readCString(cpu, arg(cpu, 1));
      for (let i = 0; i < src.length; i++) cpu.writeU8(dst + base.length + i, src.charCodeAt(i));
      cpu.writeU8(dst + base.length + src.length, 0);
      return dst;
    },
    "msvcrt::strchr": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const ch = arg(cpu, 1) & 0xff;
      const idx = s.indexOf(String.fromCharCode(ch));
      return idx < 0 ? 0 : Number(arg(cpu, 0)) + idx;
    },
    "msvcrt::strstr": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const n = readCString(cpu, arg(cpu, 1));
      const idx = s.indexOf(n);
      return idx < 0 ? 0 : Number(arg(cpu, 0)) + idx;
    },
    "msvcrt::_stricmp": (cpu) => {
      const a = readCString(cpu, arg(cpu, 0)).toLowerCase();
      const b = readCString(cpu, arg(cpu, 1)).toLowerCase();
      return a < b ? -1 : a > b ? 1 : 0;
    },
    "msvcrt::_strdup": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      const p = Number(alloc(s.length + 1));
      for (let i = 0; i < s.length; i++) cpu.writeU8(p + i, s.charCodeAt(i));
      cpu.writeU8(p + s.length, 0);
      return p;
    },
    "msvcrt::getenv": (cpu) => {
      const name = readCString(cpu, arg(cpu, 0));
      const val = envGet(name);
      if (val == null) return 0;
      const block = alloc(val.length + 1);
      for (let i = 0; i < val.length; i++) cpu.writeU8(block + i, val.charCodeAt(i) & 0xff);
      cpu.writeU8(block + val.length, 0);
      return block;
    },
    "msvcrt::setlocale": (cpu) => {
      const namePtr = arg(cpu, 1);
      const name = namePtr ? readCString(cpu, namePtr) : "C";
      const out = !name || name === "C" || name === "" || /^english/i.test(name) || /^en[-_]/i.test(name)
        ? "C"
        : "C";
      if (!localeNameGuest) {
        localeNameGuest = alloc(16);
      }
      for (let i = 0; i < out.length; i++) cpu.writeU8(localeNameGuest + i, out.charCodeAt(i));
      cpu.writeU8(localeNameGuest + out.length, 0);
      return localeNameGuest;
    },
    "api-ms-win-crt-locale-l1-1-0::setlocale": (cpu) => api["msvcrt::setlocale"](cpu),
    "api-ms-win-crt-locale-l1-1-0::_wsetlocale": (cpu) => {
      // Return narrow "C" as wchar buffer
      if (!mem.wlocaleName) {
        mem.wlocaleName = alloc(8);
        cpu.writeU16(mem.wlocaleName, 0x43); // 'C'
        cpu.writeU16(mem.wlocaleName + 2, 0);
      }
      void arg(cpu, 0); void arg(cpu, 1);
      return mem.wlocaleName;
    },
    "api-ms-win-crt-locale-l1-1-0::_create_locale": () => 1,
    "api-ms-win-crt-locale-l1-1-0::_free_locale": () => 0,
    "msvcrt::localeconv": () => {
      if (!mem.lconv) {
        mem.lconv = alloc(0x80);
      }
      return mem.lconv;
    },
    "msvcrt::qsort": () => 0,
    "msvcrt::bsearch": () => 0,
    "msvcrt::rand": () => ((Math.random() * 32767) | 0),
    "msvcrt::srand": () => 0,
    "msvcrt::atoi": (cpu) => parseInt(readCString(cpu, arg(cpu, 0)), 10) | 0,
    "msvcrt::atof": () => 0,
    "msvcrt::tolower": (cpu) => {
      const c = arg(cpu, 0) & 0xff;
      return c >= 65 && c <= 90 ? c + 32 : c;
    },
    "msvcrt::toupper": (cpu) => {
      const c = arg(cpu, 0) & 0xff;
      return c >= 97 && c <= 122 ? c - 32 : c;
    },
    "api-ms-win-crt-stdio-l1-1-0::__acrt_iob_func": (cpu) => {
      const idx = arg(cpu, 0) >>> 0;
      if (idx === 0) return handles.stdin;
      if (idx === 1) return handles.stdout;
      return handles.stderr;
    },
    "api-ms-win-crt-stdio-l1-1-0::puts": (cpu) => {
      const s = readCString(cpu, arg(cpu, 0));
      runner.writeConsole(s + "\n");
      return 0;
    },
    "api-ms-win-crt-stdio-l1-1-0::__stdio_common_vfprintf": (cpu) => {
      const stream = arg(cpu, 0);
      const fmt = readCString(cpu, arg(cpu, 1));
      let out = fmt;
      if (fmt.includes("%s")) {
        out = fmt.replace(/%s/g, () => readCString(cpu, arg(cpu, 2)));
      }
      if (stream === handles.stdout || stream === handles.stderr) runner.writeConsole(out);
      return out.length;
    },
    "api-ms-win-crt-stdio-l1-1-0::fflush": () => 0,
    "api-ms-win-crt-stdio-l1-1-0::setvbuf": () => 0,
    "api-ms-win-crt-stdio-l1-1-0::__p__commode": () => mem.commode,
    "api-ms-win-crt-stdio-l1-1-0::__p__fmode": () => mem.fmode,
    "api-ms-win-crt-runtime-l1-1-0::exit": (cpu) => {
      runner.writeConsole(`\n[exit code=${arg(cpu, 0) >>> 0}]\n`);
      return "halt";
    },
    "api-ms-win-crt-runtime-l1-1-0::_exit": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::exit"](cpu),
    "api-ms-win-crt-runtime-l1-1-0::_cexit": () => "halt",
    "api-ms-win-crt-runtime-l1-1-0::abort": () => {
      runner.writeConsole("[abort ignored]\n");
      return 0;
    },
    "api-ms-win-crt-runtime-l1-1-0::_initterm": (cpu) => {
      const start = arg(cpu, 0);
      const end = arg(cpu, 1);
      const step = pe64 ? 8 : 4;
      const imgLo = pe64 ? runner.guestBase : 0x400000;
      const imgHi = pe64 ? runner.guestBase + runner.nxw.sizeOfImage : 0x600000;
      for (let p = Number(start); p < Number(end); p += step) {
        const fn = pe64 ? cpu.readU64(p) : cpu.readU32(p);
        if (fn && fn >= imgLo && fn < imgHi) runner.callEmulated(fn, 50000);
      }
      return 0;
    },
    "api-ms-win-crt-runtime-l1-1-0::_initterm_e": (cpu) => api["api-ms-win-crt-runtime-l1-1-0::_initterm"](cpu),
    "api-ms-win-crt-runtime-l1-1-0::_configure_narrow_argv": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_initialize_narrow_environment": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_initialize_onexit_table": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_register_onexit_function": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_crt_atexit": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_c_exit": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_set_app_type": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::_set_invalid_parameter_handler": () => 0,
    "api-ms-win-crt-runtime-l1-1-0::__p___argc": () => mem.argcAddr,
    "api-ms-win-crt-runtime-l1-1-0::__p___argv": () => mem.argvAddr,
    "api-ms-win-crt-runtime-l1-1-0::signal": () => 0,
    "api-ms-win-crt-heap-l1-1-0::malloc": (cpu) => alloc(Math.max(1, arg(cpu, 0) >>> 0)),
    "api-ms-win-crt-heap-l1-1-0::calloc": (cpu) => {
      const n = arg(cpu, 0) >>> 0;
      const size = arg(cpu, 1) >>> 0;
      const total = Math.max(1, (n * size) >>> 0);
      const addr = alloc(total);
      for (let i = 0; i < total; i++) cpu.writeU8(Number(addr) + i, 0);
      return addr;
    },
    "api-ms-win-crt-heap-l1-1-0::realloc": (cpu) => api["msvcrt::realloc"](cpu),
    "api-ms-win-crt-heap-l1-1-0::free": () => 0,
    "api-ms-win-crt-heap-l1-1-0::_set_new_mode": () => 0,
    "api-ms-win-crt-string-l1-1-0::strlen": (cpu) => readCString(cpu, arg(cpu, 0)).length,
    "api-ms-win-crt-string-l1-1-0::strncmp": (cpu) => api["msvcrt::strncmp"](cpu),
    "api-ms-win-crt-string-l1-1-0::strcmp": (cpu) => api["msvcrt::strcmp"](cpu),
    "api-ms-win-crt-string-l1-1-0::wcslen": (cpu) => api["msvcrt::wcslen"](cpu),
    "api-ms-win-crt-string-l1-1-0::wcscmp": (cpu) => api["msvcrt::wcscmp"](cpu),
    "api-ms-win-crt-private-l1-1-0::memcpy": (cpu) => {
      const dst = arg(cpu, 0);
      const src = arg(cpu, 1);
      const n = arg(cpu, 2) >>> 0;
      if (typeof cpu.copyBytes === "function") cpu.copyBytes(dst, src, n);
      else for (let i = 0; i < n; i++) cpu.writeU8(Number(dst) + i, cpu.readU8(Number(src) + i));
      return dst;
    },
    "api-ms-win-crt-private-l1-1-0::memmove": (cpu) => {
      const dst = arg(cpu, 0);
      const src = arg(cpu, 1);
      const n = arg(cpu, 2) >>> 0;
      if (n === 0) return dst;
      if (typeof cpu.moveBytes === "function") cpu.moveBytes(dst, src, n);
      else {
        const tmp = new Uint8Array(n);
        for (let i = 0; i < n; i++) tmp[i] = cpu.readU8(Number(src) + i);
        for (let i = 0; i < n; i++) cpu.writeU8(Number(dst) + i, tmp[i]);
      }
      return dst;
    },
    "api-ms-win-crt-locale-l1-1-0::_configthreadlocale": () => 0,
    "api-ms-win-crt-math-l1-1-0::__setusermatherr": () => 0,
    "api-ms-win-crt-math-l1-1-0::rand": () => ((Math.random() * 32767) | 0),
    "api-ms-win-crt-math-l1-1-0::srand": () => 0,
    "api-ms-win-crt-math-l1-1-0::abs": (cpu) => {
      const v = arg(cpu, 0) | 0;
      return v < 0 ? -v : v;
    },
    "api-ms-win-crt-environment-l1-1-0::__p__environ": () => mem.environAddr,
    "msvcrt::sprintf": (cpu) => crtSprintf(cpu),
    "msvcrt::snprintf": (cpu) => crtSnprintf(cpu),
    "msvcrt::_snprintf": (cpu) => crtSnprintf(cpu),
    "msvcrt::_snprintf_s": (cpu) => crtSnprintf(cpu),
    "msvcrt::vsprintf": (cpu) => crtSprintf(cpu),
    "msvcrt::vsnprintf": (cpu) => crtSnprintf(cpu),
    "msvcrt::_vsnprintf": (cpu) => crtSnprintf(cpu),
    "msvcrt::_vsnprintf_s": (cpu) => crtSnprintf(cpu),
    "api-ms-win-crt-stdio-l1-1-0::sprintf": (cpu) => crtSprintf(cpu),
    "api-ms-win-crt-stdio-l1-1-0::snprintf": (cpu) => crtSnprintf(cpu),
    "api-ms-win-crt-stdio-l1-1-0::_snprintf": (cpu) => crtSnprintf(cpu),
  };

  function readFloat64Arg(cpu, i) {
    // MS x64: float/double args occupy the matching slot; 0..3 live in XMM0..XMM3.
    if (i >= 0 && i < 4) {
      const x = cpu.xmm[i];
      if (x && x.length >= 8) {
        const view = new DataView(x.buffer, x.byteOffset, 8);
        return view.getFloat64(0, true);
      }
    }
    const lo = cpu.readU32(Number(cpu.rsp) + 0x28 + (i - 4) * 8);
    const hi = cpu.readU32(Number(cpu.rsp) + 0x28 + (i - 4) * 8 + 4);
    const buf = new ArrayBuffer(8);
    const v = new DataView(buf);
    v.setUint32(0, lo >>> 0, true);
    v.setUint32(4, hi >>> 0, true);
    return v.getFloat64(0, true);
  }

  /** Minimal C printf for Godot MinGW (num()/snprintf paths). */
  function crtVsnprintf(cpu, dst, dstSize, fmtPtr, argStart) {
    const fmt = readCString(cpu, fmtPtr);
    let out = "";
    let ai = argStart;
    for (let i = 0; i < fmt.length; i++) {
      if (fmt[i] !== "%") {
        out += fmt[i];
        continue;
      }
      i++;
      if (fmt[i] === "%") { out += "%"; continue; }
      let left = false, zero = false, width = 0, prec = -1, lenMod = "";
      while (fmt[i] === "-" || fmt[i] === "+" || fmt[i] === " " || fmt[i] === "#" || fmt[i] === "0") {
        if (fmt[i] === "-") left = true;
        if (fmt[i] === "0") zero = true;
        i++;
      }
      while (fmt[i] >= "0" && fmt[i] <= "9") {
        width = width * 10 + (fmt.charCodeAt(i) - 48);
        i++;
      }
      if (fmt[i] === ".") {
        i++;
        prec = 0;
        while (fmt[i] >= "0" && fmt[i] <= "9") {
          prec = prec * 10 + (fmt.charCodeAt(i) - 48);
          i++;
        }
      }
      if (fmt[i] === "l" || fmt[i] === "L" || fmt[i] === "z" || fmt[i] === "t" || fmt[i] === "h") {
        lenMod += fmt[i];
        i++;
        if ((lenMod === "l" && fmt[i] === "l") || (lenMod === "h" && fmt[i] === "h")) {
          lenMod += fmt[i];
          i++;
        }
      }
      const spec = fmt[i];
      let piece = "";
      if (spec === "s") {
        piece = readCString(cpu, arg(cpu, ai++));
      } else if (spec === "c") {
        piece = String.fromCharCode(arg(cpu, ai++) & 0xff);
      } else if (spec === "d" || spec === "i") {
        piece = String(arg(cpu, ai++) | 0);
      } else if (spec === "u") {
        piece = String(arg(cpu, ai++) >>> 0);
      } else if (spec === "x" || spec === "X") {
        const n = arg(cpu, ai++) >>> 0;
        piece = (spec === "X" ? n.toString(16).toUpperCase() : n.toString(16));
      } else if (spec === "p") {
        piece = "0x" + (Number(arg(cpu, ai++)) >>> 0).toString(16);
      } else if (spec === "f" || spec === "F" || spec === "g" || spec === "G" || spec === "e" || spec === "E") {
        const fv = readFloat64Arg(cpu, ai++);
        const p = prec >= 0 ? prec : 6;
        if (spec === "g" || spec === "G") piece = fv.toPrecision(p || 6);
        else if (spec === "e" || spec === "E") piece = fv.toExponential(p);
        else piece = fv.toFixed(p);
      } else {
        piece = "%" + (spec || "");
      }
      if (width > piece.length) {
        const pad = (zero && !left ? "0" : " ").repeat(width - piece.length);
        piece = left ? piece + pad : pad + piece;
      }
      out += piece;
    }
    const n = dstSize > 0 ? Math.min(out.length, dstSize - 1) : 0;
    if (dst && dstSize > 0) {
      const p = Number(dst);
      for (let i = 0; i < n; i++) cpu.writeU8(p + i, out.charCodeAt(i) & 0xff);
      cpu.writeU8(p + n, 0);
    }
    return out.length;
  }

  function crtSnprintf(cpu) {
    return crtVsnprintf(cpu, arg(cpu, 0), arg(cpu, 1) >>> 0, arg(cpu, 2), 3);
  }
  function crtSprintf(cpu) {
    // sprintf(dst, fmt, ...) — treat as unbounded snprintf
    return crtVsnprintf(cpu, arg(cpu, 0), 0x10000, arg(cpu, 1), 2);
  }

  function writeMsg(cpu, ptr, msg) {
    if (!ptr) return;
    const p = Number(ptr);
    if (pe64) {
      cpu.writeU64(p + 0, msg.hwnd);
      cpu.writeU32(p + 8, msg.message);
      cpu.writeU64(p + 16, msg.wParam);
      cpu.writeU64(p + 24, msg.lParam);
      cpu.writeU32(p + 32, msg.time);
      cpu.writeU32(p + 36, msg.ptX);
      cpu.writeU32(p + 40, msg.ptY);
    } else {
      cpu.writeU32(p + 0, msg.hwnd >>> 0);
      cpu.writeU32(p + 4, msg.message >>> 0);
      cpu.writeU32(p + 8, msg.wParam >>> 0);
      cpu.writeU32(p + 12, msg.lParam >>> 0);
      cpu.writeU32(p + 16, msg.time >>> 0);
      cpu.writeU32(p + 20, msg.ptX >>> 0);
      cpu.writeU32(p + 24, msg.ptY >>> 0);
    }
  }

  function readRect(cpu, ptr) {
    const p = Number(ptr);
    return {
      left: cpu.readU32(p) | 0,
      top: cpu.readU32(p + 4) | 0,
      right: cpu.readU32(p + 8) | 0,
      bottom: cpu.readU32(p + 12) | 0,
    };
  }

  function writeRect(cpu, ptr, r) {
    const p = Number(ptr);
    cpu.writeU32(p, r.left | 0);
    cpu.writeU32(p + 4, r.top | 0);
    cpu.writeU32(p + 8, r.right | 0);
    cpu.writeU32(p + 12, r.bottom | 0);
  }

  function S(stdcallArgs, value = 0) {
    return { stdcall: stdcallArgs | 0, value: value >>> 0 };
  }

  function callWndProc(cpu, hwnd, message, wParam, lParam) {
    const proc = display.wndProc;
    if (!proc) return 0;
    // Save stack — WndProc may tail-jump to DefWindowProc (jmp not call).
    if (pe64) {
      const savedRsp = Number(cpu.rsp);
      cpu.rcx = Number(hwnd);
      cpu.rdx = message >>> 0;
      cpu.r8 = Number(wParam);
      cpu.r9 = Number(lParam);
      const r = runner.callEmulated(proc, 200000);
      cpu.rsp = savedRsp;
      cpu.esp = savedRsp >>> 0;
      return r;
    }
    const savedEsp = cpu.esp >>> 0;
    cpu.push32(lParam >>> 0);
    cpu.push32(wParam >>> 0);
    cpu.push32(message >>> 0);
    cpu.push32(hwnd >>> 0);
    const r = runner.callEmulated(proc, 200000);
    cpu.esp = savedEsp;
    return r;
  }

  function readClassName(cpu, ptr, wide = false) {
    // Class name can be atom (low word) or string pointer
    const v = Number(ptr);
    if (v > 0 && v < 0x10000) return `atom_${v}`;
    return wide ? readWString(cpu, ptr) : readCString(cpu, ptr);
  }

  // stdcall arity for 32-bit; pe64 ignores stdcall field
  const n32 = (n) => (pe64 ? 0 : n);

  const PRIMARY_MONITOR = 0x10001;
  const monitorRect = { left: 0, top: 0, right: 1920, bottom: 1080 };

  function fillMonitorInfo(cpu, lpmi) {
    const p = Number(lpmi);
    if (!p) return 0;
    const cb = cpu.readU32(p) >>> 0;
    if (cb < 40) return 0;
    writeRect(cpu, p + 4, monitorRect);
    writeRect(cpu, p + 20, monitorRect);
    cpu.writeU32(p + 36, 1); // MONITORINFOF_PRIMARY
    if (cb >= 104) {
      // MONITORINFOEXW.szDevice
      const name = "\\\\.\\DISPLAY1";
      for (let i = 0; i < Math.min(name.length, 31); i++) cpu.writeU16(p + 40 + i * 2, name.charCodeAt(i));
      cpu.writeU16(p + 40 + Math.min(name.length, 31) * 2, 0);
    } else if (cb >= 72) {
      const name = "\\\\.\\DISPLAY1";
      for (let i = 0; i < Math.min(name.length, 31); i++) cpu.writeU8(p + 40 + i, name.charCodeAt(i) & 0xff);
      cpu.writeU8(p + 40 + Math.min(name.length, 31), 0);
    }
    return 1;
  }

  // --- user32 ---
  Object.assign(api, {
    "user32::registerclassa": (cpu) => {
      const wc = Number(arg(cpu, 0));
      const wndProc = pe64 ? cpu.readU64(wc + 8) : cpu.readU32(wc + 4);
      const hbr = pe64 ? cpu.readU64(wc + 48) : cpu.readU32(wc + 28);
      const namePtr = pe64 ? cpu.readU64(wc + 64) : cpu.readU32(wc + 36);
      const name = readClassName(cpu, namePtr, false);
      display.registerClass(name, Number(wndProc), Number(hbr));
      return S(n32(1), 0x4000);
    },
    "user32::registerclassw": (cpu) => {
      const wc = Number(arg(cpu, 0));
      const wndProc = pe64 ? cpu.readU64(wc + 8) : cpu.readU32(wc + 4);
      const hbr = pe64 ? cpu.readU64(wc + 48) : cpu.readU32(wc + 28);
      const namePtr = pe64 ? cpu.readU64(wc + 64) : cpu.readU32(wc + 36);
      const name = readClassName(cpu, namePtr, true);
      display.registerClass(name, Number(wndProc), Number(hbr));
      return S(n32(1), 0x4000);
    },
    "user32::registerclassexa": (cpu) => api["user32::registerclassa"](cpu),
    "user32::registerclassexw": (cpu) => api["user32::registerclassw"](cpu),
    "user32::createwindowexa": (cpu) => {
      const className = readClassName(cpu, arg(cpu, 1), false);
      const title = readCString(cpu, arg(cpu, 2));
      const style = arg(cpu, 3) >>> 0;
      const x = arg(cpu, 4) | 0;
      const y = arg(cpu, 5) | 0;
      let w = arg(cpu, 6) | 0;
      let h = arg(cpu, 7) | 0;
      if (w <= 0) w = 640;
      if (h <= 0) h = 400;
      const clientW = Math.max(160, w - 16);
      const clientH = Math.max(120, h - 39);
      const hwnd = display.createWindow({
        className, title, x, y, w: clientW, h: clientH,
        hInstance: arg(cpu, 10), style,
      });
      runner.guiMode = true;
      if (display.hasGpuDemand() && display.contentDraws === 0) {
        display.showUnsupportedGraphicsNotice();
      }
      return S(n32(12), hwnd);
    },
    "user32::createwindowexw": (cpu) => {
      const className = readClassName(cpu, arg(cpu, 1), true);
      const title = readWString(cpu, arg(cpu, 2));
      const style = arg(cpu, 3) >>> 0;
      const x = arg(cpu, 4) | 0;
      const y = arg(cpu, 5) | 0;
      let w = arg(cpu, 6) | 0;
      let h = arg(cpu, 7) | 0;
      if (w <= 0) w = 640;
      if (h <= 0) h = 400;
      const clientW = Math.max(160, w - 16);
      const clientH = Math.max(120, h - 39);
      const hwnd = display.createWindow({
        className, title, x, y, w: clientW, h: clientH,
        hInstance: arg(cpu, 10), style,
      });
      runner.guiMode = true;
      if (display.hasGpuDemand() && display.contentDraws === 0) {
        display.showUnsupportedGraphicsNotice();
      }
      return S(n32(12), hwnd);
    },
    "user32::enumdisplaymonitors": (cpu) => {
      const hdc = arg(cpu, 0);
      const proc = Number(arg(cpu, 2));
      const data = arg(cpu, 3);
      if (!proc) return S(n32(4), 0);
      const rect = alloc(16);
      writeRect(cpu, rect, monitorRect);
      if (pe64) {
        const savedRsp = Number(cpu.rsp);
        cpu.rcx = PRIMARY_MONITOR;
        cpu.rdx = Number(hdc);
        cpu.r8 = rect;
        cpu.r9 = Number(data);
        runner.callEmulated(proc, 200000);
        cpu.rsp = savedRsp;
        cpu.esp = savedRsp >>> 0;
      } else {
        const savedEsp = cpu.esp >>> 0;
        cpu.push32(Number(data) >>> 0);
        cpu.push32(rect >>> 0);
        cpu.push32(Number(hdc) >>> 0);
        cpu.push32(PRIMARY_MONITOR);
        runner.callEmulated(proc, 200000);
        cpu.esp = savedEsp;
      }
      return S(n32(4), 1);
    },
    "user32::getmonitorinfow": (cpu) => S(n32(2), fillMonitorInfo(cpu, arg(cpu, 1))),
    "user32::getmonitorinfoa": (cpu) => S(n32(2), fillMonitorInfo(cpu, arg(cpu, 1))),
    "user32::monitorfromwindow": () => S(n32(2), PRIMARY_MONITOR),
    "user32::monitorfrompoint": () => S(n32(3), PRIMARY_MONITOR),
    "user32::monitorfromrect": () => S(n32(2), PRIMARY_MONITOR),
    "user32::getdpiformonitor": (cpu) => {
      // HRESULT GetDpiForMonitor(HMONITOR, MONITOR_DPI_TYPE, UINT*, UINT*)
      const dx = Number(arg(cpu, 2));
      const dy = Number(arg(cpu, 3));
      if (dx) cpu.writeU32(dx, 96);
      if (dy) cpu.writeU32(dy, 96);
      return 0; // S_OK
    },
    "user32::getdpiforwindow": () => S(n32(1), 96),
    "user32::getdpiforsystem": () => S(n32(0), 96),
    "user32::setprocessdpiaware": () => S(n32(0), 1),
    "user32::setprocessdpiawarenesscontext": () => S(n32(1), 1),
    "shcore::getdpiformonitor": (cpu) => api["user32::getdpiformonitor"](cpu),
    "shcore::setprocessdpiawareness": () => 0,
    "user32::createwindowa": (cpu) => {
      const className = readClassName(cpu, arg(cpu, 0));
      const title = readCString(cpu, arg(cpu, 1));
      const style = arg(cpu, 2) >>> 0;
      const w = Math.max(160, (arg(cpu, 5) | 0) - 16);
      const h = Math.max(120, (arg(cpu, 6) | 0) - 39);
      const hwnd = display.createWindow({
        className, title, x: arg(cpu, 3) | 0, y: arg(cpu, 4) | 0, w, h,
        hInstance: arg(cpu, 9), style,
      });
      runner.guiMode = true;
      if (display.hasGpuDemand() && display.contentDraws === 0) {
        display.showUnsupportedGraphicsNotice();
      }
      return S(n32(11), hwnd);
    },
    "user32::showwindow": (cpu) => {
      const nCmd = arg(cpu, 1) | 0;
      display.visible = nCmd !== 0;
      if (display.visible) display.requestPaint(arg(cpu, 0));
      display.present();
      return S(n32(2), 1);
    },
    "user32::updatewindow": (cpu) => {
      display.requestPaint(arg(cpu, 0));
      return S(n32(1), 1);
    },
    "user32::getmessagea": (cpu) => {
      const lpMsg = arg(cpu, 0);
      const hwnd = arg(cpu, 1) >>> 0;
      let msg = display.popMessage(hwnd);
      if (!msg) {
        display.idleYields++;
        display.present();
        if (display.quit) {
          msg = { hwnd: 0, message: WM_QUIT, wParam: display.quitCode, lParam: 0, time: 0, ptX: 0, ptY: 0 };
          writeMsg(cpu, lpMsg, msg);
          return S(n32(4), 0);
        }
        return "yield";
      }
      display.idleYields = 0;
      writeMsg(cpu, lpMsg, msg);
      if (msg.message === WM_QUIT) return S(n32(4), 0);
      return S(n32(4), 1);
    },
    "user32::getmessagew": (cpu) => api["user32::getmessagea"](cpu),
    "user32::peekmessagea": (cpu) => {
      const lpMsg = arg(cpu, 0);
      const hwnd = arg(cpu, 1) >>> 0;
      const remove = (arg(cpu, 4) >>> 0) & 1;
      const msg = display.peekMessage(hwnd, !!remove);
      if (!msg) {
        display.present();
        return S(n32(5), 0);
      }
      writeMsg(cpu, lpMsg, msg);
      return S(n32(5), 1);
    },
    "user32::peekmessagew": (cpu) => api["user32::peekmessagea"](cpu),
    "user32::translatemessage": () => S(n32(1), 1),
    "user32::dispatchmessagea": (cpu) => {
      const lpMsg = Number(arg(cpu, 0));
      let hwnd, message, wParam, lParam;
      if (pe64) {
        hwnd = cpu.readU64(lpMsg);
        message = cpu.readU32(lpMsg + 8);
        wParam = cpu.readU64(lpMsg + 16);
        lParam = cpu.readU64(lpMsg + 24);
      } else {
        hwnd = cpu.readU32(lpMsg);
        message = cpu.readU32(lpMsg + 4);
        wParam = cpu.readU32(lpMsg + 8);
        lParam = cpu.readU32(lpMsg + 12);
      }
      if (message === WM_QUIT) return S(n32(1), 0);
      return S(n32(1), callWndProc(cpu, hwnd, message, wParam, lParam));
    },
    "user32::dispatchmessagew": (cpu) => api["user32::dispatchmessagea"](cpu),
    "user32::defwindowproca": (cpu) => {
      const hwnd = arg(cpu, 0);
      const message = arg(cpu, 1) >>> 0;
      let r = 0;
      if (message === WM_CLOSE) display.post(hwnd, WM_DESTROY, 0, 0);
      else if (message === WM_DESTROY) display.postQuit(0);
      else if (message === WM_ERASEBKGND) { display.clear(display.bgColor); r = 1; }
      else if (message === WM_PAINT) { display.paintNeeded = false; display.present(); }
      return S(n32(4), r);
    },
    "user32::defwindowprocw": (cpu) => api["user32::defwindowproca"](cpu),
    "user32::postquitmessage": (cpu) => {
      display.postQuit(arg(cpu, 0) | 0);
      return S(n32(1), 0);
    },
    "user32::postmessagea": (cpu) => {
      display.post(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return S(n32(4), 1);
    },
    "user32::postmessagew": (cpu) => api["user32::postmessagea"](cpu),
    "user32::destroywindow": (cpu) => {
      display.post(arg(cpu, 0), WM_DESTROY, 0, 0);
      return S(n32(1), 1);
    },
    "user32::beginpaint": (cpu) => {
      const hwnd = arg(cpu, 0);
      const ps = Number(arg(cpu, 1));
      display.paintNeeded = false;
      const hdc = 0x3000;
      if (pe64) {
        cpu.writeU64(ps, hdc);
        cpu.writeU32(ps + 8, 1);
        cpu.writeU32(ps + 12, 0);
        cpu.writeU32(ps + 16, 0);
        cpu.writeU32(ps + 20, display.width);
        cpu.writeU32(ps + 24, display.height);
      } else {
        cpu.writeU32(ps, hdc);
        cpu.writeU32(ps + 4, 1);
        cpu.writeU32(ps + 8, 0);
        cpu.writeU32(ps + 12, 0);
        cpu.writeU32(ps + 16, display.width);
        cpu.writeU32(ps + 20, display.height);
      }
      void hwnd;
      return S(n32(2), hdc);
    },
    "user32::endpaint": () => {
      display.present();
      return S(n32(2), 1);
    },
    "user32::getclientrect": (cpu) => {
      writeRect(cpu, arg(cpu, 1), { left: 0, top: 0, right: display.width, bottom: display.height });
      return S(n32(2), 1);
    },
    "user32::getwindowrect": (cpu) => {
      writeRect(cpu, arg(cpu, 1), { left: 0, top: 0, right: display.width + 16, bottom: display.height + 39 });
      return S(n32(2), 1);
    },
    "user32::invalidaterect": (cpu) => {
      display.requestPaint(arg(cpu, 0));
      return S(n32(3), 1);
    },
    "user32::loadcursora": () => S(n32(2), 0x5000),
    "user32::loadcursorw": () => S(n32(2), 0x5000),
    "user32::loadicona": () => S(n32(2), 0x5001),
    "user32::loadiconw": () => S(n32(2), 0x5001),
    // GetCursorPos/ScreenToClient: user32 fallback assumed 1 stdcall arg, but
    // ScreenToClient is 2 — PVZ's load thread leaked stack every Sleep loop.
    "user32::getcursorpos": (cpu) => {
      const p = Number(arg(cpu, 0));
      if (p) {
        const x =
          display._mouseX != null ? display._mouseX | 0 : (display.width >> 1) || 400;
        const y =
          display._mouseY != null ? display._mouseY | 0 : (display.height >> 1) || 300;
        cpu.writeU32(p, x >>> 0);
        cpu.writeU32(p + 4, y >>> 0);
      }
      return S(n32(1), 1);
    },
    "user32::getasynckeystate": (cpu) => {
      const vk = arg(cpu, 0) & 0xff;
      // VK_LBUTTON=1, VK_RBUTTON=2, VK_MBUTTON=4
      const bit =
        vk === 1
          ? 1
          : vk === 2
            ? 2
            : vk === 4
              ? 4
              : 0;
      const down = bit ? ((display._mouseButtons | 0) & bit) !== 0 : false;
      // high bit set while down; low bit is "was pressed since last call" (approx)
      return S(n32(1), down ? 0x8001 : 0);
    },
    "user32::getkeystate": (cpu) => api["user32::getasynckeystate"](cpu),
    "user32::screentoclient": (cpu) => {
      const p = Number(arg(cpu, 1));
      if (p) {
        // Window at desktop origin in our soft DD path — screen == client.
        const x = cpu.readU32(p) | 0;
        const y = cpu.readU32(p + 4) | 0;
        cpu.writeU32(p, x >>> 0);
        cpu.writeU32(p + 4, y >>> 0);
      }
      return S(n32(2), 1);
    },
    "user32::clienttoscreen": (cpu) => {
      const p = Number(arg(cpu, 1));
      if (p) {
        const x = cpu.readU32(p) | 0;
        const y = cpu.readU32(p + 4) | 0;
        cpu.writeU32(p, x >>> 0);
        cpu.writeU32(p + 4, y >>> 0);
      }
      return S(n32(2), 1);
    },
    "winmm::timegettime": () => S(n32(0), (Date.now() & 0xffffffff) >>> 0),
    "winmm::timebeginperiod": () => S(n32(1), 0),
    "winmm::timeendperiod": () => S(n32(1), 0),
    "user32::setwindowtexta": (cpu) => {
      display.title = readCString(cpu, arg(cpu, 1));
      if (display.onTitle) display.onTitle(display.title);
      return S(n32(2), 1);
    },
    "user32::setwindowtextw": (cpu) => api["user32::setwindowtexta"](cpu),
    "user32::messageboxa": (cpu) => {
      const text = readCString(cpu, arg(cpu, 1));
      const caption = readCString(cpu, arg(cpu, 2));
      runner.writeConsole(`[MessageBox] ${caption}: ${text}\n`);
      display.title = caption || display.title;
      runner.guiMode = true;
      display.clear("#1a2332");
      display.drawText(text, 0, 0, display.width, display.height, DT_CENTER | DT_VCENTER | DT_SINGLELINE, "#fff");
      display.present();
      return S(n32(4), 1);
    },
    "user32::messageboxw": (cpu) => {
      const text = readWString(cpu, arg(cpu, 1));
      const caption = readWString(cpu, arg(cpu, 2));
      runner.writeConsole(`[MessageBox] ${caption}: ${text}\n`);
      display.title = caption || display.title;
      runner.guiMode = true;
      display.clear("#1a2332");
      display.drawText(text, 0, 0, display.width, display.height, DT_CENTER | DT_VCENTER | DT_SINGLELINE, "#fff");
      display.present();
      return S(n32(4), 1);
    },
    "user32::getdc": () => S(n32(1), 0x3000),
    "user32::releasedc": () => S(n32(2), 1),
    "user32::settimer": (cpu) => {
      const hwnd = arg(cpu, 0);
      const id = arg(cpu, 1);
      const ms = arg(cpu, 2);
      return S(n32(4), display.setTimer(hwnd, id, ms));
    },
    "user32::killtimer": (cpu) => S(n32(2), display.killTimer(arg(cpu, 0), arg(cpu, 1))),
    "user32::getsystemmetrics": (cpu) => {
      const idx = arg(cpu, 0) | 0;
      if (idx === 0) return S(n32(1), monitorRect.right); // SM_CXSCREEN
      if (idx === 1) return S(n32(1), monitorRect.bottom); // SM_CYSCREEN
      if (idx === 16) return S(n32(1), 1); // SM_CXFULLSCREEN-ish / SM_CXBORDER variants — keep 1+
      if (idx === 17) return S(n32(1), 1);
      if (idx === 76) return S(n32(1), 96); // SM_CXPADDEDBORDER-ish; SM_SAMEDISPLAYFORMAT=51
      if (idx === 80) return S(n32(1), 1); // SM_CMONITORS
      if (idx === 8193 /* SM_DIGITIZER? skip */) return S(n32(1), 0);
      return S(n32(1), idx >= 0 && idx < 90 ? 1 : 0);
    },
    "user32::drawtexta": (cpu) => {
      const textPtr = arg(cpu, 1);
      let count = arg(cpu, 2) | 0;
      const text =
        count < 0
          ? readCString(cpu, textPtr)
          : decodeLatin1Range(cpu, textPtr, Math.min(count, MAX_HOST_CHARS));
      const rc = readRect(cpu, arg(cpu, 3));
      const flags = arg(cpu, 4) >>> 0;
      display.drawText(text, rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top, flags, display.textColor);
      return S(n32(5), text.length);
    },
    "user32::drawtextw": (cpu) => api["user32::drawtexta"](cpu),
    "user32::fillrect": (cpu) => {
      const rc = readRect(cpu, arg(cpu, 1));
      const brush = arg(cpu, 2) >>> 0;
      const color = display.getBrushColor(brush);
      display.fillRect(rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top, color);
      return S(n32(3), 1);
    },
  });

  // --- gdi32 ---
  Object.assign(api, {
    "gdi32::createsolidbrush": (cpu) => S(n32(1), display.createBrush(arg(cpu, 0) >>> 0)),
    "gdi32::deleteobject": (cpu) => S(n32(1), display.deleteObject(arg(cpu, 0))),
    "gdi32::selectobject": (cpu) => {
      const hdc = arg(cpu, 0) >>> 0;
      const obj = arg(cpu, 1) >>> 0;
      if (!display._hdcSelected) display._hdcSelected = new Map();
      const prev = display._hdcSelected.get(hdc) || 0;
      display._hdcSelected.set(hdc, obj);
      return S(n32(2), prev);
    },
    "gdi32::setbkmode": (cpu) => {
      display.bkMode = arg(cpu, 1) | 0;
      return S(n32(2), 1);
    },
    "gdi32::settextcolor": (cpu) => {
      display.textColor = display.parseColor(arg(cpu, 1) >>> 0);
      return S(n32(2), 0);
    },
    "gdi32::setbkcolor": (cpu) => {
      display.bgColor = display.parseColor(arg(cpu, 1) >>> 0);
      return S(n32(2), 0);
    },
    "gdi32::textouta": (cpu) => {
      const x = arg(cpu, 1) | 0;
      const y = arg(cpu, 2) | 0;
      const textPtr = arg(cpu, 3);
      const count = Math.min(arg(cpu, 4) >>> 0, MAX_HOST_CHARS);
      const text = decodeLatin1Range(cpu, textPtr, count);
      display.drawText(text, x, y, display.width - x, 24, 0, display.textColor);
      return S(n32(5), 1);
    },
    "gdi32::patblt": (cpu) => {
      const x = arg(cpu, 1) | 0, y = arg(cpu, 2) | 0, w = arg(cpu, 3) | 0, h = arg(cpu, 4) | 0;
      display.fillRect(x, y, w, h, display.bgColor);
      return S(n32(6), 1);
    },
    "gdi32::rectangle": (cpu) => {
      const l = arg(cpu, 1) | 0, t = arg(cpu, 2) | 0, r = arg(cpu, 3) | 0, b = arg(cpu, 4) | 0;
      display.fillRect(l, t, r - l, b - t, display.textColor);
      return S(n32(5), 1);
    },
    "gdi32::getstockobject": (cpu) => S(n32(1), 0x6000 + (arg(cpu, 0) | 0)),
    "gdi32::createcompatibledc": () => {
      const hdc = display.nextGdi++;
      if (!display._hdcSelected) display._hdcSelected = new Map();
      display._hdcSelected.set(hdc, 0);
      return S(n32(1), hdc);
    },
    "gdi32::deletedc": (cpu) => {
      display._hdcSelected?.delete(arg(cpu, 0) >>> 0);
      return S(n32(1), 1);
    },
    // CreateDIBSection(hdc, pbmi, usage, ppvBits, hSection, offset) — PopCap
    // DDImage::CommitBits / windowed present uses DIB sections + BitBlt.
    "gdi32::createdibsection": (cpu) => {
      const bmi = Number(arg(cpu, 1)) >>> 0;
      const ppvBits = Number(arg(cpu, 3)) >>> 0;
      if (!bmi) return S(n32(6), 0);
      const w = cpu.readU32(bmi + 4) | 0;
      const hRaw = cpu.readU32(bmi + 8) | 0;
      const h = Math.abs(hRaw) | 0;
      const bpp = cpu.readU16(bmi + 14) || 32;
      if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return S(n32(6), 0);
      const stride = ((w * ((bpp / 8) | 0) + 3) & ~3) >>> 0;
      const nbytes = (stride * h) >>> 0;
      const bits = alloc(nbytes);
      for (let i = 0; i < nbytes; i++) cpu.writeU8(bits + i, 0);
      if (ppvBits) cpu.writeU32(ppvBits, bits >>> 0);
      const handle = display.nextGdi++;
      display.gdiObjects.set(handle, {
        type: "dib",
        bits: bits >>> 0,
        width: w,
        height: h,
        bpp,
        stride,
        topDown: hRaw < 0,
      });
      return S(n32(6), handle);
    },
    "gdi32::bitblt": (cpu) => {
      display.blitCalls++;
      // BitBlt(hdcDst, x, y, cx, cy, hdcSrc, x1, y1, rop)
      const hdcDst = arg(cpu, 0) >>> 0;
      const dx = arg(cpu, 1) | 0;
      const dy = arg(cpu, 2) | 0;
      const cx = arg(cpu, 3) | 0;
      const cy = arg(cpu, 4) | 0;
      const hdcSrc = arg(cpu, 5) >>> 0;
      const sx = arg(cpu, 6) | 0;
      const sy = arg(cpu, 7) | 0;
      const srcSel = display._hdcSelected?.get(hdcSrc) >>> 0;
      const dstSel = display._hdcSelected?.get(hdcDst) >>> 0;
      const copyFrom = display.gdiObjects.get(srcSel);
      const dstObj = display.gdiObjects.get(dstSel);
      if (copyFrom?.type === "dib" && copyFrom.bits && cx > 0 && cy > 0) {
        const bpp = (copyFrom.bpp / 8) | 0;
        if (bpp === 4 || bpp === 3) {
          for (let y = 0; y < cy; y++) {
            for (let x = 0; x < cx; x++) {
              const srcY = copyFrom.topDown ? sy + y : copyFrom.height - 1 - (sy + y);
              if (srcY < 0 || srcY >= copyFrom.height) continue;
              const si = copyFrom.bits + srcY * copyFrom.stride + (sx + x) * bpp;
              const b = cpu.readU8(si);
              const g = cpu.readU8(si + 1);
              const r = cpu.readU8(si + 2);
              if (dstObj?.type === "dib" && dstObj.bits) {
                const dstY = dstObj.topDown ? dy + y : dstObj.height - 1 - (dy + y);
                if (dstY < 0 || dstY >= dstObj.height) continue;
                const dbpp = (dstObj.bpp / 8) | 0;
                const di = dstObj.bits + dstY * dstObj.stride + (dx + x) * dbpp;
                cpu.writeU8(di, b);
                cpu.writeU8(di + 1, g);
                cpu.writeU8(di + 2, r);
                if (dbpp >= 4) cpu.writeU8(di + 3, 0xff);
              } else {
                // COLORREF is 0x00BBGGRR
                display.fillRect?.(dx + x, dy + y, 1, 1, (r & 0xff) | ((g & 0xff) << 8) | ((b & 0xff) << 16));
              }
            }
          }
          if (!dstObj || dstObj.type !== "dib") {
            display.contentDraws = (display.contentDraws | 0) + 1;
            display.present?.();
          }
        }
      }
      return S(n32(9), 1);
    },
    "gdi32::stretchblt": (cpu) => api["gdi32::bitblt"](cpu),
  });

  // Common kernel32 stdcall used by GUI CRT
  api["kernel32::getstartupinfoa"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    for (let i = 0; i < (pe64 ? 104 : 68); i++) cpu.writeU8(p + i, cpu.readU8(mem.startupInfo + i));
    return S(n32(1), 0);
  };
  api["kernel32::getstartupinfow"] = (cpu) => api["kernel32::getstartupinfoa"](cpu);
  api["kernel32::isdbcsleadbyte"] = (cpu) => S(n32(1), 0);

  // ---- HostGL: WGL / OpenGL → WebGL2 (shaders, buffers, textures, draw) ----
  const glStubs = createOpenGLStubs(runner, {
    arg,
    pe64,
    writePtr,
    alloc,
    S,
    n32,
    readCString,
  });
  runner._glStubs = glStubs;
  Object.assign(api, glStubs.api);

  // ---- DirectDraw software path (PopCap / SexyApp) ----
  const ddStubs = createDDrawStubs(runner, {
    arg,
    pe64,
    alloc,
    ret,
    S,
    n32,
    display,
  });
  Object.assign(api, ddStubs.api);

  // ---- DirectSound (PopCap SoundManager init) ----
  const dsStubs = createDSoundStubs(runner, { arg, pe64, alloc, ret });
  Object.assign(api, dsStubs.api);

  function loadGpuOrModule(name, wide) {
    const gpu = classifyGraphicsLibrary(name);
    if (gpu === "opengl32" || gpu === "glu32") {
      display.noteGpuLibrary(gpu);
      if (!runner._gpuLibLogged) {
        runner._gpuLibLogged = true;
        runner.writeConsole(`[graphics] HostGL: loading ${gpu} (WebGL — shaders/buffers/textures/draw)\n`);
      }
      return glStubs.installFakeModule();
    }
    if (gpu) {
      display.noteGpuLibrary(gpu);
      if (!runner._gpuLibLogged) {
        runner._gpuLibLogged = true;
        runner.writeConsole(
          `[graphics] “${gpu}” is not emulated yet (D3D/Vulkan). OpenGL via HostGL is the current path.\n`
        );
      }
      // Keep loaders alive; GetProcAddress will return 0 for missing D3D exports.
      return alloc(0x1000);
    }
    const base = runner.loadLibrary(name);
    if (!base && wide) runner.writeConsole(`[LoadLibraryW failed: ${name}]\n`);
    return base || 0;
  }

  // CRT / security-cookie probes (often missing earlier in the table)
  api["kernel32::encodepointer"] = (cpu) => ret(1, Number(arg(cpu, 0)) >>> 0);
  api["kernel32::decodepointer"] = (cpu) => ret(1, Number(arg(cpu, 0)) >>> 0);
  api["kernel32::interlockedincrement"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    const v = ((p ? cpu.readU32(p) : 0) + 1) >>> 0;
    if (p) cpu.writeU32(p, v);
    return ret(1, v);
  };
  api["kernel32::interlockeddecrement"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    const v = ((p ? cpu.readU32(p) : 0) - 1) >>> 0;
    if (p) cpu.writeU32(p, v);
    return ret(1, v);
  };
  api["kernel32::interlockedexchange"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    const v = arg(cpu, 1) >>> 0;
    const old = p ? cpu.readU32(p) >>> 0 : 0;
    if (p) cpu.writeU32(p, v);
    return ret(2, old);
  };
  api["kernel32::interlockedcompareexchange"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    const exchange = arg(cpu, 1) >>> 0;
    const comparand = arg(cpu, 2) >>> 0;
    const old = p ? cpu.readU32(p) >>> 0 : 0;
    if (p && old === comparand) cpu.writeU32(p, exchange);
    return ret(3, old);
  };
  api["kernel32::interlockedexchangeadd"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    const add = arg(cpu, 1) >>> 0;
    const old = p ? cpu.readU32(p) >>> 0 : 0;
    if (p) cpu.writeU32(p, (old + add) >>> 0);
    return ret(2, old);
  };
  // Fiber-local storage — map onto the same slot space as TLS for CRT init
  if (!mem.nextFls) mem.nextFls = 0x100;
  if (!mem.flsSlots) mem.flsSlots = new Map();
  api["kernel32::flsalloc"] = (cpu) => {
    void arg(cpu, 0); // callback ignored
    const idx = mem.nextFls++;
    mem.flsSlots.set(idx, 0);
    return ret(1, idx);
  };
  api["kernel32::flsfree"] = (cpu) => {
    mem.flsSlots.delete(arg(cpu, 0) >>> 0);
    return ret(1, 1);
  };
  api["kernel32::flsgetvalue"] = (cpu) => ret(1, mem.flsSlots.get(arg(cpu, 0) >>> 0) || 0);
  api["kernel32::flssetvalue"] = (cpu) => {
    mem.flsSlots.set(arg(cpu, 0) >>> 0, arg(cpu, 1));
    return ret(2, 1);
  };
  api["kernel32::gettickcount"] = (cpu) => {
    // Yield to guest workers on pe32 spin-wait loops (PVZ load thread).
    if (!sync.current && !sync.pumping && findRunnableThread()) {
      sync._tickPump = (sync._tickPump | 0) + 1;
      const every = sync._pvzLoadForced ? 0x03 : 0xff;
      if ((sync._tickPump & every) === 0) {
        if (sync._pvzLoadForced) pumpPvzLoadThread(cpu, 400000);
        else pumpOneThread(cpu, 12000);
      }
    }
    return ret(0, (Date.now() & 0xffffffff) >>> 0);
  };
  api["kernel32::gettickcount64"] = (cpu) => api["kernel32::gettickcount"](cpu);
  api["kernel32::queryperformancecounter"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    if (p) {
      const t = BigInt(Date.now()) * 10000n;
      cpu.writeU32(p, Number(t & 0xffffffffn));
      cpu.writeU32(p + 4, Number((t >> 32n) & 0xffffffffn));
    }
    if (!sync.current && !sync.pumping && findRunnableThread()) {
      sync._qpcPump = (sync._qpcPump | 0) + 1;
      const every = sync._pvzLoadForced ? 0x01 : 0x7f;
      if ((sync._qpcPump & every) === 0) {
        if (sync._pvzLoadForced) pumpPvzLoadThread(cpu, 400000);
        else pumpOneThread(cpu, 12000);
      }
    }
    return ret(1, 1);
  };
  api["kernel32::queryperformancefrequency"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    if (p) {
      cpu.writeU32(p, 10000000);
      cpu.writeU32(p + 4, 0);
    }
    return ret(1, 1);
  };
  api["kernel32::getsystemtimeasfiletime"] = (cpu) => {
    const p = Number(arg(cpu, 0));
    if (p) {
      // FILETIME = 100ns since 1601; approximate from Unix epoch
      const t = BigInt(Date.now()) * 10000n + 116444736000000000n;
      cpu.writeU32(p, Number(t & 0xffffffffn));
      cpu.writeU32(p + 4, Number((t >> 32n) & 0xffffffffn));
    }
    return ret(1, 0);
  };

  // pe32 WINAPI: ensure common kernel32 CRT imports clean their stack args.
  // Later duplicate keys in `api` win; wrap whatever survived.
  if (!pe64) {
    const stdcallArity = {
      "kernel32::getprocaddress": 2,
      "kernel32::getmodulehandlea": 1,
      "kernel32::getmodulehandlew": 1,
      "kernel32::loadlibrarya": 1,
      "kernel32::loadlibraryw": 1,
      "kernel32::loadlibraryexa": 3,
      "kernel32::loadlibraryexw": 3,
      "kernel32::freelibrary": 1,
      "kernel32::encodepointer": 1,
      "kernel32::decodepointer": 1,
      "kernel32::flsalloc": 1,
      "kernel32::flsfree": 1,
      "kernel32::flsgetvalue": 1,
      "kernel32::flssetvalue": 2,
      "kernel32::interlockedincrement": 1,
      "kernel32::interlockeddecrement": 1,
      "kernel32::interlockedexchange": 2,
      "kernel32::interlockedcompareexchange": 3,
      "kernel32::interlockedexchangeadd": 2,
      "kernel32::tlsalloc": 0,
      "kernel32::tlsfree": 1,
      "kernel32::tlsgetvalue": 1,
      "kernel32::tlssetvalue": 2,
      "kernel32::getsystemtimeasfiletime": 1,
      "kernel32::gettickcount": 0,
      "kernel32::gettickcount64": 0,
      "kernel32::getcurrentprocessid": 0,
      "kernel32::getcurrentthreadid": 0,
      "kernel32::getcurrentprocess": 0,
      "kernel32::getcurrentthread": 0,
      "kernel32::queryperformancecounter": 1,
      "kernel32::queryperformancefrequency": 1,
      "kernel32::getstartupinfoa": 1,
      "kernel32::getstartupinfow": 1,
      "kernel32::heapcreate": 3,
      "kernel32::heapdestroy": 1,
      "kernel32::heapalloc": 3,
      "kernel32::heaprealloc": 4,
      "kernel32::heapfree": 3,
      "kernel32::heapsize": 3,
      "kernel32::getprocessheap": 0,
      "kernel32::getstdhandle": 1,
      "kernel32::getfiletype": 1,
      "kernel32::sethandlecount": 1,
      "kernel32::setfilepointer": 4,
      "kernel32::setfilepointerex": 5,
      "kernel32::getfilesize": 2,
      "kernel32::getfilesizeex": 2,
      "kernel32::readfile": 5,
      "kernel32::writefile": 5,
      "kernel32::createfilea": 7,
      "kernel32::createfilew": 7,
      "kernel32::closehandle": 1,
      "kernel32::findfirstfilew": 2,
      "kernel32::findnextfilew": 2,
      "kernel32::findclose": 1,
      "kernel32::createdirectorya": 2,
      "kernel32::createdirectoryw": 2,
      "kernel32::createthread": 6,
      "kernel32::resumethread": 1,
      "kernel32::suspendthread": 1,
      "kernel32::terminatethread": 2,
      "kernel32::exitthread": 1,
      "kernel32::getexitcodethread": 2,
      "kernel32::getcommandlinea": 0,
      "kernel32::getcommandlinew": 0,
      "kernel32::getenvironmentstringsw": 0,
      "kernel32::freeenvironmentstringsw": 1,
      "kernel32::widechartomultibyte": 8,
      "kernel32::multibytetowidechar": 6,
      "kernel32::getacp": 0,
      "kernel32::getmodulefilenamea": 3,
      "kernel32::getmodulefilenamew": 3,
      "kernel32::getcurrentdirectorya": 2,
      "kernel32::getcurrentdirectoryw": 2,
      "kernel32::setcurrentdirectorya": 1,
      "kernel32::setcurrentdirectoryw": 1,
      "kernel32::getfullpathnamea": 4,
      "kernel32::getfullpathnamew": 4,
      "kernel32::getlongpathnamew": 3,
      "kernel32::setunhandledexceptionfilter": 1,
      "kernel32::globalalloc": 2,
      "kernel32::globalfree": 1,
      "kernel32::globallock": 1,
      "kernel32::globalunlock": 1,
      "kernel32::sleep": 1,
      "kernel32::setlasterror": 1,
      "kernel32::getlasterror": 0,
      "kernel32::isdebuggerpresent": 0,
      "kernel32::setunhandledexceptionfilter": 1,
      "kernel32::initializecriticalsection": 1,
      "kernel32::initializecriticalsectionandspincount": 2,
      "kernel32::initializecriticalsectionex": 3,
      "kernel32::entercriticalsection": 1,
      "kernel32::leavecriticalsection": 1,
      "kernel32::deletecriticalsection": 1,
    };
    for (const [key, nArgs] of Object.entries(stdcallArity)) {
      if (typeof api[key] === "function") api[key] = wrapStdcall(nArgs, api[key]);
    }
  }

  // Index stubs under normalizeKey so mangled C++ names (mixed case) still match.
  const apiByKey = Object.create(null);
  for (const [k, v] of Object.entries(api)) {
    apiByKey[k.toLowerCase().replace(/\.dll/g, "")] = v;
  }

  return {
    initMemory,
    allocGuest: alloc,
    /** Guest address for MSVC data exports (cout/cin/locale::id), or 0. */
    resolveData(dll, fn) {
      const key = normalizeKey(dll, fn);
      return dataImports.get(key) || 0;
    },
    resolve(dll, fn) {
      const key = normalizeKey(dll, fn);
      if (dataImports.has(key)) return null; // caller must use resolveData
      if (apiByKey[key]) return apiByKey[key];
      if (api[key]) return api[key];
      // msvcrt.dll symbols often match UCRT API-set exports 1:1
      if (key.startsWith("msvcrt::")) {
        const short = key.slice("msvcrt::".length);
        const ucrtMods = [
          "api-ms-win-crt-heap-l1-1-0",
          "api-ms-win-crt-runtime-l1-1-0",
          "api-ms-win-crt-stdio-l1-1-0",
          "api-ms-win-crt-string-l1-1-0",
          "api-ms-win-crt-math-l1-1-0",
          "api-ms-win-crt-locale-l1-1-0",
          "api-ms-win-crt-environment-l1-1-0",
          "api-ms-win-crt-private-l1-1-0",
          "api-ms-win-crt-time-l1-1-0",
          "api-ms-win-crt-filesystem-l1-1-0",
          "vcruntime140",
        ];
        for (const mod of ucrtMods) {
          const hit = apiByKey[`${mod}::${short}`];
          if (hit) return hit;
        }
        // Safe defaults for remaining CRT odds-and-ends Godot probes.
        if (/^(sin|cos|tan|sqrt|fabs|floor|ceil|pow|log|exp|fmod|atan2|ldexp|frexp|modf)/.test(short)) {
          return () => 0;
        }
        if (/^(feof|ferror|fflush|fclose|fopen|fread|fwrite|fseek|ftell|rewind|setvbuf|setbuf)/.test(short)) {
          return () => 0;
        }
        if (/^_?fputc$|^putc$|^putchar$|^fputs$|^fgets$|^getc$|^ungetc$/.test(short)) return () => 0;
        if (/^is(alnum|alpha|digit|space|xdigit|wctype|wspace)$/.test(short)) {
          return (cpu) => {
            const c = arg(cpu, 0) & 0xff;
            if (short.includes("digit")) return c >= 48 && c <= 57 ? 1 : 0;
            if (short.includes("space")) return c === 32 || (c >= 9 && c <= 13) ? 1 : 0;
            if (short.includes("alpha")) return ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) ? 1 : 0;
            return 0;
          };
        }
      }
      // OpenGL entry points often use exact camelCase in the IAT
      if (/^opengl32::/i.test(key)) {
        const addr = glStubs.resolveProc(fn);
        if (addr) {
          return (cpu) => {
            const info = runner.importMap.get(runner.pe64 ? addr : addr >>> 0);
            return info ? info.handler(cpu) : 0;
          };
        }
      }
      if (/^user32::|^gdi32::/.test(key)) {
        // Unknown GUI import: stdcall-safe no-op (assume ≤4 args)
        if (/destroy|delete|release|show|update|enable|invalidate/.test(key)) return () => S(n32(2), 1);
        return () => S(n32(1), 0);
      }
      if (/^advapi32::/.test(key)) {
        // Never return a bare 0 — pe32 stdcall must clean args.
        if (/regcreatekey/.test(key)) return () => ret(9, 0);
        if (/regsetvalue|regqueryvalue/.test(key)) return () => ret(6, 2);
        if (/regopenkeyex/.test(key)) return () => ret(5, 2);
        if (/regopenkey/.test(key)) return () => ret(3, 2);
        if (/regclose|regdelete/.test(key)) return () => ret(2, 0);
        return () => ret(4, 0);
      }
      return () => 0;
    },
  };
}
