/**
 * Software DirectDraw stubs for PopCap / SexyApp (Plants vs. Zombies).
 * COM methods are stdcall with `this` as the first stack arg (not thiscall).
 */

const DD_OK = 0;
const DDERR_GENERIC = 0x80004005;
const DDERR_INVALIDPARAMS = 0x80070057;
const DDSCAPS_PRIMARYSURFACE = 0x00000200;
const DDSCAPS_BACKBUFFER = 0x00000004;
const DDSCAPS_FLIP = 0x00000010;
const DDSCAPS_SYSTEMMEMORY = 0x00000800;
const DDSCL_NORMAL = 0x00000008;
const DDSCL_FULLSCREEN = 0x00000001;
const DDSD_CAPS = 0x00000001;
const DDSD_HEIGHT = 0x00000002;
const DDSD_WIDTH = 0x00000004;
const DDSD_PITCH = 0x00000008;
const DDSD_PIXELFORMAT = 0x00001000;
const DDSD_BACKBUFFERCOUNT = 0x00000020;
const DDPF_RGB = 0x00000040;

function guidEqual(cpu, ptr, bytes) {
  if (!ptr) return false;
  for (let i = 0; i < 16; i++) {
    if (cpu.readU8(ptr + i) !== bytes[i]) return false;
  }
  return true;
}

// From ddraw.h (mixed-endian GUID layout)
const IID_IUnknown = [
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
];
const IID_IDirectDraw = [
  0x80, 0xdb, 0x14, 0x6c, 0x33, 0xa7, 0xce, 0x11, 0xa5, 0x21, 0x00, 0x20, 0xaf, 0x0b, 0xe5, 0x60,
];
const IID_IDirectDraw2 = [
  0xe0, 0xf3, 0xa6, 0xb3, 0x43, 0x2b, 0xcf, 0x11, 0xa2, 0xde, 0x00, 0xaa, 0x00, 0xb9, 0x33, 0x56,
];
const IID_IDirectDraw4 = [
  0x9a, 0x50, 0x59, 0x9c, 0xbd, 0x39, 0xd1, 0x11, 0x8c, 0x4a, 0x00, 0xc0, 0x4f, 0xd9, 0x30, 0xc5,
];
const IID_IDirectDraw7 = [
  0xc0, 0x65, 0xe6, 0x15, 0x9c, 0x3b, 0xd2, 0x11, 0xb9, 0x2f, 0x00, 0x60, 0x97, 0x97, 0xea, 0x5b,
];
const DD_IIDS = [IID_IUnknown, IID_IDirectDraw, IID_IDirectDraw2, IID_IDirectDraw4, IID_IDirectDraw7];
// IID_IDirect3D7 — PopCap QIs this off DD7; we return a stub that refuses devices (2D fallback).
const IID_IDirect3D7 = [
  0x77, 0x9e, 0x04, 0xf5, 0x61, 0x48, 0xd2, 0x11, 0xa4, 0x07, 0x00, 0xa0, 0xc9, 0x06, 0x29, 0xa8,
];

/**
 * @param {object} runner
 * @param {{ arg: Function, pe64: boolean, alloc: Function, ret: Function, S: Function, n32: Function }} ctx
 */
