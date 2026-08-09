/**
 * Host WebGL2 backend for guest OpenGL/WGL calls.
 * Milestone 2: clear/swap + shaders, buffers, textures, drawArrays/Elements.
 */

export class HostGL {
  /**
   * @param {{ display?: import("../display.js").DisplaySurface, log?: (s: string) => void }} [opts]
   */
  constructor(opts = {}) {
    this.display = opts.display || null;
    this.log = typeof opts.log === "function" ? opts.log : () => {};
    /** @type {WebGL2RenderingContext | WebGLRenderingContext | null} */
    this.gl = null;
    this.canvas = null;
    this._soft = null;
    this.width = 640;
    this.height = 400;
    this.currentCtx = 0;
    this.nextCtx = 1;
    /** @type {Map<number, { id: number }>} */
    this.contexts = new Map();
    this.clearR = 0;
    this.clearG = 0;
    this.clearB = 0;
    this.clearA = 1;
    this.vp = { x: 0, y: 0, w: 640, h: 400 };
    this.swapCount = 0;
    this.drawCount = 0;
    this.ready = false;
    this.lastError = 0;
    this.isWebGL2 = false;
    this._loggedSoft = false;
    this._extensions = [
      "GL_ARB_framebuffer_object",
      "GL_ARB_vertex_array_object",
      "GL_ARB_texture_float",
      "GL_EXT_texture_filter_anisotropic",
      "WGL_ARB_create_context",
      "WGL_ARB_pixel_format",
      "WGL_EXT_swap_control",
    ].join(" ");

    this.nextObj = 1;
    /** @type {Map<number, WebGLTexture>} */
    this.textures = new Map();
    /** @type {Map<number, WebGLBuffer>} */
    this.buffers = new Map();
    /** @type {Map<number, WebGLVertexArrayObject>} */
    this.vaos = new Map();
    /** @type {Map<number, WebGLShader>} */
    this.shaders = new Map();
    /** @type {Map<number, WebGLProgram>} */
    this.programs = new Map();
    /** @type {Map<number, WebGLFramebuffer>} */
    this.framebuffers = new Map();
    /** @type {Map<number, WebGLRenderbuffer>} */
    this.renderbuffers = new Map();
    /** @type {Map<number, string>} */
    this.shaderSources = new Map();
    this.activeTexUnit = 0;
    this.boundProgram = 0;
    /** @type {Map<number, WebGLUniformLocation>} */
    this._uniformLocs = new Map();
  }

  attachDisplay(display) {
    this.display = display;
  }

