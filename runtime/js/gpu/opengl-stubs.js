/**
 * Guest OpenGL / WGL stubs → HostGL (WebGL2).
 * IAT + wglGetProcAddress / GetProcAddress.
 */

import { HostGL } from "./host-gl.js";

function f32(bits) {
  const u = new Uint32Array(1);
  u[0] = bits >>> 0;
  return new Float32Array(u.buffer)[0];
}

function xmmF32(cpu, index) {
  const x = cpu.xmm?.[index];
  if (!x) return 0;
  return new DataView(x.buffer, x.byteOffset, 4).getFloat32(0, true);
}

/** Canonical export spellings for GetProcAddress. */
const CANON = {
  wglcreatecontext: "wglCreateContext",
  wglmakecurrent: "wglMakeCurrent",
  wgldeletecontext: "wglDeleteContext",
  wglgetcurrentcontext: "wglGetCurrentContext",
  wglgetcurrentdc: "wglGetCurrentDC",
  wglsharelists: "wglShareLists",
  wglgetprocaddress: "wglGetProcAddress",
  wglcreatecontextattribsarb: "wglCreateContextAttribsARB",
  wglchoosepixelformatarb: "wglChoosePixelFormatARB",
  wglgetextensionsstringarb: "wglGetExtensionsStringARB",
  wglgetextensionsstringext: "wglGetExtensionsStringEXT",
  wglswapintervalext: "wglSwapIntervalEXT",
};

function canonName(fn) {
  const low = fn.toLowerCase();
  if (CANON[low]) return CANON[low];
  if (low.startsWith("wgl")) return "wgl" + fn.slice(3);
  if (low.startsWith("gl")) return "gl" + fn.slice(2, 3).toUpperCase() + fn.slice(3);
  return fn;
}

/**
 * @param {import("../nxw-runner.js").NXWRunner} runner
 * @param {{ arg: Function, pe64: boolean, writePtr: Function, alloc: Function, S: Function, n32: Function, readCString: Function }} helpers
 */
