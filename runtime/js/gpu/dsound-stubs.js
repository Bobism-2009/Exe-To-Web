/**
 * Minimal DirectSound stubs for PopCap / SexyApp (Plants vs. Zombies).
 * Enough for init: DirectSoundCreate → SetCooperativeLevel → CreateSoundBuffer.
 * COM methods are stdcall with `this` as the first stack arg.
 */

const DS_OK = 0;
const DSERR_INVALIDPARAM = 0x80070057;
const DSERR_NODRIVER = 0x88780078;

/**
 * @param {object} runner
 * @param {{ arg: Function, pe64: boolean, alloc: Function, ret: Function }} ctx
 */
export function createDSoundStubs(runner, ctx) {
  const { arg, pe64, alloc, ret } = ctx;
  if (pe64) {
    return { api: {} };
  }

  /** @type {Map<number, any>} */
  const objects = new Map();
  let vtableDS = 0;
  let vtableBuf = 0;

  function comRet(nArgs, value) {
    return ret(nArgs + 1, value >>> 0);
  }

  function installMethod(handler) {
    const addr = runner.nextStub;
    runner.nextStub += 32;
    runner.importMap.set(addr >>> 0, {
      dll: "dsound.dll",
      fn: "IDirectSound_method",
      handler,
    });
    return addr >>> 0;
  }

  function makeObject(kind, extra = {}) {
    ensureVtables();
    const vt = kind === "buffer" ? vtableBuf : vtableDS;
    const ptr = alloc(64);
    const cpu = runner.cpu;
    for (let i = 0; i < 64; i++) cpu.writeU8(ptr + i, 0);
    cpu.writeU32(ptr, vt);
    const obj = { kind, ptr, ref: 1, hwnd: 0, level: 0, ...extra };
    objects.set(ptr >>> 0, obj);
    return obj;
  }

  function getThis(cpu) {
    return objects.get(arg(cpu, 0) >>> 0) || null;
  }

  function ensureVtables() {
    if (vtableDS) return;
    // IDirectSound
    const dsMethods = [
      dsQueryInterface,
      dsAddRef,
      dsRelease,
      dsCreateSoundBuffer,
      dsGetCaps,
      dsDuplicateSoundBuffer,
      dsSetCooperativeLevel,
      dsCompact,
      dsGetSpeakerConfig,
      dsSetSpeakerConfig,
      dsInitialize,
    ];
    vtableDS = alloc(dsMethods.length * 4);
    for (let i = 0; i < dsMethods.length; i++) {
      runner.cpu.writeU32(vtableDS + i * 4, installMethod(dsMethods[i]));
    }

    // IDirectSoundBuffer — generous stub table
    const bufMethods = new Array(24).fill(bufStubOk);
    bufMethods[0] = bufQueryInterface;
    bufMethods[1] = bufAddRef;
    bufMethods[2] = bufRelease;
    bufMethods[3] = bufGetCaps;
    bufMethods[8] = bufLock;
    bufMethods[11] = bufPlay;
    bufMethods[15] = bufSetCurrentPosition;
    bufMethods[16] = bufSetFormat;
    bufMethods[17] = bufSetVolume;
    bufMethods[18] = bufSetPan;
    bufMethods[19] = bufSetFrequency;
    bufMethods[21] = bufStop;
    bufMethods[22] = bufUnlock;
    bufMethods[23] = bufRestore;
    vtableBuf = alloc(bufMethods.length * 4);
    for (let i = 0; i < bufMethods.length; i++) {
      runner.cpu.writeU32(vtableBuf + i * 4, installMethod(bufMethods[i]));
    }
  }

  function dsQueryInterface(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DSERR_INVALIDPARAM);
    self.ref++;
    cpu.writeU32(out, self.ptr);
    return comRet(2, DS_OK);
  }
  function dsAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function dsRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function dsCreateSoundBuffer(cpu) {
    const self = getThis(cpu);
    const desc = Number(arg(cpu, 1));
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(3, DSERR_INVALIDPARAM);
    let bytes = 0x10000;
    if (desc) {
      // DSBUFFERDESC: dwSize, dwFlags, dwBufferBytes at +8
      const sz = cpu.readU32(desc + 8) >>> 0;
      if (sz > 0 && sz < 0x1000000) bytes = sz;
    }
    const buf = makeObject("buffer", { bytes, pixels: alloc(bytes) });
    cpu.writeU32(out, buf.ptr);
    if (!runner._dsCreateBufLogged) {
      runner._dsCreateBufLogged = true;
      runner.writeConsole(`[dsound] CreateSoundBuffer ${bytes} bytes\n`);
    }
    // Safe point to turn on x86 JIT (CRT/DD init is done).
    // Main must JIT too: workers-only left the UI thread interpreting on WASM
    // memory after the first worker compile, at ~150 steps/ms, never reaching
    // LoadingThreadProc in a reasonable time.
    // Also restore empty-list jz patches so font CharList defines work.
    if (typeof runner.restorePopCapEmptyListLoops === "function") {
      runner.restorePopCapEmptyListLoops();
    }
    if (runner.cpu && runner.cpu.jitEnabled) {
      runner.cpu.jitReady = true;
      runner.cpu.jitWorkersOnly = false;
      if (typeof runner.cpu.ensureJit === "function") runner.cpu.ensureJit();
      try {
        runner.cpu.jit?.ensureWasmMemory?.();
      } catch (_) {
        /* grow/attach best-effort */
      }
      runner.writeConsole("[jit] enabled after DirectSound init (main+workers)\n");
    }
    return comRet(3, DS_OK);
  }
  function dsGetCaps(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) {
      const size = cpu.readU32(out) >>> 0 || 96;
      for (let i = 4; i < Math.min(size, 96); i++) cpu.writeU8(out + i, 0);
      cpu.writeU32(out, size);
      cpu.writeU32(out + 4, 0x00000001); // DSCAPS_PRIMARYMONO-ish
      cpu.writeU32(out + 8, 2); // dwMinSecondarySampleRate
      cpu.writeU32(out + 12, 48000);
    }
    return comRet(1, DS_OK);
  }
  function dsDuplicateSoundBuffer(cpu) {
    const out = Number(arg(cpu, 2));
    if (!out) return comRet(2, DSERR_INVALIDPARAM);
    const buf = makeObject("buffer", { bytes: 0x1000, pixels: alloc(0x1000) });
    cpu.writeU32(out, buf.ptr);
    return comRet(2, DS_OK);
  }
  function dsSetCooperativeLevel(cpu) {
    const self = getThis(cpu);
    const hwnd = Number(arg(cpu, 1));
    const level = Number(arg(cpu, 2));
    if (self) {
      self.hwnd = hwnd;
      self.level = level;
    }
    if (!runner._dsCoopLogged) {
      runner._dsCoopLogged = true;
      runner.writeConsole(`[dsound] SetCooperativeLevel hwnd=0x${(hwnd >>> 0).toString(16)} level=0x${(level >>> 0).toString(16)}\n`);
    }
    return comRet(2, DS_OK);
  }
  function dsCompact(cpu) {
    void cpu;
    return comRet(0, DS_OK);
  }
  function dsGetSpeakerConfig(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, 4); // DSSPEAKER_STEREO
    return comRet(1, DS_OK);
  }
  function dsSetSpeakerConfig(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function dsInitialize(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }

  function bufQueryInterface(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DSERR_INVALIDPARAM);
    self.ref++;
    cpu.writeU32(out, self.ptr);
    return comRet(2, DS_OK);
  }
  function bufAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function bufRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function bufGetCaps(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 1));
    if (out) {
      cpu.writeU32(out, 20);
      cpu.writeU32(out + 4, 0);
      cpu.writeU32(out + 8, self?.bytes || 0);
      cpu.writeU32(out + 12, 0);
      cpu.writeU32(out + 16, 0);
    }
    return comRet(1, DS_OK);
  }
  function bufLock(cpu) {
    const self = getThis(cpu);
    const write1 = Number(arg(cpu, 3));
    const len1 = Number(arg(cpu, 4));
    const write2 = Number(arg(cpu, 5));
    const len2 = Number(arg(cpu, 6));
    if (!self) return comRet(7, DSERR_INVALIDPARAM);
    if (!self.pixels) self.pixels = alloc(self.bytes || 0x1000);
    if (write1) cpu.writeU32(write1, self.pixels);
    if (len1) cpu.writeU32(len1, self.bytes || 0x1000);
    if (write2) cpu.writeU32(write2, 0);
    if (len2) cpu.writeU32(len2, 0);
    return comRet(7, DS_OK);
  }
  function bufUnlock(cpu) {
    void cpu;
    return comRet(4, DS_OK);
  }
  function bufPlay(cpu) {
    void cpu;
    return comRet(3, DS_OK);
  }
  function bufStop(cpu) {
    void cpu;
    return comRet(0, DS_OK);
  }
  function bufSetCurrentPosition(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function bufSetFormat(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function bufSetVolume(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function bufSetPan(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function bufSetFrequency(cpu) {
    void cpu;
    return comRet(1, DS_OK);
  }
  function bufRestore(cpu) {
    void cpu;
    return comRet(0, DS_OK);
  }
  function bufStubOk(cpu) {
    void cpu;
    return comRet(4, DS_OK);
  }

  function directSoundCreate(cpu) {
    // HRESULT DirectSoundCreate(LPCGUID, LPDIRECTSOUND*, LPUNKNOWN)
    const out = Number(arg(cpu, 1));
    if (!out) return ret(3, DSERR_INVALIDPARAM);
    const ds = makeObject("dsound");
    cpu.writeU32(out, ds.ptr);
    runner.writeConsole("[dsound] DirectSoundCreate OK\n");
    return ret(3, DS_OK);
  }

  function directSoundCreate8(cpu) {
    // Same shape as Create for our purposes
    const out = Number(arg(cpu, 1));
    if (!out) return ret(3, DSERR_INVALIDPARAM);
    const ds = makeObject("dsound");
    cpu.writeU32(out, ds.ptr);
    runner.writeConsole("[dsound] DirectSoundCreate8 OK\n");
    return ret(3, DS_OK);
  }

  void DSERR_NODRIVER;

  const api = {
    "dsound::directsoundcreate": directSoundCreate,
    "dsound::directsoundcreate8": directSoundCreate8,
    "dsound::directsoundenumeratea": () => ret(2, DS_OK),
    "dsound::directsoundenumeratew": () => ret(2, DS_OK),
  };

  return { api };
}