  ensure(width, height) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);

    // Resize existing context without destroying GL objects.
    if (this.ready && (this.gl || this._soft) && this.canvas) {
      if (this.width !== w || this.height !== h) {
        this.width = w;
        this.height = h;
        this.canvas.width = w;
        this.canvas.height = h;
        this.vp = { x: 0, y: 0, w, h };
        if (this.gl) this.gl.viewport(0, 0, w, h);
      }
      return true;
    }
    if (this.ready && this._soft && !this.canvas) {
      if (this.width !== w || this.height !== h) {
        this.width = w;
        this.height = h;
        this._soft = new Uint8ClampedArray(w * h * 4);
        this.vp = { x: 0, y: 0, w, h };
      }
      return true;
    }

    this.width = w;
    this.height = h;
    this.gl = null;
    this.canvas = null;
    this._soft = null;

    if (typeof OffscreenCanvas !== "undefined") {
      this.canvas = new OffscreenCanvas(w, h);
    } else if (typeof document !== "undefined") {
      this.canvas = document.createElement("canvas");
      this.canvas.width = w;
      this.canvas.height = h;
    }

    if (this.canvas) {
      const attrs = {
        alpha: false,
        depth: true,
        stencil: true,
        antialias: false,
        preserveDrawingBuffer: true,
        premultipliedAlpha: false,
      };
      this.gl =
        this.canvas.getContext("webgl2", attrs) ||
        this.canvas.getContext("webgl", attrs);
      this.isWebGL2 = !!(this.gl && typeof WebGL2RenderingContext !== "undefined" &&
        this.gl instanceof WebGL2RenderingContext);
    }

    if (!this.gl) {
      this._soft = new Uint8ClampedArray(w * h * 4);
      if (!this._loggedSoft) {
        this._loggedSoft = true;
        this.log("[HostGL] WebGL unavailable — using software backbuffer\n");
      }
    } else if (!this._loggedSoft) {
      this.log(`[HostGL] using ${this.isWebGL2 ? "WebGL2" : "WebGL"}\n`);
    }

    this.ready = true;
    this.vp = { x: 0, y: 0, w, h };
    if (this.gl) {
      this.gl.viewport(0, 0, w, h);
      this.gl.clearColor(this.clearR, this.clearG, this.clearB, this.clearA);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT | this.gl.DEPTH_BUFFER_BIT);
    } else {
      this._softClear();
    }
    return true;
  }

  _softClear() {
    if (!this._soft) return;
    const r = Math.max(0, Math.min(255, (this.clearR * 255) | 0));
    const g = Math.max(0, Math.min(255, (this.clearG * 255) | 0));
    const b = Math.max(0, Math.min(255, (this.clearB * 255) | 0));
    const a = Math.max(0, Math.min(255, (this.clearA * 255) | 0));
    for (let i = 0; i < this._soft.length; i += 4) {
      this._soft[i] = r;
      this._soft[i + 1] = g;
      this._soft[i + 2] = b;
      this._soft[i + 3] = a;
    }
  }

  _allocId() {
    return this.nextObj++;
  }

  createContext() {
    if (!this.ensure(this.display?.width || this.width, this.display?.height || this.height)) {
      return 0;
    }
    const id = this.nextCtx++;
    this.contexts.set(id, { id });
    return id;
  }

  makeCurrent(hdc, hglrc) {
    void hdc;
    if (!hglrc) {
      this.currentCtx = 0;
      return 1;
    }
    if (!this.contexts.has(hglrc >>> 0)) return 0;
    this.currentCtx = hglrc >>> 0;
    if (this.display) this.ensure(this.display.width, this.display.height);
    return 1;
  }

  deleteContext(hglrc) {
    this.contexts.delete(hglrc >>> 0);
    if (this.currentCtx === (hglrc >>> 0)) this.currentCtx = 0;
    return 1;
  }

  clearColor(r, g, b, a) {
    this.clearR = +r;
    this.clearG = +g;
    this.clearB = +b;
    this.clearA = +a;
    if (this.gl) this.gl.clearColor(this.clearR, this.clearG, this.clearB, this.clearA);
  }

  clear(mask) {
    if (!this.currentCtx || !this.ready) return;
    if (this.gl) {
      let m = 0;
      if (mask & 0x4000) m |= this.gl.COLOR_BUFFER_BIT;
      if (mask & 0x0100) m |= this.gl.DEPTH_BUFFER_BIT;
      if (mask & 0x0400) m |= this.gl.STENCIL_BUFFER_BIT;
      if (!m) m = this.gl.COLOR_BUFFER_BIT;
      this.gl.clear(m);
    } else {
      this._softClear();
    }
    this.drawCount++;
    if (this.display) this.display.contentDraws++;
  }

  setViewport(x, y, w, h) {
    this.vp = { x: x | 0, y: y | 0, w: w | 0, h: h | 0 };
    if (this.gl) this.gl.viewport(x | 0, y | 0, w | 0, h | 0);
  }

  scissor(x, y, w, h) {
    if (this.gl) this.gl.scissor(x | 0, y | 0, w | 0, h | 0);
  }

  enable(cap) {
    const c = this._mapCap(cap);
    if (this.gl && c) this.gl.enable(c);
  }

  disable(cap) {
    const c = this._mapCap(cap);
    if (this.gl && c) this.gl.disable(c);
  }

  _mapCap(cap) {
    if (!this.gl) return 0;
    const g = this.gl;
    switch (cap >>> 0) {
      case 0x0b71: return g.DEPTH_TEST;
      case 0x0be2: return g.BLEND;
      case 0x0b44: return g.CULL_FACE;
      case 0x0c11: return g.SCISSOR_TEST;
      case 0x0b90: return g.STENCIL_TEST;
      case 0x0b50: return g.DITHER;
      case 0x8037: return g.POLYGON_OFFSET_FILL;
      case 0x8db9: return g.SAMPLE_ALPHA_TO_COVERAGE;
      default: return 0;
    }
  }

  _mapTarget(t) {
    if (!this.gl) return 0;
    const g = this.gl;
    switch (t >>> 0) {
      case 0x0de1: return g.TEXTURE_2D;
      case 0x8513: return g.TEXTURE_CUBE_MAP;
      case 0x8c1a: return g.TEXTURE_2D_ARRAY || g.TEXTURE_2D;
      case 0x8892: return g.ARRAY_BUFFER;
      case 0x8893: return g.ELEMENT_ARRAY_BUFFER;
      case 0x8c8e: return g.UNIFORM_BUFFER || 0;
      case 0x8d40: return g.FRAMEBUFFER;
      case 0x8d41: return g.RENDERBUFFER;
      case 0x8ca8: return g.READ_FRAMEBUFFER || g.FRAMEBUFFER;
      case 0x8ca9: return g.DRAW_FRAMEBUFFER || g.FRAMEBUFFER;
      default: return t;
    }
  }

  _mapType(t) {
    if (!this.gl) return 0;
    const g = this.gl;
    switch (t >>> 0) {
      case 0x1400: return g.BYTE;
      case 0x1401: return g.UNSIGNED_BYTE;
      case 0x1402: return g.SHORT;
      case 0x1403: return g.UNSIGNED_SHORT;
      case 0x1404: return g.INT;
      case 0x1405: return g.UNSIGNED_INT;
      case 0x1406: return g.FLOAT;
      case 0x1907: return g.RGB;
      case 0x1908: return g.RGBA;
      case 0x1909: return g.LUMINANCE;
      case 0x190a: return g.LUMINANCE_ALPHA;
      case 0x1902: return g.DEPTH_COMPONENT;
      case 0x8058: return g.RGBA8 || g.RGBA;
      case 0x81a5: return g.DEPTH_COMPONENT16;
      case 0x88e0: return g.STATIC_DRAW;
      case 0x88e4: return g.STREAM_DRAW;
      case 0x88e8: return g.DYNAMIC_DRAW;
      case 0x0004: return g.TRIANGLES;
      case 0x0005: return g.TRIANGLE_STRIP;
      case 0x0006: return g.TRIANGLE_FAN;
      case 0x0001: return g.LINES;
      case 0x0000: return g.POINTS;
      default: return t;
    }
  }

  getString(name) {
    switch (name >>> 0) {
      case 0x1f00: return "Exe-To-Web";
      case 0x1f01: return this.gl ? "HostGL WebGL" : "HostGL Software";
      case 0x1f02:
        return this.isWebGL2 ? "3.3.0 NXW-HostGL (WebGL2)" : "2.1.0 NXW-HostGL (WebGL)";
      case 0x1f03: return this._extensions;
      case 0x8b8c: return this.isWebGL2 ? "3.30 NXW-HostGL" : "1.20 NXW-HostGL";
      default: return "";
    }
  }

  getStringi(name, index) {
    if ((name >>> 0) === 0x1f03) {
      const parts = this._extensions.split(/\s+/).filter(Boolean);
      return parts[index >>> 0] || "";
    }
    return "";
  }

  getIntegerv(pname, outWrite) {
    const gl = this.gl;
    const p = pname >>> 0;
    if (!gl) {
      if (p === 0x0ba2) outWrite(this.vp.x, this.vp.y, this.vp.w, this.vp.h);
      else if (p === 0x0d33) outWrite(2048);
      else outWrite(0);
      return;
    }
    switch (p) {
      case 0x0ba2:
        outWrite(this.vp.x, this.vp.y, this.vp.w, this.vp.h);
        return;
      case 0x0d33:
        outWrite(gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048);
        return;
      case 0x0d3a:
        outWrite(this.width, this.height);
        return;
      case 0x8869:
        outWrite(gl.getParameter(gl.MAX_DRAW_BUFFERS) || 1);
        return;
      case 0x8b4d:
        outWrite(gl.getParameter(gl.MAX_VERTEX_ATTRIBS) || 16);
        return;
      case 0x84e8:
        outWrite(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) || 16);
        return;
      case 0x8b8d: // GL_CURRENT_PROGRAM
        outWrite(this.boundProgram);
        return;
      case 0x821b: // GL_MAJOR_VERSION
        outWrite(this.isWebGL2 ? 3 : 2);
        return;
      case 0x821c: // GL_MINOR_VERSION
        outWrite(this.isWebGL2 ? 3 : 0);
        return;
      case 0x821d: // GL_NUM_EXTENSIONS
        outWrite(this._extensions.split(/\s+/).filter(Boolean).length);
        return;
      default: {
        try {
          const v = gl.getParameter(p);
          if (typeof v === "number") outWrite(v);
          else if (Array.isArray(v) || (v && typeof v.length === "number")) {
            outWrite(...[...v].map((x) => x | 0));
          } else outWrite(0);
        } catch {
          outWrite(0);
        }
      }
    }
  }

  getError() {
    const e = this.lastError;
    this.lastError = 0;
    if (this.gl) {
      const ge = this.gl.getError();
      if (ge) return ge;
    }
    return e;
  }

  // ---- objects ----
  gen(map, factory, n, writeId) {
    for (let i = 0; i < n; i++) {
      const id = this._allocId();
      if (this.gl && factory) map.set(id, factory());
      else map.set(id, null);
      writeId(i, id);
    }
  }

  deleteOne(map, id, deleter) {
    const obj = map.get(id >>> 0);
    if (obj && this.gl && deleter) deleter(obj);
    map.delete(id >>> 0);
  }

  createShader(type) {
    if (!this.gl) return this._allocId();
    const t = type >>> 0;
    const glType =
      t === 0x8b31 || t === this.gl.VERTEX_SHADER
        ? this.gl.VERTEX_SHADER
        : t === 0x8b30 || t === this.gl.FRAGMENT_SHADER
          ? this.gl.FRAGMENT_SHADER
          : this.gl.FRAGMENT_SHADER;
    const sh = this.gl.createShader(glType);
    const id = this._allocId();
    this.shaders.set(id, sh);
    return id;
  }

  shaderSource(id, source) {
    this.shaderSources.set(id >>> 0, source);
    if (this.gl) {
      const sh = this.shaders.get(id >>> 0);
      if (sh) this.gl.shaderSource(sh, source);
    }
  }

  compileShader(id) {
    if (!this.gl) return;
    const sh = this.shaders.get(id >>> 0);
    if (sh) this.gl.compileShader(sh);
  }

  getShaderiv(id, pname) {
    if (!this.gl) return pname === 0x8b81 ? 1 : 0; // COMPILE_STATUS
    const sh = this.shaders.get(id >>> 0);
    if (!sh) return 0;
    if (pname === 0x8b81) return this.gl.getShaderParameter(sh, this.gl.COMPILE_STATUS) ? 1 : 0;
    if (pname === 0x8b84) return (this.gl.getShaderInfoLog(sh) || "").length;
    return 0;
  }

  getShaderInfoLog(id) {
    if (!this.gl) return "";
    const sh = this.shaders.get(id >>> 0);
    return sh ? (this.gl.getShaderInfoLog(sh) || "") : "";
  }

  createProgram() {
    if (!this.gl) return this._allocId();
    const p = this.gl.createProgram();
    const id = this._allocId();
    this.programs.set(id, p);
    return id;
  }

  attachShader(prog, sh) {
    if (!this.gl) return;
    const p = this.programs.get(prog >>> 0);
    const s = this.shaders.get(sh >>> 0);
    if (p && s) this.gl.attachShader(p, s);
  }

  linkProgram(prog) {
    if (!this.gl) return;
    const p = this.programs.get(prog >>> 0);
    if (p) this.gl.linkProgram(p);
  }

  getProgramiv(id, pname) {
    if (!this.gl) return pname === 0x8b82 ? 1 : 0; // LINK_STATUS
    const p = this.programs.get(id >>> 0);
    if (!p) return 0;
    if (pname === 0x8b82) return this.gl.getProgramParameter(p, this.gl.LINK_STATUS) ? 1 : 0;
    if (pname === 0x8b84) return (this.gl.getProgramInfoLog(p) || "").length;
    if (pname === 0x8b80) return this.gl.getProgramParameter(p, this.gl.DELETE_STATUS) ? 1 : 0;
    return 0;
  }

  getProgramInfoLog(id) {
    if (!this.gl) return "";
    const p = this.programs.get(id >>> 0);
    return p ? (this.gl.getProgramInfoLog(p) || "") : "";
  }

  useProgram(prog) {
    this.boundProgram = prog >>> 0;
    if (!this.gl) return;
    if (!prog) {
      this.gl.useProgram(null);
      return;
    }
    const p = this.programs.get(prog >>> 0);
    if (p) this.gl.useProgram(p);
  }

  getUniformLocation(prog, name) {
    if (!this.gl) return 1;
    const p = this.programs.get(prog >>> 0);
    if (!p) return -1;
    const loc = this.gl.getUniformLocation(p, name);
    if (!loc) return -1;
    // Encode as small positive int token stored on the location object
    if (!loc._nxwId) {
      loc._nxwId = this._allocId();
      this._uniformLocs.set(loc._nxwId, loc);
    }
    return loc._nxwId;
  }

  getAttribLocation(prog, name) {
    if (!this.gl) return 0;
    const p = this.programs.get(prog >>> 0);
    if (!p) return -1;
    return this.gl.getAttribLocation(p, name);
  }

  _loc(id) {
    return this._uniformLocs?.get(id >>> 0) || null;
  }

  uniform1i(loc, v) {
    if (this.gl && this._loc(loc)) this.gl.uniform1i(this._loc(loc), v | 0);
  }
  uniform1f(loc, v) {
    if (this.gl && this._loc(loc)) this.gl.uniform1f(this._loc(loc), +v);
  }
  uniform2f(loc, a, b) {
    if (this.gl && this._loc(loc)) this.gl.uniform2f(this._loc(loc), +a, +b);
  }
  uniform3f(loc, a, b, c) {
    if (this.gl && this._loc(loc)) this.gl.uniform3f(this._loc(loc), +a, +b, +c);
  }
  uniform4f(loc, a, b, c, d) {
    if (this.gl && this._loc(loc)) this.gl.uniform4f(this._loc(loc), +a, +b, +c, +d);
  }
  uniformMatrix4fv(loc, transpose, values) {
    if (this.gl && this._loc(loc)) this.gl.uniformMatrix4fv(this._loc(loc), !!transpose, values);
  }

  bindBuffer(target, id) {
    if (!this.gl) return;
    const t = this._mapTarget(target);
    const buf = id ? this.buffers.get(id >>> 0) : null;
    this.gl.bindBuffer(t, buf || null);
  }

  bufferData(target, data, usage) {
    if (!this.gl) return;
    this.gl.bufferData(this._mapTarget(target), data, this._mapType(usage) || this.gl.STATIC_DRAW);
  }

  bufferSubData(target, offset, data) {
    if (!this.gl) return;
    this.gl.bufferSubData(this._mapTarget(target), offset | 0, data);
  }

  bindTexture(target, id) {
    if (!this.gl) return;
    const tex = id ? this.textures.get(id >>> 0) : null;
    this.gl.bindTexture(this._mapTarget(target) || this.gl.TEXTURE_2D, tex || null);
  }

  activeTexture(unit) {
    this.activeTexUnit = unit >>> 0;
    if (!this.gl) return;
    const u = unit >>> 0;
    const index = u >= 0x84c0 ? (u - 0x84c0) % 32 : u % 32;
    this.gl.activeTexture(this.gl.TEXTURE0 + index);
  }

  texParameteri(target, pname, param) {
    if (!this.gl) return;
    this.gl.texParameteri(this._mapTarget(target) || this.gl.TEXTURE_2D, pname, param);
  }

  texImage2D(target, level, internalFormat, width, height, border, format, type, data) {
    if (!this.gl) return;
    this.gl.texImage2D(
      this._mapTarget(target) || this.gl.TEXTURE_2D,
      level | 0,
      this._mapType(internalFormat) || internalFormat,
      width | 0,
      height | 0,
      border | 0,
      this._mapType(format) || format,
      this._mapType(type) || type,
      data
    );
  }

  generateMipmap(target) {
    if (this.gl) this.gl.generateMipmap(this._mapTarget(target) || this.gl.TEXTURE_2D);
  }

  bindVertexArray(id) {
    if (!this.gl) return;
    if (!this.isWebGL2 && !this.gl.bindVertexArray) return;
    const vao = id ? this.vaos.get(id >>> 0) : null;
    this.gl.bindVertexArray(vao || null);
  }

  enableVertexAttribArray(index) {
    if (this.gl) this.gl.enableVertexAttribArray(index | 0);
  }

  disableVertexAttribArray(index) {
    if (this.gl) this.gl.disableVertexAttribArray(index | 0);
  }

  vertexAttribPointer(index, size, type, normalized, stride, offset) {
    if (!this.gl) return;
    this.gl.vertexAttribPointer(
      index | 0,
      size | 0,
      this._mapType(type) || type,
      !!normalized,
      stride | 0,
      offset | 0
    );
  }

  drawArrays(mode, first, count) {
    if (!this.gl || !this.currentCtx) return;
    this.gl.drawArrays(this._mapType(mode) || mode, first | 0, count | 0);
    this.drawCount++;
    if (this.display) this.display.contentDraws++;
  }

  drawElements(mode, count, type, offset) {
    if (!this.gl || !this.currentCtx) return;
    this.gl.drawElements(
      this._mapType(mode) || mode,
      count | 0,
      this._mapType(type) || type,
      offset | 0
    );
    this.drawCount++;
    if (this.display) this.display.contentDraws++;
  }

  blendFunc(sfactor, dfactor) {
    if (this.gl) this.gl.blendFunc(sfactor, dfactor);
  }

  blendFuncSeparate(a, b, c, d) {
    if (this.gl) this.gl.blendFuncSeparate(a, b, c, d);
  }

  blendEquation(mode) {
    if (this.gl) this.gl.blendEquation(mode);
  }

  cullFace(mode) {
    if (this.gl) this.gl.cullFace(mode);
  }

  frontFace(mode) {
    if (this.gl) this.gl.frontFace(mode);
  }

  pixelStorei(pname, param) {
    if (this.gl) this.gl.pixelStorei(pname, param);
  }

  bindFramebuffer(target, id) {
    if (!this.gl) return;
    const fb = id ? this.framebuffers.get(id >>> 0) : null;
    this.gl.bindFramebuffer(this._mapTarget(target) || this.gl.FRAMEBUFFER, fb || null);
  }

  framebufferTexture2D(target, attachment, textarget, texture, level) {
    if (!this.gl) return;
    const tex = this.textures.get(texture >>> 0);
    this.gl.framebufferTexture2D(
      this._mapTarget(target) || this.gl.FRAMEBUFFER,
      attachment,
      this._mapTarget(textarget) || this.gl.TEXTURE_2D,
      tex || null,
      level | 0
    );
  }

  checkFramebufferStatus(target) {
    if (!this.gl) return 0x8cd5; // FRAMEBUFFER_COMPLETE
    return this.gl.checkFramebufferStatus(this._mapTarget(target) || this.gl.FRAMEBUFFER);
  }

  bindRenderbuffer(target, id) {
    if (!this.gl) return;
    const rb = id ? this.renderbuffers.get(id >>> 0) : null;
    this.gl.bindRenderbuffer(this.gl.RENDERBUFFER, rb || null);
  }

  renderbufferStorage(target, internalformat, width, height) {
    if (!this.gl) return;
    this.gl.renderbufferStorage(
      this.gl.RENDERBUFFER,
      this._mapType(internalformat) || internalformat,
      width | 0,
      height | 0
    );
  }

  framebufferRenderbuffer(target, attachment, renderbuffertarget, renderbuffer) {
    if (!this.gl) return;
    const rb = this.renderbuffers.get(renderbuffer >>> 0);
    this.gl.framebufferRenderbuffer(
      this._mapTarget(target) || this.gl.FRAMEBUFFER,
      attachment,
      this.gl.RENDERBUFFER,
      rb || null
    );
  }

  swap() {
    if (!this.ready || (!this.gl && !this._soft)) return false;
    this.swapCount++;
    const disp = this.display;
    if (disp) {
      disp.contentDraws++;
      disp.glOwnsScreen = true;
    }
    if (!disp) return true;

    try {
      if (this.gl && this.canvas) {
        if (disp.canvas) {
          const ctx = disp.canvas.getContext("2d");
          if (ctx) {
            if (disp.canvas.width !== this.width || disp.canvas.height !== this.height) {
              disp.canvas.width = this.width;
              disp.canvas.height = this.height;
              disp.width = this.width;
              disp.height = this.height;
            }
            ctx.drawImage(this.canvas, 0, 0, this.width, this.height);
          }
        }
        if (disp._ctx && disp._off) {
          if (disp._off.width !== this.width || disp._off.height !== this.height) {
            disp._off.width = this.width;
            disp._off.height = this.height;
            disp._ctx = disp._off.getContext("2d");
          }
          disp._ctx.drawImage(this.canvas, 0, 0, this.width, this.height);
        }
      } else if (this._soft) {
        if (disp._ctx && disp._off) {
          if (disp._off.width !== this.width || disp._off.height !== this.height) {
            disp._off.width = this.width;
            disp._off.height = this.height;
            disp._ctx = disp._off.getContext("2d");
          }
          disp._ctx.putImageData(new ImageData(this._soft, this.width, this.height), 0, 0);
        } else if (disp._soft && disp._soft.length === this._soft.length) {
          disp._soft.set(this._soft);
        }
        if (disp.canvas) {
          const ctx = disp.canvas.getContext("2d");
          if (ctx) {
            disp.canvas.width = this.width;
            disp.canvas.height = this.height;
            ctx.putImageData(new ImageData(this._soft, this.width, this.height), 0, 0);
          }
        }
      }
      if (typeof disp.onPresent === "function") disp.onPresent(disp);
      if (typeof disp.onTitle === "function") disp.onTitle(disp.title);
      return true;
    } catch (err) {
      this.log(`[HostGL] swap blit failed: ${err.message}\n`);
    }
    return false;
  }

  flush() {
    if (this.gl) this.gl.flush();
  }

  finish() {
    if (this.gl) this.gl.finish();
  }
}