export function createOpenGLStubs(runner, helpers) {
  const { arg, pe64, writePtr, alloc, S, n32, readCString } = helpers;

  function argf(cpu, i) {
    if (pe64) return xmmF32(cpu, i);
    return f32(arg(cpu, i) >>> 0);
  }

  const host = new HostGL({
    display: runner.display,
    log: (t) => runner.writeConsole(t),
  });
  runner.hostGL = host;

  const procAddrs = new Map();
  const stringCache = new Map();

  function guestString(s) {
    if (stringCache.has(s)) return stringCache.get(s);
    const bytes = [...new TextEncoder().encode(s + "\0")];
    const p = alloc(bytes.length);
    for (let i = 0; i < bytes.length; i++) runner.cpu.writeU8(p + i, bytes[i]);
    stringCache.set(s, p);
    return p;
  }

  function writeInts(ptr, values) {
    if (!ptr) return;
    const p = Number(ptr);
    for (let i = 0; i < values.length; i++) runner.cpu.writeU32(p + i * 4, values[i] | 0);
  }

  function readGuestBytes(ptr, size) {
    if (!ptr || size <= 0) return null;
    const out = new Uint8Array(size);
    const p = Number(ptr);
    for (let i = 0; i < size; i++) out[i] = runner.cpu.readU8(p + i);
    return out;
  }

  function readGuestF32(ptr, count) {
    const bytes = readGuestBytes(ptr, count * 4);
    return bytes ? new Float32Array(bytes.buffer) : new Float32Array(count);
  }

  function readShaderSource(cpu, count, stringsPtr, lengthsPtr) {
    let src = "";
    const n = Math.max(0, count | 0);
    for (let i = 0; i < n; i++) {
      const sp = pe64
        ? Number(cpu.readU64(Number(stringsPtr) + i * 8))
        : cpu.readU32(Number(stringsPtr) + i * 4);
      let len = -1;
      if (lengthsPtr) {
        len = cpu.readU32(Number(lengthsPtr) + i * 4) | 0;
      }
      if (len < 0) src += readCString(cpu, sp);
      else {
        for (let j = 0; j < len; j++) src += String.fromCharCode(cpu.readU8(Number(sp) + j));
      }
    }
    return src;
  }

  function genObjects(mapName, factory, cpu) {
    const n = arg(cpu, 0) | 0;
    const ptr = Number(arg(cpu, 1));
    host.gen(host[mapName], factory, n, (i, id) => {
      if (ptr) cpu.writeU32(ptr + i * 4, id);
    });
    return 0;
  }

  const api = {
    "gdi32::choosepixelformat": () => S(n32(2), 1),
    "gdi32::setpixelformat": (cpu) => {
      void arg(cpu, 0);
      const ok = host.ensure(runner.display?.width || 640, runner.display?.height || 400);
      runner.writeConsole(
        ok
          ? `[HostGL] SetPixelFormat → ${host.gl ? (host.isWebGL2 ? "WebGL2" : "WebGL") : "software"} ${host.width}×${host.height}\n`
          : "[HostGL] SetPixelFormat failed\n"
      );
      return S(n32(3), ok ? 1 : 0);
    },
    "gdi32::describepixelformat": (cpu) => {
      const pfd = Number(arg(cpu, 2));
      const bytes = arg(cpu, 3) >>> 0;
      if (pfd && bytes >= 40) {
        cpu.writeU16(pfd, 40);
        cpu.writeU16(pfd + 2, 1);
        cpu.writeU32(pfd + 4, 0x25);
        cpu.writeU8(pfd + 8, 2);
        cpu.writeU8(pfd + 9, 32);
        cpu.writeU8(pfd + 23, 8);
        cpu.writeU8(pfd + 24, 24);
        cpu.writeU8(pfd + 25, 8);
      }
      return S(n32(4), bytes ? Math.min(bytes, 40) : 40);
    },
    "gdi32::getpixelformat": () => S(n32(1), 1),
    "gdi32::swapbuffers": () => {
      host.swap();
      return S(n32(1), 1);
    },

    "opengl32::wglcreatecontext": (cpu) => {
      void arg(cpu, 0);
      const ctx = host.createContext();
      if (ctx) runner.writeConsole(`[HostGL] wglCreateContext → 0x${ctx.toString(16)}\n`);
      return ctx;
    },
    "opengl32::wglmakecurrent": (cpu) => host.makeCurrent(arg(cpu, 0), arg(cpu, 1)),
    "opengl32::wgldeletecontext": (cpu) => host.deleteContext(arg(cpu, 0)),
    "opengl32::wglgetcurrentcontext": () => host.currentCtx,
    "opengl32::wglgetcurrentdc": () => (host.currentCtx ? 0x3000 : 0),
    "opengl32::wglsharelists": () => 1,
    "opengl32::wglgetprocaddress": (cpu) => resolveProc(readCString(cpu, arg(cpu, 0))),
    "opengl32::wglcreatecontextattribsarb": (cpu) => {
      void arg(cpu, 0); void arg(cpu, 1); void arg(cpu, 2);
      return host.createContext();
    },
    "opengl32::wglchoosepixelformatarb": (cpu) => {
      const n = Number(arg(cpu, 4)) || 1;
      const out = Number(arg(cpu, 3));
      const nOut = Number(arg(cpu, 5));
      if (out) cpu.writeU32(out, 1);
      if (nOut) cpu.writeU32(nOut, 1);
      void n;
      return 1;
    },
    "opengl32::wglgetextensionsstringarb": () => guestString(host._extensions),
    "opengl32::wglgetextensionsstringext": () => guestString(host._extensions),
    "opengl32::wglswapintervalext": () => 1,

    "opengl32::glclearcolor": (cpu) => {
      host.clearColor(argf(cpu, 0), argf(cpu, 1), argf(cpu, 2), argf(cpu, 3));
      return 0;
    },
    "opengl32::glclear": (cpu) => { host.clear(arg(cpu, 0) >>> 0); return 0; },
    "opengl32::glviewport": (cpu) => {
      host.setViewport(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return 0;
    },
    "opengl32::glscissor": (cpu) => {
      host.scissor(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return 0;
    },
    "opengl32::glenable": (cpu) => { host.enable(arg(cpu, 0)); return 0; },
    "opengl32::gldisable": (cpu) => { host.disable(arg(cpu, 0)); return 0; },
    "opengl32::glgeterror": () => host.getError(),
    "opengl32::glgetstring": (cpu) => guestString(host.getString(arg(cpu, 0))),
    "opengl32::glgetstringi": (cpu) => guestString(host.getStringi(arg(cpu, 0), arg(cpu, 1))),
    "opengl32::glgetintegerv": (cpu) => {
      host.getIntegerv(arg(cpu, 0), (...vals) => writeInts(arg(cpu, 1), vals));
      return 0;
    },
    "opengl32::glflush": () => { host.flush(); return 0; },
    "opengl32::glfinish": () => { host.finish(); return 0; },
    "opengl32::glcolormask": (cpu) => {
      if (host.gl) host.gl.colorMask(!!arg(cpu, 0), !!arg(cpu, 1), !!arg(cpu, 2), !!arg(cpu, 3));
      return 0;
    },
    "opengl32::gldepthmask": (cpu) => {
      if (host.gl) host.gl.depthMask(!!arg(cpu, 0));
      return 0;
    },
    "opengl32::gldepthfunc": (cpu) => {
      if (host.gl) host.gl.depthFunc(arg(cpu, 0));
      return 0;
    },
    "opengl32::glcleardepth": (cpu) => {
      const d = pe64 ? xmmF32(cpu, 0) : f32(arg(cpu, 0) >>> 0);
      if (host.gl) host.gl.clearDepth(d);
      return 0;
    },
    "opengl32::glcleardepthf": (cpu) => api["opengl32::glcleardepth"](cpu),
    "opengl32::glclearstencil": (cpu) => {
      if (host.gl) host.gl.clearStencil(arg(cpu, 0) | 0);
      return 0;
    },
    "opengl32::glhint": () => 0,
    "opengl32::glpixelstorei": (cpu) => {
      host.pixelStorei(arg(cpu, 0), arg(cpu, 1));
      return 0;
    },
    "opengl32::glreadbuffer": () => 0,
    "opengl32::gldrawbuffer": () => 0,
    "opengl32::glblendfunc": (cpu) => { host.blendFunc(arg(cpu, 0), arg(cpu, 1)); return 0; },
    "opengl32::glblendfuncseparate": (cpu) => {
      host.blendFuncSeparate(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return 0;
    },
    "opengl32::glblendequation": (cpu) => { host.blendEquation(arg(cpu, 0)); return 0; },
    "opengl32::glcullface": (cpu) => { host.cullFace(arg(cpu, 0)); return 0; },
    "opengl32::glfrontface": (cpu) => { host.frontFace(arg(cpu, 0)); return 0; },

    // textures
    "opengl32::glgentextures": (cpu) => genObjects("textures", () => host.gl.createTexture(), cpu),
    "opengl32::gldeletetextures": (cpu) => {
      const n = arg(cpu, 0) | 0;
      const ptr = Number(arg(cpu, 1));
      for (let i = 0; i < n; i++) {
        host.deleteOne(host.textures, cpu.readU32(ptr + i * 4), (t) => host.gl.deleteTexture(t));
      }
      return 0;
    },
    "opengl32::glbindtexture": (cpu) => { host.bindTexture(arg(cpu, 0), arg(cpu, 1)); return 0; },
    "opengl32::glactivetexture": (cpu) => { host.activeTexture(arg(cpu, 0)); return 0; },
    "opengl32::gltexparameteri": (cpu) => {
      host.texParameteri(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2));
      return 0;
    },
    "opengl32::glteximage2d": (cpu) => {
      const target = arg(cpu, 0);
      const level = arg(cpu, 1);
      const internalFormat = arg(cpu, 2);
      const width = arg(cpu, 3) | 0;
      const height = arg(cpu, 4) | 0;
      const border = arg(cpu, 5);
      const format = arg(cpu, 6);
      const type = arg(cpu, 7);
      const dataPtr = arg(cpu, 8);
      // Rough size estimate for RGBA8
      const bpp = 4;
      const data = dataPtr ? readGuestBytes(dataPtr, Math.max(0, width * height * bpp)) : null;
      host.texImage2D(target, level, internalFormat, width, height, border, format, type, data);
      return 0;
    },
    "opengl32::glgeneratemipmap": (cpu) => { host.generateMipmap(arg(cpu, 0)); return 0; },

    // buffers
    "opengl32::glgenbuffers": (cpu) => genObjects("buffers", () => host.gl.createBuffer(), cpu),
    "opengl32::gldeletebuffers": (cpu) => {
      const n = arg(cpu, 0) | 0;
      const ptr = Number(arg(cpu, 1));
      for (let i = 0; i < n; i++) {
        host.deleteOne(host.buffers, cpu.readU32(ptr + i * 4), (b) => host.gl.deleteBuffer(b));
      }
      return 0;
    },
    "opengl32::glbindbuffer": (cpu) => { host.bindBuffer(arg(cpu, 0), arg(cpu, 1)); return 0; },
    "opengl32::glbufferdata": (cpu) => {
      const target = arg(cpu, 0);
      const size = Number(arg(cpu, 1));
      const dataPtr = arg(cpu, 2);
      const usage = arg(cpu, 3);
      const data = dataPtr ? readGuestBytes(dataPtr, size) : size;
      host.bufferData(target, data, usage);
      return 0;
    },
    "opengl32::glbuffersubdata": (cpu) => {
      const target = arg(cpu, 0);
      const offset = Number(arg(cpu, 1));
      const size = Number(arg(cpu, 2));
      const dataPtr = arg(cpu, 3);
      host.bufferSubData(target, offset, readGuestBytes(dataPtr, size));
      return 0;
    },

    // VAO
    "opengl32::glgenvertexarrays": (cpu) =>
      genObjects("vaos", () => (host.gl.createVertexArray ? host.gl.createVertexArray() : null), cpu),
    "opengl32::gldeletevertexarrays": (cpu) => {
      const n = arg(cpu, 0) | 0;
      const ptr = Number(arg(cpu, 1));
      for (let i = 0; i < n; i++) {
        host.deleteOne(host.vaos, cpu.readU32(ptr + i * 4), (v) => host.gl.deleteVertexArray?.(v));
      }
      return 0;
    },
    "opengl32::glbindvertexarray": (cpu) => { host.bindVertexArray(arg(cpu, 0)); return 0; },
    "opengl32::glenablevertexattribarray": (cpu) => {
      host.enableVertexAttribArray(arg(cpu, 0));
      return 0;
    },
    "opengl32::gldisablevertexattribarray": (cpu) => {
      host.disableVertexAttribArray(arg(cpu, 0));
      return 0;
    },
    "opengl32::glvertexattribpointer": (cpu) => {
      host.vertexAttribPointer(
        arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3), arg(cpu, 4), Number(arg(cpu, 5))
      );
      return 0;
    },

    // shaders / programs
    "opengl32::glcreateshader": (cpu) => host.createShader(arg(cpu, 0)),
    "opengl32::glshadersource": (cpu) => {
      const id = arg(cpu, 0);
      const count = arg(cpu, 1);
      const strings = arg(cpu, 2);
      const lengths = arg(cpu, 3);
      host.shaderSource(id, readShaderSource(cpu, count, strings, lengths));
      return 0;
    },
    "opengl32::glcompileshader": (cpu) => { host.compileShader(arg(cpu, 0)); return 0; },
    "opengl32::glgetshaderiv": (cpu) => {
      const v = host.getShaderiv(arg(cpu, 0), arg(cpu, 1));
      writeInts(arg(cpu, 2), [v]);
      return 0;
    },
    "opengl32::glgetshaderinfolog": (cpu) => {
      const log = host.getShaderInfoLog(arg(cpu, 0));
      const buf = Number(arg(cpu, 2));
      const max = arg(cpu, 1) | 0;
      const lenPtr = Number(arg(cpu, 3));
      const n = Math.min(log.length, Math.max(0, max - 1));
      for (let i = 0; i < n; i++) cpu.writeU8(buf + i, log.charCodeAt(i));
      if (max > 0) cpu.writeU8(buf + n, 0);
      if (lenPtr) cpu.writeU32(lenPtr, n);
      return 0;
    },
    "opengl32::gldeleteshader": (cpu) => {
      host.deleteOne(host.shaders, arg(cpu, 0), (s) => host.gl.deleteShader(s));
      return 0;
    },
    "opengl32::glcreateprogram": () => host.createProgram(),
    "opengl32::glattachshader": (cpu) => {
      host.attachShader(arg(cpu, 0), arg(cpu, 1));
      return 0;
    },
    "opengl32::gllinkprogram": (cpu) => { host.linkProgram(arg(cpu, 0)); return 0; },
    "opengl32::glgetprogramiv": (cpu) => {
      writeInts(arg(cpu, 2), [host.getProgramiv(arg(cpu, 0), arg(cpu, 1))]);
      return 0;
    },
    "opengl32::glgetprograminfolog": (cpu) => {
      const log = host.getProgramInfoLog(arg(cpu, 0));
      const buf = Number(arg(cpu, 2));
      const max = arg(cpu, 1) | 0;
      const lenPtr = Number(arg(cpu, 3));
      const n = Math.min(log.length, Math.max(0, max - 1));
      for (let i = 0; i < n; i++) cpu.writeU8(buf + i, log.charCodeAt(i));
      if (max > 0) cpu.writeU8(buf + n, 0);
      if (lenPtr) cpu.writeU32(lenPtr, n);
      return 0;
    },
    "opengl32::gluseprogram": (cpu) => { host.useProgram(arg(cpu, 0)); return 0; },
    "opengl32::gldeleteprogram": (cpu) => {
      host.deleteOne(host.programs, arg(cpu, 0), (p) => host.gl.deleteProgram(p));
      return 0;
    },
    "opengl32::glgetuniformlocation": (cpu) =>
      host.getUniformLocation(arg(cpu, 0), readCString(cpu, arg(cpu, 1))),
    "opengl32::glgetattriblocation": (cpu) =>
      host.getAttribLocation(arg(cpu, 0), readCString(cpu, arg(cpu, 1))),
    "opengl32::gluniform1i": (cpu) => { host.uniform1i(arg(cpu, 0), arg(cpu, 1)); return 0; },
    "opengl32::gluniform1f": (cpu) => { host.uniform1f(arg(cpu, 0), argf(cpu, 1)); return 0; },
    "opengl32::gluniform2f": (cpu) => {
      host.uniform2f(arg(cpu, 0), argf(cpu, 1), argf(cpu, 2));
      return 0;
    },
    "opengl32::gluniform3f": (cpu) => {
      host.uniform3f(arg(cpu, 0), argf(cpu, 1), argf(cpu, 2), argf(cpu, 3));
      return 0;
    },
    "opengl32::gluniform4f": (cpu) => {
      // 5th float may be stack on x64 after xmm0-3
      const loc = arg(cpu, 0);
      if (pe64) {
        host.uniform4f(loc, xmmF32(cpu, 0), xmmF32(cpu, 1), xmmF32(cpu, 2), xmmF32(cpu, 3));
      } else {
        host.uniform4f(loc, argf(cpu, 1), argf(cpu, 2), argf(cpu, 3), argf(cpu, 4));
      }
      return 0;
    },
    "opengl32::gluniformmatrix4fv": (cpu) => {
      const loc = arg(cpu, 0);
      const count = arg(cpu, 1) | 0;
      const transpose = arg(cpu, 2);
      const ptr = arg(cpu, 3);
      host.uniformMatrix4fv(loc, transpose, readGuestF32(ptr, 16 * Math.max(1, count)));
      return 0;
    },

    // draw
    "opengl32::gldrawarrays": (cpu) => {
      host.drawArrays(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2));
      return 0;
    },
    "opengl32::gldrawelements": (cpu) => {
      host.drawElements(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), Number(arg(cpu, 3)));
      return 0;
    },

    // FBO
    "opengl32::glgenframebuffers": (cpu) =>
      genObjects("framebuffers", () => host.gl.createFramebuffer(), cpu),
    "opengl32::gldeleteframebuffers": (cpu) => {
      const n = arg(cpu, 0) | 0;
      const ptr = Number(arg(cpu, 1));
      for (let i = 0; i < n; i++) {
        host.deleteOne(host.framebuffers, cpu.readU32(ptr + i * 4), (f) => host.gl.deleteFramebuffer(f));
      }
      return 0;
    },
    "opengl32::glbindframebuffer": (cpu) => {
      host.bindFramebuffer(arg(cpu, 0), arg(cpu, 1));
      return 0;
    },
    "opengl32::glframebuffertexture2d": (cpu) => {
      host.framebufferTexture2D(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3), arg(cpu, 4));
      return 0;
    },
    "opengl32::glcheckframebufferstatus": (cpu) => host.checkFramebufferStatus(arg(cpu, 0)),
    "opengl32::glgenrenderbuffers": (cpu) =>
      genObjects("renderbuffers", () => host.gl.createRenderbuffer(), cpu),
    "opengl32::glbindrenderbuffer": (cpu) => {
      host.bindRenderbuffer(arg(cpu, 0), arg(cpu, 1));
      return 0;
    },
    "opengl32::glrenderbufferstorage": (cpu) => {
      host.renderbufferStorage(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return 0;
    },
    "opengl32::glframebufferrenderbuffer": (cpu) => {
      host.framebufferRenderbuffer(arg(cpu, 0), arg(cpu, 1), arg(cpu, 2), arg(cpu, 3));
      return 0;
    },
  };

  const byName = new Map();
  for (const [k, fn] of Object.entries(api)) {
    const short = k.includes("::") ? k.split("::")[1] : k;
    byName.set(short.toLowerCase(), fn);
    byName.set(short, fn);
    byName.set(canonName(short), fn);
    byName.set(canonName(short).toLowerCase(), fn);
  }
  // EXT/ARB aliases → core handlers
  const aliases = [
    ["glGenVertexArrays", "glgenvertexarrays"],
    ["glBindVertexArray", "glbindvertexarray"],
    ["glDeleteVertexArrays", "gldeletevertexarrays"],
    ["glGenFramebuffers", "glgenframebuffers"],
    ["glBindFramebuffer", "glbindframebuffer"],
    ["glDeleteFramebuffers", "gldeleteframebuffers"],
    ["glFramebufferTexture2D", "glframebuffertexture2d"],
    ["glCheckFramebufferStatus", "glcheckframebufferstatus"],
    ["glGenRenderbuffers", "glgenrenderbuffers"],
    ["glBindRenderbuffer", "glbindrenderbuffer"],
    ["glRenderbufferStorage", "glrenderbufferstorage"],
    ["glFramebufferRenderbuffer", "glframebufferrenderbuffer"],
    ["glGenerateMipmap", "glgeneratemipmap"],
    ["glActiveTexture", "glactivetexture"],
    ["glBlendFuncSeparate", "glblendfuncseparate"],
    ["glBlendEquation", "glblendequation"],
    ["glGetStringi", "glgetstringi"],
    ["glClearDepthf", "glcleardepthf"],
  ];
  for (const [pretty, key] of aliases) {
    const h = byName.get(key);
    if (h) {
      byName.set(pretty, h);
      byName.set(pretty.toLowerCase(), h);
      byName.set(pretty + "ARB", h);
      byName.set(pretty + "EXT", h);
      byName.set((pretty + "ARB").toLowerCase(), h);
      byName.set((pretty + "EXT").toLowerCase(), h);
    }
  }

  const missingLogged = new Set();

  function resolveProc(name) {
    if (!name) return 0;
    const key = String(name);
    if (procAddrs.has(key)) return procAddrs.get(key);
    let handler =
      byName.get(key) ||
      byName.get(key.toLowerCase()) ||
      byName.get(canonName(key)) ||
      byName.get(canonName(key).toLowerCase());
    if (!handler) {
      // Never return NULL for GL/WGL lookups — Godot may call the result
      // without a null check (legacy entry-point probes especially).
      if (!missingLogged.has(key)) {
        missingLogged.add(key);
        if (missingLogged.size <= 30) {
          runner.writeConsole(`[HostGL] missing wglGetProcAddress: ${key} (noop stub)\n`);
        } else if (missingLogged.size === 31) {
          runner.writeConsole(`[HostGL] …further missing GL procs use noop stubs\n`);
        }
      }
      handler = () => 0;
    }
    const stubAddr = runner.nextStub;
    runner.nextStub += 32;
    runner.importMap.set(runner.pe64 ? stubAddr : stubAddr >>> 0, {
      dll: "opengl32",
      fn: key,
      handler,
    });
    procAddrs.set(key, stubAddr);
    return stubAddr;
  }

  function installFakeModule() {
    if (runner._openglModuleBase) return runner._openglModuleBase;
    const base = alloc(0x1000);
    runner._openglModuleBase = base;
    const exports = new Map();
    const exportsByOrd = new Map();
    let ord = 1;
    for (const [k] of Object.entries(api)) {
      if (!k.startsWith("opengl32::")) continue;
      const fn = k.slice("opengl32::".length);
      const addr = resolveProc(fn);
      const pretty = canonName(fn);
      exports.set(fn, addr);
      exports.set(fn.toLowerCase(), addr);
      exports.set(pretty, addr);
      exports.set(pretty.toLowerCase(), addr);
      exportsByOrd.set(ord++, addr);
    }
    const mod = {
      name: "opengl32.dll",
      nxw: { isDll: true, manifest: { dll: true } },
      base,
      exports,
      exportsByOrd,
    };
    runner.modules.push(mod);
    runner.moduleByName.set("opengl32", mod);
    runner.moduleByName.set("opengl32.dll", mod);
    return base;
  }

  return { api, host, resolveProc, installFakeModule };
}
