/**
 * Direct3D 9 subset on HostGL.
 * Covers device setup, Clear, Present, fixed-function colored triangles
 * (D3DFVF_XYZRHW | D3DFVF_DIFFUSE), and A8R8G8B8 / X8R8G8B8 textures
 * (CreateTexture, LockRect, SetTexture, XYZRHW+TEX1).
 * Shaders and D3D10+ are still absent.
 *
 * COM methods are stdcall; `this` is the first argument.
 */

import { HostGL } from "./host-gl.js";

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DPT_TRIANGLELIST = 4;
const D3DPT_TRIANGLESTRIP = 5;
const FVF_XYZRHW_DIFFUSE = 0x44;
const FVF_XYZRHW_TEX1 = 0x104;
const FVF_XYZRHW_DIFFUSE_TEX1 = 0x144;
const D3DCLEAR_TARGET = 1;

export function createD3D9Stubs(runner, helpers) {
  const { arg, pe64, alloc, ret } = helpers;
  const ptr = pe64 ? 8 : 4;

  /** @type {Map<number, any>} */
  const objects = new Map();
  let logged = false;
  let vtableDev = 0;
  let vtableD3D = 0;
  let vtableVB = 0;
  let vtableTex = 0;

  function note() {
    if (logged) return;
    logged = true;
    runner.display?.noteGpuLibrary("d3d9");
    runner.writeConsole("[D3D9] device, Clear, Present, colored triangles, and textures via HostGL\n");
  }

  function host() {
    if (runner.hostGL) return runner.hostGL;
    // OpenGL stubs own HostGL when they are created first. Fall back to one of our own.
    return null;
  }

  function ensureHost() {
    let h = host();
    if (h) return h;
    runner.hostGL = new HostGL({
      display: runner.display,
      log: (t) => runner.writeConsole(t),
    });
    return runner.hostGL;
  }

  function com(nArgs, value) {
    return ret(nArgs + 1, value >>> 0);
  }

  function writePtr(addr, value) {
    const cpu = runner.cpu;
    if (!addr) return;
    if (pe64) cpu.writeU64(Number(addr), value);
    else cpu.writeU32(Number(addr), value >>> 0);
  }

  function readPtr(addr) {
    const cpu = runner.cpu;
    if (!addr) return 0;
    return pe64 ? Number(cpu.readU64(Number(addr))) : cpu.readU32(Number(addr)) >>> 0;
  }

  function install(name, handler) {
    const addr = runner.nextStub;
    runner.nextStub += 32;
    runner.importMap.set(pe64 ? addr : addr >>> 0, {
      dll: "d3d9.dll",
      fn: name,
      handler,
    });
    // x64 stub addresses sit above 4GB; keep the full pointer.
    return pe64 ? addr : addr >>> 0;
  }

  function makeVtable(names, handlers) {
    const vt = alloc(names.length * ptr);
    const cpu = runner.cpu;
    for (let i = 0; i < names.length; i++) {
      const addr = install(names[i], handlers[i]);
      if (pe64) cpu.writeU64(vt + i * 8, addr);
      else cpu.writeU32(vt + i * 4, addr);
    }
    return vt;
  }

  function newObject(kind, vt, extra) {
    const p = alloc(ptr + 16);
    writePtr(p, vt);
    const o = { kind, ptr: p, ref: 1, ...extra };
    objects.set(p >>> 0, o);
    return o;
  }

  function self(cpu) {
    return objects.get(Number(arg(cpu, 0)) >>> 0) || null;
  }

  function colorToFloats(c) {
    return {
      r: ((c >>> 16) & 255) / 255,
      g: ((c >>> 8) & 255) / 255,
      b: (c & 255) / 255,
      a: ((c >>> 24) & 255) / 255 || 1,
    };
  }

  function deviceSize(dev) {
    let w = dev?.w | 0;
    let h = dev?.h | 0;
    const disp = runner.display;
    if (w <= 0 && disp?.width > 0) w = disp.width;
    if (h <= 0 && disp?.height > 0) h = disp.height;
    if (w <= 0) w = 640;
    if (h <= 0) h = 400;
    return { w, h };
  }

  function readF32(cpu, addr) {
    const u = cpu.readU32(addr) >>> 0;
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, u, true);
    return new DataView(buf).getFloat32(0, true);
  }

  function fvfLayout(fvf) {
    if (fvf === FVF_XYZRHW_DIFFUSE) return { color: 16, uv: -1, stride: 20 };
    if (fvf === FVF_XYZRHW_DIFFUSE_TEX1) return { color: 16, uv: 20, stride: 28 };
    if (fvf === FVF_XYZRHW_TEX1) return { color: -1, uv: 16, stride: 24 };
    return null;
  }

  function pushVert(cpu, verts, p, layout) {
    const col = layout.color >= 0 ? colorToFloats(cpu.readU32(p + layout.color) >>> 0) : { r: 1, g: 1, b: 1, a: 1 };
    verts.push(readF32(cpu, p), readF32(cpu, p + 4), col.r, col.g, col.b, col.a);
    if (layout.uv >= 0) verts.push(readF32(cpu, p + layout.uv), readF32(cpu, p + layout.uv + 4));
  }

  function readRhwVerts(cpu, base, stride, start, count, layout) {
    const verts = [];
    const n = (start + count * 3) | 0;
    for (let i = start | 0; i < n; i++) pushVert(cpu, verts, base + i * stride, layout);
    return verts;
  }

  function writeLockedRect(cpu, out, bits, pitch) {
    if (!out) return;
    cpu.writeU32(out, pitch >>> 0);
    if (pe64) {
      cpu.writeU32(out + 4, 0);
      cpu.writeU64(out + 8, bits);
    } else {
      cpu.writeU32(out + 4, bits >>> 0);
    }
  }

  function refreshTex(cpu, tex) {
    const n = (tex.w * tex.h) | 0;
    const rgba = tex.rgba || new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const p = tex.data + i * 4;
      rgba[i * 4] = cpu.readU8(p + 2);
      rgba[i * 4 + 1] = cpu.readU8(p + 1);
      rgba[i * 4 + 2] = cpu.readU8(p);
      rgba[i * 4 + 3] = cpu.readU8(p + 3);
    }
    tex.rgba = rgba;
    tex.rev = (tex.rev | 0) + 1;
  }

  // ---- IDirect3DVertexBuffer9 (Lock is slot 11) ----
  const vbHandlers = [];
  function vbOk(n) {
    return (cpu) => com(n, D3D_OK);
  }
  for (let i = 0; i < 13; i++) vbHandlers.push(vbOk(1));
  vbHandlers[1] = (cpu) => {
    const o = self(cpu);
    if (o) o.ref++;
    return com(0, o ? o.ref : 0);
  };
  vbHandlers[2] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(0, 0);
    o.ref--;
    if (o.ref <= 0) objects.delete(o.ptr >>> 0);
    return com(0, Math.max(0, o.ref));
  };
  vbHandlers[11] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(4, D3DERR_INVALIDCALL);
    const out = Number(arg(cpu, 3));
    writePtr(out, o.data);
    return com(4, D3D_OK);
  };
  vbHandlers[12] = () => com(0, D3D_OK);

  // ---- IDirect3DDevice9 ----
  const DEV_COUNT = 119;
  const devHandlers = [];
  for (let i = 0; i < DEV_COUNT; i++) devHandlers.push(() => com(0, D3D_OK));

  devHandlers[1] = (cpu) => {
    const o = self(cpu);
    if (o) o.ref++;
    return com(0, o ? o.ref : 1);
  };
  devHandlers[2] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(0, 0);
    o.ref--;
    if (o.ref <= 0) objects.delete(o.ptr >>> 0);
    return com(0, Math.max(0, o.ref));
  };
  devHandlers[3] = () => com(0, D3D_OK); // TestCooperativeLevel
  devHandlers[8] = (cpu) => {
    // GetDisplayMode
    const o = self(cpu);
    const p = Number(arg(cpu, 1));
    const { w, h } = deviceSize(o || { w: 640, h: 400 });
    if (p) {
      runner.cpu.writeU32(p, w);
      runner.cpu.writeU32(p + 4, h);
      runner.cpu.writeU32(p + 8, 60);
      runner.cpu.writeU32(p + 12, 22); // D3DFMT_X8R8G8B8
    }
    return com(1, D3D_OK);
  };
  devHandlers[16] = (cpu) => {
    const o = self(cpu);
    const pp = Number(arg(cpu, 1));
    if (o && pp) {
      o.w = runner.cpu.readU32(pp) >>> 0;
      o.h = runner.cpu.readU32(pp + 4) >>> 0;
    }
    return com(1, D3D_OK);
  };
  devHandlers[17] = (cpu) => {
    const o = self(cpu);
    const h = ensureHost();
    if (!o || !h) return com(4, D3DERR_INVALIDCALL);
    const { w, h: hh } = deviceSize(o);
    h.ensureCurrent(w, hh);
    h.swap();
    return com(4, D3D_OK);
  };
  devHandlers[41] = () => com(0, D3D_OK); // BeginScene
  devHandlers[42] = () => com(0, D3D_OK); // EndScene
  devHandlers[43] = (cpu) => {
    const o = self(cpu);
    const h = ensureHost();
    if (!o || !h) return com(6, D3DERR_INVALIDCALL);
    const flags = arg(cpu, 3) >>> 0;
    const color = arg(cpu, 4) >>> 0;
    const { w, hh } = { ...deviceSize(o), hh: deviceSize(o).h };
    h.ensureCurrent(w, hh);
    if (flags & D3DCLEAR_TARGET || flags === 0) {
      const c = colorToFloats(color);
      h.clearColor(c.r, c.g, c.b, c.a);
      h.clear(0x4000);
    }
    return com(6, D3D_OK);
  };
  devHandlers[47] = (cpu) => {
    const o = self(cpu);
    const p = Number(arg(cpu, 1));
    if (o && p) {
      o.vpX = runner.cpu.readU32(p) >>> 0;
      o.vpY = runner.cpu.readU32(p + 4) >>> 0;
      o.vpW = runner.cpu.readU32(p + 8) >>> 0;
      o.vpH = runner.cpu.readU32(p + 12) >>> 0;
    }
    return com(1, D3D_OK);
  };
  devHandlers[81] = (cpu) => drawPrim(cpu, false);
  devHandlers[83] = (cpu) => drawPrim(cpu, true);
  devHandlers[89] = (cpu) => {
    const o = self(cpu);
    if (o) o.fvf = arg(cpu, 1) >>> 0;
    return com(1, D3D_OK);
  };
  devHandlers[65] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(2, D3DERR_INVALIDCALL);
    const stage = arg(cpu, 1) >>> 0;
    if (!o.tex) o.tex = [];
    o.tex[stage] = Number(arg(cpu, 2)) >>> 0;
    return com(2, D3D_OK);
  };
  devHandlers[100] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(4, D3DERR_INVALIDCALL);
    o.stream = Number(arg(cpu, 2)) >>> 0;
    o.streamOff = arg(cpu, 3) >>> 0;
    o.stride = arg(cpu, 4) >>> 0;
    return com(4, D3D_OK);
  };

  function drawPrim(cpu, up) {
    const o = self(cpu);
    const h = ensureHost();
    if (!o || !h) return com(up ? 4 : 3, D3DERR_INVALIDCALL);
    const layout = fvfLayout(o.fvf >>> 0);
    if (!layout) {
      if (!o.notedFvf) {
        o.notedFvf = true;
        runner.writeConsole(`[D3D9] FVF 0x${(o.fvf >>> 0).toString(16)} is not drawn yet\n`);
      }
      return com(up ? 4 : 3, D3D_OK);
    }
    const prim = arg(cpu, 1) >>> 0;
    let count;
    let base;
    let stride;
    let start = 0;
    if (up) {
      count = arg(cpu, 2) >>> 0;
      base = Number(arg(cpu, 3));
      stride = arg(cpu, 4) >>> 0 || layout.stride;
    } else {
      start = arg(cpu, 2) >>> 0;
      count = arg(cpu, 3) >>> 0;
      const vb = objects.get(o.stream >>> 0);
      if (!vb) return com(3, D3D_OK);
      base = vb.data + (o.streamOff | 0);
      stride = o.stride | 0 || layout.stride;
    }
    if (prim !== D3DPT_TRIANGLELIST && prim !== D3DPT_TRIANGLESTRIP) return com(up ? 4 : 3, D3D_OK);
    const floats = layout.uv >= 0 ? 8 : 6;
    const verts = [];
    if (prim === D3DPT_TRIANGLELIST) {
      verts.push(...readRhwVerts(cpu, base, stride, start, count, layout));
    } else {
      const n = start + count + 2;
      const cpuV = [];
      for (let i = 0; i < n; i++) pushVert(cpu, cpuV, base + i * stride, layout);
      for (let i = start; i < start + count; i++) {
        const a = i;
        const b = i + 1;
        const c = i + 2;
        for (const k of i & 1 ? [b, a, c] : [a, b, c]) {
          verts.push(...cpuV.slice(k * floats, k * floats + floats));
        }
      }
    }
    const { w, h: hh } = deviceSize(o);
    if (verts.length < floats * 3) return com(up ? 4 : 3, D3D_OK);
    if (layout.uv >= 0) {
      const tex = objects.get((o.tex && o.tex[0]) >>> 0);
      if (tex && tex.rgba) h.drawScreenTrisUV(verts, w, hh, tex);
    } else {
      h.drawScreenTris(verts, w, hh);
    }
    return com(up ? 4 : 3, D3D_OK);
  }

  // ---- IDirect3D9 ----
  function d3dCreateDevice(cpu) {
    note();
    const pp = Number(arg(cpu, 5));
    const out = Number(arg(cpu, 6));
    if (!out) return com(6, D3DERR_INVALIDCALL);
    if (!vtableDev) {
      const names = [];
      for (let i = 0; i < DEV_COUNT; i++) names.push("IDirect3DDevice9::" + i);
      names[17] = "IDirect3DDevice9::Present";
      names[23] = "IDirect3DDevice9::CreateTexture";
      names[43] = "IDirect3DDevice9::Clear";
      names[65] = "IDirect3DDevice9::SetTexture";
      names[81] = "IDirect3DDevice9::DrawPrimitive";
      names[83] = "IDirect3DDevice9::DrawPrimitiveUP";
      vtableDev = makeVtable(names, devHandlers);
    }
    let w = 640;
    let h = 400;
    if (pp) {
      w = runner.cpu.readU32(pp) >>> 0 || w;
      h = runner.cpu.readU32(pp + 4) >>> 0 || h;
    }
    const dev = newObject("device", vtableDev, {
      w, h, fvf: 0, stream: 0, stride: 20, streamOff: 0, tex: [],
    });
    writePtr(out, dev.ptr);
    const gl = ensureHost();
    if (gl) gl.ensureCurrent(w, h);
    return com(6, D3D_OK);
  }

  function d3dGetAdapterDisplayMode(cpu) {
    const p = Number(arg(cpu, 2));
    const disp = runner.display;
    const w = disp?.width || 640;
    const h = disp?.height || 400;
    if (p) {
      runner.cpu.writeU32(p, w);
      runner.cpu.writeU32(p + 4, h);
      runner.cpu.writeU32(p + 8, 60);
      runner.cpu.writeU32(p + 12, 22);
    }
    return com(2, D3D_OK);
  }

  function d3dGetDeviceCaps(cpu) {
    const p = Number(arg(cpu, 3));
    if (p) {
      for (let i = 0; i < 304; i += 4) runner.cpu.writeU32(p + i, 0);
      runner.cpu.writeU32(p, 1); // HAL
      runner.cpu.writeU32(p + 20, 0x80000001);
      runner.cpu.writeU32(p + 88, 2048);
      runner.cpu.writeU32(p + 92, 2048);
      runner.cpu.writeU32(p + 196, 0xfffe0200); // vs_2_0
      runner.cpu.writeU32(p + 204, 0xffff0200); // ps_2_0
    }
    return com(3, D3D_OK);
  }

  function d3dCheck(cpu, n) {
    return com(n, D3D_OK);
  }

  function createD3D() {
    note();
    if (!vtableD3D) {
      const names = [];
      const handlers = [];
      for (let i = 0; i < 17; i++) {
        names.push("IDirect3D9::" + i);
        handlers.push(() => com(1, D3D_OK));
      }
      handlers[1] = (cpu) => {
        const o = self(cpu);
        if (o) o.ref++;
        return com(0, o ? o.ref : 1);
      };
      handlers[2] = (cpu) => {
        const o = self(cpu);
        if (o) o.ref = Math.max(0, o.ref - 1);
        return com(0, o ? o.ref : 0);
      };
      handlers[4] = () => com(0, 1); // GetAdapterCount
      handlers[8] = d3dGetAdapterDisplayMode;
      handlers[9] = (cpu) => d3dCheck(cpu, 5);
      handlers[10] = (cpu) => d3dCheck(cpu, 6);
      handlers[11] = (cpu) => d3dCheck(cpu, 5);
      handlers[14] = d3dGetDeviceCaps;
      handlers[16] = d3dCreateDevice;
      names[16] = "IDirect3D9::CreateDevice";
      vtableD3D = makeVtable(names, handlers);
    }
    return newObject("d3d", vtableD3D, {});
  }

  function direct3DCreate9(cpu) {
    const o = createD3D();
    if (pe64) return o.ptr;
    return ret(1, o.ptr >>> 0);
  }

  const api = {
    "d3d9::direct3dcreate9": direct3DCreate9,
    "d3d9::direct3dcreate9ex": (cpu) => {
      const out = Number(arg(cpu, 1));
      const o = createD3D();
      writePtr(out, o.ptr);
      return ret(2, D3D_OK);
    },
    "d3d9::d3dperf_beginevent": () => ret(2, 0),
    "d3d9::d3dperf_endevent": () => ret(0, 0),
    "d3d9::d3dperf_setmarker": () => ret(2, 0),
    "d3d9::d3dperf_setregion": () => ret(2, 0),
    "d3d9::d3dperf_queryrepeatframe": () => ret(0, 0),
    "d3d9::d3dperf_setoptions": () => ret(1, 0),
    "d3d9::d3dperf_getstatus": () => ret(0, 0),
  };

  // CreateTexture is device slot 23. LockRect on IDirect3DTexture9 is slot 19.
  const texHandlers = [];
  for (let i = 0; i < 22; i++) texHandlers.push(() => com(1, D3D_OK));
  texHandlers[1] = (cpu) => {
    const o = self(cpu);
    if (o) o.ref++;
    return com(0, o ? o.ref : 1);
  };
  texHandlers[2] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(0, 0);
    o.ref--;
    if (o.ref <= 0) objects.delete(o.ptr >>> 0);
    return com(0, Math.max(0, o.ref));
  };
  texHandlers[19] = (cpu) => {
    const o = self(cpu);
    if (!o) return com(4, D3DERR_INVALIDCALL);
    const out = Number(arg(cpu, 2));
    const rect = Number(arg(cpu, 3));
    let x = 0;
    let y = 0;
    if (rect) {
      x = cpu.readU32(rect) | 0;
      y = cpu.readU32(rect + 4) | 0;
    }
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    if (x >= o.w) x = o.w - 1;
    if (y >= o.h) y = o.h - 1;
    writeLockedRect(cpu, out, o.data + (y * o.w + x) * 4, o.w * 4);
    return com(4, D3D_OK);
  };
  texHandlers[20] = (cpu) => {
    const o = self(cpu);
    if (o) refreshTex(cpu, o);
    return com(1, D3D_OK);
  };

  devHandlers[23] = (cpu) => {
    if (!vtableTex) {
      const names = [];
      for (let i = 0; i < texHandlers.length; i++) names.push("IDirect3DTexture9::" + i);
      names[19] = "IDirect3DTexture9::LockRect";
      names[20] = "IDirect3DTexture9::UnlockRect";
      vtableTex = makeVtable(names, texHandlers);
    }
    const w = arg(cpu, 1) >>> 0 || 1;
    const h = arg(cpu, 2) >>> 0 || 1;
    const out = Number(arg(cpu, 7));
    const data = alloc(w * h * 4 + 16);
    const tex = newObject("tex", vtableTex, { w, h, data, rgba: null, rev: 0 });
    if (out) writePtr(out, tex.ptr);
    return com(8, D3D_OK);
  };

  // Vertex buffers are created from the device, not an export. Slot 26.
  devHandlers[26] = (cpu) => {
    if (!vtableVB) {
      const names = [];
      for (let i = 0; i < vbHandlers.length; i++) names.push("IDirect3DVertexBuffer9::" + i);
      names[11] = "IDirect3DVertexBuffer9::Lock";
      names[12] = "IDirect3DVertexBuffer9::Unlock";
      vtableVB = makeVtable(names, vbHandlers);
    }
    const bytes = arg(cpu, 1) >>> 0 || 64;
    const out = Number(arg(cpu, 5));
    const data = alloc(bytes + 16);
    const vb = newObject("vb", vtableVB, { data, bytes });
    if (out) writePtr(out, vb.ptr);
    return com(6, D3D_OK);
  };

  function installFakeModule() {
    if (runner._d3d9ModuleBase) return runner._d3d9ModuleBase;
    const base = alloc(0x1000);
    runner._d3d9ModuleBase = base;
    const exports = new Map();
    let ord = 1;
    const exportsByOrd = new Map();
    for (const key of Object.keys(api)) {
      const fn = key.slice("d3d9::".length);
      const addr = install(fn, api[key]);
      exports.set(fn, addr);
      exports.set(fn.toLowerCase(), addr);
      // Direct3DCreate9 is the usual spelling
      const pretty = fn === "direct3dcreate9" ? "Direct3DCreate9"
        : fn === "direct3dcreate9ex" ? "Direct3DCreate9Ex"
        : fn;
      exports.set(pretty, addr);
      exportsByOrd.set(ord++, addr);
    }
    const mod = {
      name: "d3d9.dll",
      nxw: { isDll: true, manifest: { dll: true } },
      base,
      exports,
      exportsByOrd,
    };
    runner.modules.push(mod);
    runner.moduleByName.set("d3d9", mod);
    runner.moduleByName.set("d3d9.dll", mod);
    return base;
  }

  return { api, installFakeModule };
}