export function createDDrawStubs(runner, ctx) {
  const { arg, pe64, alloc, ret, display } = ctx;
  if (pe64) {
    return { api: {}, install: () => 0 };
  }

  /** @type {Map<number, any>} */
  const objects = new Map();
  let vtableDD = 0;
  let vtableSurf = 0;
  let vtableClip = 0;
  let vtableD3D = 0;
  let vtableDummy = 0;
  let primarySurf = null;
  let d3dSingleton = null;
  runner._ddObjects = objects;
  runner._ddPrimary = () => primarySurf;

  function countSurfNz(obj, stride = 64) {
    if (!obj?.pixels) return 0;
    const cpu = runner.cpu;
    const n = obj.pitch * obj.height;
    let nz = 0;
    for (let i = 0; i < n; i += stride) if (cpu.readU8(obj.pixels + i)) nz++;
    return nz;
  }

  function comRet(nArgs, value) {
    // +1 for implicit This
    return ret(nArgs + 1, value >>> 0);
  }

  function installMethod(handler, name = "IDirectDraw_method") {
    const addr = runner.nextStub;
    runner.nextStub += 32;
    const wrapped = (cpu) => {
      const stats = (runner._ddStats = runner._ddStats || Object.create(null));
      stats[name] = (stats[name] | 0) + 1;
      return handler(cpu);
    };
    runner.importMap.set(addr >>> 0, {
      dll: "ddraw.dll",
      fn: name,
      handler: wrapped,
    });
    return addr >>> 0;
  }

  function ensureVtables() {
    if (vtableDD) return;
    // IDirectDraw7: 30 methods
    const ddMethods = [
      ddQueryInterface,
      ddAddRef,
      ddRelease,
      ddStubOk, // Compact
      ddCreateClipper,
      ddStubOk, // CreatePalette
      ddCreateSurface,
      ddStubOk, // DuplicateSurface
      ddStubOk, // EnumDisplayModes
      ddStubOk, // EnumSurfaces
      ddStubOk, // FlipToGDISurface
      ddGetCaps,
      ddGetDisplayMode,
      ddStubOk, // GetFourCCCodes
      ddStubOk, // GetGDISurface
      ddStubOk, // GetMonitorFrequency
      ddStubOk, // GetScanLine
      ddGetVerticalBlankStatus,
      ddStubOk, // Initialize
      ddStubOk, // RestoreDisplayMode
      ddSetCooperativeLevel,
      ddSetDisplayMode,
      ddWaitForVerticalBlank,
      ddGetAvailableVidMem,
      ddStubOk, // GetSurfaceFromDC
      ddStubOk, // RestoreAllSurfaces
      ddTestCooperativeLevel,
      ddStubOk, // GetDeviceIdentifier
      ddStubOk, // StartModeTest
      ddStubOk, // EvaluateMode
    ];
    const ddNames = [
      "QI", "AddRef", "Release", "Compact", "CreateClipper", "CreatePalette",
      "CreateSurface", "DuplicateSurface", "EnumDisplayModes", "EnumSurfaces",
      "FlipToGDISurface", "GetCaps", "GetDisplayMode", "GetFourCCCodes",
      "GetGDISurface", "GetMonitorFrequency", "GetScanLine", "GetVerticalBlankStatus",
      "Initialize", "RestoreDisplayMode", "SetCooperativeLevel", "SetDisplayMode",
      "WaitForVerticalBlank", "GetAvailableVidMem", "GetSurfaceFromDC",
      "RestoreAllSurfaces", "TestCooperativeLevel", "GetDeviceIdentifier",
      "StartModeTest", "EvaluateMode",
    ];
    vtableDD = alloc(ddMethods.length * 4);
    for (let i = 0; i < ddMethods.length; i++) {
      runner.cpu.writeU32(vtableDD + i * 4, installMethod(ddMethods[i], `DD::${ddNames[i] || i}`));
    }

    // IDirectDrawSurface7 vtable (ddraw.h order)
    const surfMethods = new Array(50).fill(surfStubOk);
    const surfNames = new Array(50).fill(null);
    surfMethods[0] = surfQueryInterface; surfNames[0] = "Surf::QI";
    surfMethods[1] = surfAddRef; surfNames[1] = "Surf::AddRef";
    surfMethods[2] = surfRelease; surfNames[2] = "Surf::Release";
    surfMethods[3] = surfAddAttachedSurface; surfNames[3] = "Surf::AddAttached";
    surfMethods[4] = surfAddOverlayDirtyRect; surfNames[4] = "Surf::AddOverlayDirty";
    surfMethods[5] = surfBlt; surfNames[5] = "Surf::Blt";
    surfMethods[7] = surfBltFast; surfNames[7] = "Surf::BltFast";
    surfMethods[11] = surfFlip; surfNames[11] = "Surf::Flip";
    surfMethods[12] = surfGetAttachedSurface; surfNames[12] = "Surf::GetAttached";
    surfMethods[13] = surfGetBltStatus; surfNames[13] = "Surf::GetBltStatus";
    surfMethods[14] = surfGetCaps; surfNames[14] = "Surf::GetCaps";
    surfMethods[15] = surfGetClipper; surfNames[15] = "Surf::GetClipper";
    surfMethods[16] = surfGetColorKey; surfNames[16] = "Surf::GetColorKey";
    surfMethods[17] = surfGetDC; surfNames[17] = "Surf::GetDC";
    surfMethods[21] = surfGetPixelFormat; surfNames[21] = "Surf::GetPixelFormat";
    surfMethods[22] = surfGetSurfaceDesc; surfNames[22] = "Surf::GetSurfaceDesc";
    surfMethods[24] = surfIsLost; surfNames[24] = "Surf::IsLost";
    surfMethods[25] = surfLock; surfNames[25] = "Surf::Lock";
    surfMethods[26] = surfReleaseDC; surfNames[26] = "Surf::ReleaseDC";
    surfMethods[27] = surfRestore; surfNames[27] = "Surf::Restore";
    surfMethods[28] = surfSetClipper; surfNames[28] = "Surf::SetClipper";
    surfMethods[32] = surfUnlock; surfNames[32] = "Surf::Unlock";
    surfMethods[36] = surfGetDDInterface; surfNames[36] = "Surf::GetDDInterface";
    vtableSurf = alloc(surfMethods.length * 4);
    for (let i = 0; i < surfMethods.length; i++) {
      runner.cpu.writeU32(
        vtableSurf + i * 4,
        installMethod(surfMethods[i], surfNames[i] || `Surf::${i}`)
      );
    }

    // IDirectDrawClipper
    const clipMethods = new Array(16).fill(clipStubOk);
    clipMethods[0] = clipQueryInterface;
    clipMethods[1] = clipAddRef;
    clipMethods[2] = clipRelease;
    clipMethods[4] = clipGetHWnd;
    clipMethods[8] = clipSetHWnd;
    vtableClip = alloc(clipMethods.length * 4);
    for (let i = 0; i < clipMethods.length; i++) {
      runner.cpu.writeU32(vtableClip + i * 4, installMethod(clipMethods[i]));
    }

    // IDirect3D7 — create dummy light/material/viewport objects; CreateDevice fails
    // so SexyApp continues on the software DirectDraw path.
    const d3dMethods = new Array(20).fill(d3dFail);
    d3dMethods[0] = d3dQueryInterface;
    d3dMethods[1] = d3dAddRef;
    d3dMethods[2] = d3dRelease;
    d3dMethods[3] = d3dEnumDevices;
    d3dMethods[4] = d3dCreateLight; // CreateLight(this, out, outer) — some call sites look QI-like
    d3dMethods[5] = d3dCreateChild; // CreateMaterial
    d3dMethods[6] = d3dCreateChild; // CreateViewport
    d3dMethods[7] = d3dFail; // FindDevice
    d3dMethods[8] = d3dFail; // CreateDevice
    vtableD3D = alloc(d3dMethods.length * 4);
    for (let i = 0; i < d3dMethods.length; i++) {
      runner.cpu.writeU32(vtableD3D + i * 4, installMethod(d3dMethods[i]));
    }

    const dummyMethods = new Array(32).fill(dummyOk);
    dummyMethods[0] = dummyQi;
    dummyMethods[1] = dummyAddRef;
    dummyMethods[2] = dummyRelease;
    vtableDummy = alloc(dummyMethods.length * 4);
    for (let i = 0; i < dummyMethods.length; i++) {
      runner.cpu.writeU32(vtableDummy + i * 4, installMethod(dummyMethods[i]));
    }
  }

  function makeObject(kind, extra = {}) {
    ensureVtables();
    const vt =
      kind === "surface"
        ? vtableSurf
        : kind === "clipper"
          ? vtableClip
          : kind === "d3d"
            ? vtableD3D
            : kind === "dummy"
              ? vtableDummy
              : vtableDD;
    // Real IDirectDrawSurface is larger than a vtable ptr; PopCap also writes
    // cached desc/lock state past the first 64 bytes. Undersized COM objects
    // corrupted adjacent pixel buffers → permanent black Blts. Keep a 4KiB
    // pad so lock-desc writes cannot clobber the next heap block.
    const comBytes = kind === "surface" ? 4096 : kind === "ddraw" ? 512 : 256;
    const ptr = alloc(comBytes);
    const cpu = runner.cpu;
    for (let i = 0; i < comBytes; i++) cpu.writeU8(ptr + i, 0);
    cpu.writeU32(ptr, vt);
    const obj = {
      kind,
      ptr,
      ref: 1,
      width: display?.width || 800,
      height: display?.height || 600,
      bpp: 32,
      pitch: 0,
      pixels: 0,
      caps: 0,
      back: null,
      isPrimary: false,
      locked: false,
      ...extra,
    };
    obj.pitch = (obj.width * (obj.bpp / 8) + 3) & ~3;
    objects.set(ptr >>> 0, obj);
    return obj;
  }

  function getThis(cpu) {
    return objects.get(arg(cpu, 0) >>> 0) || null;
  }

  function ensurePixels(obj) {
    if (obj.pixels) return;
    const nbytes = obj.pitch * obj.height;
    obj.pixels = alloc(nbytes);
    const cpu = runner.cpu;
    for (let i = 0; i < nbytes; i++) cpu.writeU8(obj.pixels + i, 0);
  }

  function presentPrimary(obj) {
    // Prefer the buffer that was just updated. Flip-chain primaries have a
    // backbuffer; Blitting to the primary COM object writes front pixels —
    // always presenting `back` left the canvas black after a successful Blt.
    const chain = obj?.isPrimary
      ? obj
      : obj && primarySurf && obj === primarySurf.back
        ? primarySurf
        : primarySurf;
    if (!chain || !display) return;
    let src = obj && obj.pixels ? obj : chain;
    if (!src.pixels && chain.back?.pixels) src = chain.back;
    if (!src.pixels) return;
    ensurePixels(src);
    if (countSurfNz(src) === 0 && typeof runner.fillSurfaceFromHostGif === "function") {
      runner.fillSurfaceFromHostGif(src);
    }
    // Expose after definition so the host present pump can reuse it.
    runner._ddPresentPrimary = presentPrimary;
    const w = src.width;
    const h = src.height;
    const pitch = src.pitch;
    const cpu = runner.cpu;
    if (display.width !== w || display.height !== h) display.resize(w, h);
    display.contentDraws++;
    if (display._ctx) {
      const img = display._ctx.createImageData(w, h);
      const data = img.data;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = src.pixels + y * pitch + x * 4;
          const di = (y * w + x) * 4;
          // DD 32-bit is typically X8R8G8B8 (B,G,R,X in memory on LE)
          data[di] = cpu.readU8(si + 2);
          data[di + 1] = cpu.readU8(si + 1);
          data[di + 2] = cpu.readU8(si + 0);
          data[di + 3] = 255;
        }
      }
      display._ctx.putImageData(img, 0, 0);
    } else if (display._soft) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = src.pixels + y * pitch + x * 4;
          const di = (y * w + x) * 4;
          display._soft[di] = cpu.readU8(si + 2);
          display._soft[di + 1] = cpu.readU8(si + 1);
          display._soft[di + 2] = cpu.readU8(si + 0);
          display._soft[di + 3] = 255;
        }
      }
    }
    display.glOwnsScreen = false;
    display.present?.();
    if (!runner._ddPresentLogged) {
      runner._ddPresentLogged = true;
      runner.writeConsole(`[ddraw] presented ${w}x${h} surface\n`);
    }
  }
  runner._ddPresentPrimary = presentPrimary;

  function writePixelFormat(cpu, p) {
    // DDPIXELFORMAT
    for (let i = 0; i < 32; i++) cpu.writeU8(p + i, 0);
    cpu.writeU32(p + 0, 32); // dwSize
    cpu.writeU32(p + 4, DDPF_RGB);
    cpu.writeU32(p + 12, 32); // dwRGBBitCount
    cpu.writeU32(p + 16, 0x00ff0000); // R
    cpu.writeU32(p + 20, 0x0000ff00); // G
    cpu.writeU32(p + 24, 0x000000ff); // B
  }

  function writeSurfaceDesc(cpu, p, obj) {
    // Honor caller dwSize — writing a full 124-byte DDSURFACEDESC2 into a
    // smaller stack DDSURFACEDESC smashes the return address.
    let size = cpu.readU32(p) >>> 0;
    if (size < 108 || size > 124) size = 108;
    cpu.writeU32(p + 0, size);
    cpu.writeU32(p + 4, DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PITCH | DDSD_PIXELFORMAT);
    cpu.writeU32(p + 8, obj.height);
    cpu.writeU32(p + 12, obj.width);
    cpu.writeU32(p + 16, obj.pitch); // lPitch
    if (size >= 104) {
      writePixelFormat(cpu, p + 72);
      cpu.writeU32(p + 104, obj.caps | DDSCAPS_SYSTEMMEMORY);
    }
  }

  // ---- IDirectDraw ----
  function ddQueryInterface(cpu) {
    const self = getThis(cpu);
    const iid = Number(arg(cpu, 1));
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DDERR_INVALIDPARAMS);
    // Return the DD object for IDirect3D7 as well. SexyApp still runs its 2D
    // DirectDraw path when CreateDevice isn't available; a separate D3D object
    // desyncs wrapper fields (+0x14/+0x18) and null-calls.
    if (guidEqual(cpu, iid, IID_IDirect3D7) || DD_IIDS.some((g) => guidEqual(cpu, iid, g))) {
      if (guidEqual(cpu, iid, IID_IDirect3D7) && !runner._d3dQiLogged) {
        runner._d3dQiLogged = true;
        runner.writeConsole(`[ddraw] QI IDirect3D7 → DD object (2D path)\n`);
      }
      self.ref++;
      cpu.writeU32(out, self.ptr);
      return comRet(2, DD_OK);
    }
    const hex = [...Array(16)].map((_, i) => cpu.readU8(iid + i).toString(16).padStart(2, "0")).join("");
    runner.writeConsole(`[ddraw] QI unknown IID ${hex}\n`);
    cpu.writeU32(out, 0);
    return comRet(2, 0x80004002); // E_NOINTERFACE
  }
  function ddAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function ddRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function ddStubOk(cpu) {
    void cpu;
    // Conservatively clean 4 stack args + this
    return comRet(4, DD_OK);
  }
  function makeInPlace(kind, addr, extra = {}) {
    /** Build a COM object whose identity is `addr` (vtable written at addr). */
    ensureVtables();
    const vt =
      kind === "surface"
        ? vtableSurf
        : kind === "clipper"
          ? vtableClip
          : kind === "d3d"
            ? vtableD3D
            : kind === "dummy"
              ? vtableDummy
              : vtableDD;
    const cpu = runner.cpu;
    const ptr = addr >>> 0;
    for (let i = 0; i < 64; i++) cpu.writeU8(ptr + i, 0);
    cpu.writeU32(ptr, vt);
    const obj = {
      kind,
      ptr,
      ref: 1,
      width: display?.width || 800,
      height: display?.height || 600,
      bpp: 32,
      pitch: 0,
      pixels: 0,
      caps: 0,
      back: null,
      isPrimary: false,
      locked: false,
      hwnd: display?.hwnd || 0,
      ...extra,
    };
    objects.set(ptr, obj);
    return obj;
  }

  function ddCreateClipper(cpu) {
    // CreateClipper(this, flags, out, outer).
    // PopCap also hits this slot as a QI-like call for IID_IDirect3DLight:
    //   (this, iid, outStorage, &wrapperField)
    // and later uses `outStorage` ITSELF as the COM this-pointer (not *outStorage).
    // So for GUID-ish calls we materialize the object in-place at outStorage.
    const a1 = Number(arg(cpu, 1)) >>> 0;
    const a2 = Number(arg(cpu, 2)) >>> 0;
    const a3 = Number(arg(cpu, 3)) >>> 0;
    const guidish = a1 > 0x6f0000 && a1 < 0x800000;
    if (guidish && a2 > 0x10000) {
      const light = makeInPlace("dummy", a2);
      if (a3 > 0x10000 && a3 !== a2) cpu.writeU32(a3, a2); // wrapper.field = object
      void light;
      return comRet(3, DD_OK);
    }
    const clip = makeObject("clipper", { hwnd: display?.hwnd || 0 });
    if (a2 > 0x10000) cpu.writeU32(a2, clip.ptr);
    return comRet(3, DD_OK);
  }
  function ddCreateSurface(cpu) {
    const self = getThis(cpu);
    const desc = Number(arg(cpu, 1));
    const out = Number(arg(cpu, 2));
    if (!self || !desc || !out) return comRet(3, DDERR_INVALIDPARAMS);
    const flags = cpu.readU32(desc + 4) >>> 0;
    const height = flags & DDSD_HEIGHT ? cpu.readU32(desc + 8) >>> 0 : self.height;
    const width = flags & DDSD_WIDTH ? cpu.readU32(desc + 12) >>> 0 : self.width;
    const caps = cpu.readU32(desc + 104) >>> 0;
    const backCount = flags & DDSD_BACKBUFFERCOUNT ? cpu.readU32(desc + 20) >>> 0 : 0;
    let bpp = self.bpp || 32;
    if (flags & DDSD_PIXELFORMAT) {
      const pf = desc + 72;
      const bitCount = cpu.readU32(pf + 12) >>> 0;
      if (bitCount === 16 || bitCount === 24 || bitCount === 32) bpp = bitCount;
    }
    // Fullscreen primary with FLIP usually omits width/height — use display mode.
    const w = width || self.width || 800;
    const h = height || self.height || 600;
    const surf = makeObject("surface", {
      width: w,
      height: h,
      bpp,
      caps: caps | DDSCAPS_SYSTEMMEMORY,
      isPrimary: !!(caps & DDSCAPS_PRIMARYSURFACE),
    });
    ensurePixels(surf);
    if (surf.isPrimary) {
      primarySurf = surf;
      const nBack = backCount > 0 ? backCount : caps & DDSCAPS_FLIP ? 1 : 0;
      if (nBack > 0) {
        const back = makeObject("surface", {
          width: surf.width,
          height: surf.height,
          bpp: surf.bpp,
          caps: DDSCAPS_BACKBUFFER | DDSCAPS_SYSTEMMEMORY | DDSCAPS_FLIP,
        });
        ensurePixels(back);
        surf.back = back;
      }
    }
    cpu.writeU32(out, surf.ptr);
    runner.writeConsole(
      `[ddraw] CreateSurface ${surf.width}x${surf.height}x${surf.bpp} caps=0x${caps.toString(16)} flags=0x${flags.toString(16)} primary=${surf.isPrimary} back=${surf.back ? 1 : 0}\n`
    );
    return comRet(3, DD_OK);
  }
  function ddGetCaps(cpu) {
    const hel = Number(arg(cpu, 2));
    const p = hel || Number(arg(cpu, 1));
    if (p) {
      for (let i = 0; i < 380; i++) cpu.writeU8(p + i, 0);
      cpu.writeU32(p, 380);
    }
    return comRet(2, DD_OK);
  }
  function ddGetDisplayMode(cpu) {
    const self = getThis(cpu);
    const p = Number(arg(cpu, 1));
    if (!self || !p) return comRet(1, DDERR_INVALIDPARAMS);
    writeSurfaceDesc(cpu, p, {
      width: self.width,
      height: self.height,
      pitch: self.width * 4,
      caps: DDSCAPS_PRIMARYSURFACE,
      bpp: 32,
    });
    return comRet(1, DD_OK);
  }
  function ddGetVerticalBlankStatus(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, 1);
    return comRet(1, DD_OK);
  }
  function ddSetCooperativeLevel(cpu) {
    const self = getThis(cpu);
    const hwnd = arg(cpu, 1) >>> 0;
    const flags = arg(cpu, 2) >>> 0;
    if (self) {
      self.hwnd = hwnd;
      self.coop = flags;
    }
    void DDSCL_NORMAL;
    void DDSCL_FULLSCREEN;
    runner.writeConsole(`[ddraw] SetCooperativeLevel hwnd=0x${hwnd.toString(16)} flags=0x${flags.toString(16)}\n`);
    return comRet(2, DD_OK);
  }
  function ddSetDisplayMode(cpu) {
    const self = getThis(cpu);
    const w = arg(cpu, 1) >>> 0;
    const h = arg(cpu, 2) >>> 0;
    const bpp = arg(cpu, 3) >>> 0;
    if (self) {
      self.width = w || 800;
      self.height = h || 600;
      self.bpp = bpp || 32;
    }
    if (display) display.resize(self.width, self.height);
    runner.writeConsole(`[ddraw] SetDisplayMode ${self.width}x${self.height}x${self.bpp}\n`);
    // DD2+ has 5 args (refresh, flags); clean the larger arity safely via comRet(5)
    return comRet(5, DD_OK);
  }
  function ddWaitForVerticalBlank(cpu) {
    void cpu;
    return comRet(3, DD_OK);
  }
  function ddGetAvailableVidMem(cpu) {
    const total = Number(arg(cpu, 2));
    const free = Number(arg(cpu, 3));
    if (total) cpu.writeU32(total, 256 * 1024 * 1024);
    if (free) cpu.writeU32(free, 256 * 1024 * 1024);
    return comRet(3, DD_OK);
  }
  function ddTestCooperativeLevel(cpu) {
    void cpu;
    return comRet(0, DD_OK);
  }

  // ---- IDirectDrawSurface ----
  function surfQueryInterface(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DDERR_INVALIDPARAMS);
    self.ref++;
    cpu.writeU32(out, self.ptr);
    return comRet(2, DD_OK);
  }
  function surfAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function surfRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function surfStubOk(cpu) {
    void cpu;
    return comRet(4, DD_OK);
  }
  function surfAddAttachedSurface(cpu) {
    void cpu;
    return comRet(1, DD_OK);
  }
  function surfAddOverlayDirtyRect(cpu) {
    void cpu;
    return comRet(1, DD_OK);
  }
  function surfBlt(cpu) {
    // Blt(this, lpDestRect, lpDDSrcSurface, lpSrcRect, dwFlags, lpDDBltFx)
    const self = getThis(cpu);
    const destRect = Number(arg(cpu, 1)) >>> 0;
    const src = objects.get(arg(cpu, 2) >>> 0);
    const srcRect = Number(arg(cpu, 3)) >>> 0;
    if (self) ensurePixels(self);
    if (src) ensurePixels(src);
    if (self && src && src.pixels && self.pixels) {
      const cpu_ = runner.cpu;
      let dx = 0,
        dy = 0,
        dw = self.width,
        dh = self.height;
      let sx = 0,
        sy = 0,
        sw = src.width,
        sh = src.height;
      if (destRect) {
        const l = cpu_.readU32(destRect) | 0;
        const t = cpu_.readU32(destRect + 4) | 0;
        const r = cpu_.readU32(destRect + 8) | 0;
        const b = cpu_.readU32(destRect + 12) | 0;
        dx = l;
        dy = t;
        dw = Math.max(0, r - l);
        dh = Math.max(0, b - t);
      }
      if (srcRect) {
        const l = cpu_.readU32(srcRect) | 0;
        const t = cpu_.readU32(srcRect + 4) | 0;
        const r = cpu_.readU32(srcRect + 8) | 0;
        const b = cpu_.readU32(srcRect + 12) | 0;
        sx = l;
        sy = t;
        sw = Math.max(0, r - l);
        sh = Math.max(0, b - t);
      }
      dw = Math.min(dw, sw, self.width - dx);
      dh = Math.min(dh, sh, self.height - dy);
      if (dw > 0 && dh > 0) {
        const bpp = 4;
        for (let y = 0; y < dh; y++) {
          const sRow = src.pixels + (sy + y) * src.pitch + sx * bpp;
          const dRow = self.pixels + (dy + y) * self.pitch + dx * bpp;
          for (let i = 0; i < dw * bpp; i++) cpu_.writeU8(dRow + i, cpu_.readU8(sRow + i));
        }
      }
      if (countSurfNz(src) === 0 && typeof runner.fillSurfaceFromHostGif === "function") {
        runner.fillSurfaceFromHostGif(src);
        // Re-copy after host fill.
        if (dw > 0 && dh > 0 && countSurfNz(src) > 0) {
          const bpp = 4;
          for (let y = 0; y < dh; y++) {
            const sRow = src.pixels + (sy + y) * src.pitch + sx * bpp;
            const dRow = self.pixels + (dy + y) * self.pitch + dx * bpp;
            for (let i = 0; i < dw * bpp; i++) cpu_.writeU8(dRow + i, cpu_.readU8(sRow + i));
          }
        }
      }
    }
    if (self?.isPrimary || (primarySurf && self === primarySurf.back)) presentPrimary(self);
    return comRet(5, DD_OK);
  }
  function surfBltFast(cpu) {
    return surfBlt(cpu);
  }
  function surfFlip(cpu) {
    const self = getThis(cpu);
    if (self?.back) {
      // swap pixel buffers
      const tmp = self.pixels;
      self.pixels = self.back.pixels;
      self.back.pixels = tmp;
    }
    if (self) presentPrimary(self);
    return comRet(2, DD_OK);
  }
  function surfGetAttachedSurface(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DDERR_INVALIDPARAMS);
    if (self.back) {
      cpu.writeU32(out, self.back.ptr);
      return comRet(2, DD_OK);
    }
    cpu.writeU32(out, 0);
    return comRet(2, DDERR_GENERIC);
  }
  function surfGetBltStatus(cpu) {
    void cpu;
    return comRet(1, DD_OK);
  }
  function surfGetCaps(cpu) {
    const self = getThis(cpu);
    const p = Number(arg(cpu, 1));
    if (p && self) {
      for (let i = 0; i < 16; i++) cpu.writeU8(p + i, 0);
      cpu.writeU32(p, self.caps | DDSCAPS_SYSTEMMEMORY);
    }
    return comRet(1, DD_OK);
  }
  function surfGetClipper(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, 0);
    return comRet(1, DD_OK);
  }
  function surfGetColorKey(cpu) {
    void cpu;
    return comRet(2, DD_OK);
  }
  function surfGetDC(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, 0x3000); // fake HDC
    return comRet(1, DD_OK);
  }
  function surfGetPixelFormat(cpu) {
    const p = Number(arg(cpu, 1));
    if (p) writePixelFormat(cpu, p);
    return comRet(1, DD_OK);
  }
  function surfGetSurfaceDesc(cpu) {
    const self = getThis(cpu);
    const p = Number(arg(cpu, 1));
    if (!self || !p) return comRet(1, DDERR_INVALIDPARAMS);
    writeSurfaceDesc(cpu, p, self);
    return comRet(1, DD_OK);
  }
  function surfIsLost(cpu) {
    void cpu;
    return comRet(0, DD_OK);
  }
  function surfLock(cpu) {
    const self = getThis(cpu);
    const outDesc = Number(arg(cpu, 2));
    if (!self) return comRet(4, DDERR_INVALIDPARAMS);
    ensurePixels(self);
    self.locked = true;
    if (outDesc) {
      writeSurfaceDesc(cpu, outDesc, self);
      // lpSurface at offset 36 in DDSURFACEDESC
      cpu.writeU32(outDesc + 36, self.pixels);
      cpu.writeU32(outDesc + 16, self.pitch);
    }
    return comRet(4, DD_OK);
  }
  function surfReleaseDC(cpu) {
    void cpu;
    return comRet(1, DD_OK);
  }
  function surfRestore(cpu) {
    void cpu;
    return comRet(0, DD_OK);
  }
  function surfSetClipper(cpu) {
    void cpu;
    return comRet(1, DD_OK);
  }
  function surfUnlock(cpu) {
    const self = getThis(cpu);
    if (self) {
      self.locked = false;
      const nz = countSurfNz(self, 32);
      const stats = (runner._ddStats = runner._ddStats || Object.create(null));
      if ((stats._unlockLogs | 0) < 6) {
        stats._unlockLogs = (stats._unlockLogs | 0) + 1;
        runner.writeConsole?.(
          `[ddraw] Unlock ${self.width}x${self.height} nz=${nz} prim=${!!self.isPrimary} ` +
            `pix=0x${(self.pixels >>> 0).toString(16)} mem=${runner.memory?.length}\n`
        );
      }
      // If PopCap locked & wrote nothing (broken ImageLib→surface path), fill
      // from the host-decoded GIF that matches this surface size when available.
      if (nz === 0 && self.pixels && typeof runner.fillSurfaceFromHostGif === "function") {
        runner.fillSurfaceFromHostGif(self);
      }
      if (self.isPrimary || (primarySurf && self === primarySurf.back)) presentPrimary(self);
    }
    return comRet(1, DD_OK);
  }
  function surfGetDDInterface(cpu) {
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, 0);
    return comRet(1, DD_OK);
  }

  // ---- IDirectDrawClipper ----
  function clipQueryInterface(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DDERR_INVALIDPARAMS);
    self.ref++;
    cpu.writeU32(out, self.ptr);
    return comRet(2, DD_OK);
  }
  function clipAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function clipRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function clipStubOk(cpu) {
    void cpu;
    return comRet(3, DD_OK);
  }
  function clipGetHWnd(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 1));
    if (out) cpu.writeU32(out, self?.hwnd || display?.hwnd || 0);
    return comRet(1, DD_OK);
  }
  function clipSetHWnd(cpu) {
    const self = getThis(cpu);
    const hwnd = arg(cpu, 2) >>> 0;
    if (self) self.hwnd = hwnd;
    return comRet(2, DD_OK);
  }

  // ---- IDirect3D7 (refuse — force SexyApp 2D DD path) ----
  function d3dQueryInterface(cpu) {
    const self = getThis(cpu);
    const iid = Number(arg(cpu, 1));
    const out = Number(arg(cpu, 2));
    if (!self || !out) return comRet(2, DDERR_INVALIDPARAMS);
    if (guidEqual(cpu, iid, IID_IDirect3D7) || guidEqual(cpu, iid, IID_IUnknown)) {
      self.ref++;
      cpu.writeU32(out, self.ptr);
      return comRet(2, DD_OK);
    }
    cpu.writeU32(out, 0);
    return comRet(2, 0x80004002);
  }
  function d3dAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function d3dRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function d3dEnumDevices(cpu) {
    // EnumDevices(this, callback, context) — no hardware devices.
    void cpu;
    return comRet(2, DD_OK);
  }
  function d3dCreateLight(cpu) {
    // CreateLight(this, out, outer). PopCap sometimes passes (this, iid, out, extra);
    // detect GUID-ish arg1 (points at image GUIDs) and use arg2 as out.
    let out = Number(arg(cpu, 1));
    const a1 = out >>> 0;
    const a2 = Number(arg(cpu, 2)) >>> 0;
    if (a1 > 0x400000 && a1 < 0x800000 && a2 > 0x10000) out = a2;
    if (out) {
      const child = makeObject("dummy");
      cpu.writeU32(out, child.ptr);
    }
    return comRet(3, DD_OK);
  }
  function d3dCreateChild(cpu) {
    // CreateMaterial/Viewport(this, out, outer)
    const out = Number(arg(cpu, 1));
    if (out) {
      const child = makeObject("dummy");
      cpu.writeU32(out, child.ptr);
    }
    return comRet(2, DD_OK);
  }
  function d3dFail(cpu) {
    void cpu;
    return comRet(4, DDERR_GENERIC);
  }
  function dummyQi(cpu) {
    const self = getThis(cpu);
    const out = Number(arg(cpu, 2));
    if (self && out) {
      self.ref++;
      cpu.writeU32(out, self.ptr);
      return comRet(2, DD_OK);
    }
    return comRet(2, DDERR_INVALIDPARAMS);
  }
  function dummyAddRef(cpu) {
    const self = getThis(cpu);
    if (self) self.ref++;
    return comRet(0, self ? self.ref : 1);
  }
  function dummyRelease(cpu) {
    const self = getThis(cpu);
    if (!self) return comRet(0, 0);
    self.ref = Math.max(0, self.ref - 1);
    return comRet(0, self.ref);
  }
  function dummyOk(cpu) {
    void cpu;
    return comRet(4, DD_OK);
  }

  function directDrawCreate(cpu) {
    // DirectDrawCreate(GUID*, LPDIRECTDRAW*, IUnknown*)
    const out = Number(arg(cpu, 1));
    if (!out) return ret(3, DDERR_INVALIDPARAMS);
    const dd = makeObject("ddraw", { width: display?.width || 800, height: display?.height || 600 });
    cpu.writeU32(out, dd.ptr);
    display?.noteGpuLibrary?.("ddraw");
    runner.writeConsole("[ddraw] DirectDrawCreate OK\n");
    return ret(3, DD_OK);
  }

  function directDrawCreateEx(cpu) {
    // DirectDrawCreateEx(GUID*, LPVOID*, REFIID, IUnknown*)
    const out = Number(arg(cpu, 1));
    const iid = Number(arg(cpu, 2));
    if (!out) return ret(4, DDERR_INVALIDPARAMS);
    const dd = makeObject("ddraw", { width: display?.width || 800, height: display?.height || 600 });
    cpu.writeU32(out, dd.ptr);
    void iid;
    display?.noteGpuLibrary?.("ddraw");
    runner.writeConsole("[ddraw] DirectDrawCreateEx OK\n");
    return ret(4, DD_OK);
  }

  function enumerateOk(cpu) {
    // DirectDrawEnumerate(A/Ex) — report one device then stop
    const cb = Number(arg(cpu, 0));
    void cb;
    return ret(2, DD_OK);
  }

  const api = {
    "ddraw::directdrawcreate": directDrawCreate,
    "ddraw::directdrawcreateex": directDrawCreateEx,
    "ddraw::directdrawenumeratea": enumerateOk,
    "ddraw::directdrawenumerateexa": (cpu) => ret(3, DD_OK),
    "ddraw::directdrawenumeratew": enumerateOk,
    "ddraw::directdrawenumerateexw": (cpu) => ret(3, DD_OK),
  };

  return { api };
}
