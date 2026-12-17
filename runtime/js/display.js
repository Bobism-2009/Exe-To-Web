/** Guest window / framebuffer for Windows GUI subsystem programs. */

export {
  detectUnsupportedGraphics,
  classifyGraphicsLibrary,
} from "./graphics-detect.js";
import { classifyGraphicsLibrary } from "./graphics-detect.js";

export const WM_NULL = 0x0000;
export const WM_CREATE = 0x0001;
export const WM_DESTROY = 0x0002;
export const WM_MOVE = 0x0003;
export const WM_SIZE = 0x0005;
export const WM_ACTIVATE = 0x0006;
export const WM_SETFOCUS = 0x0007;
export const WM_KILLFOCUS = 0x0008;
export const WM_PAINT = 0x000f;
export const WM_CLOSE = 0x0010;
export const WM_QUIT = 0x0012;
export const WM_ERASEBKGND = 0x0014;
export const WM_KEYDOWN = 0x0100;
export const WM_KEYUP = 0x0101;
export const WM_CHAR = 0x0102;
export const WM_LBUTTONDOWN = 0x0201;
export const WM_LBUTTONUP = 0x0202;
export const WM_RBUTTONDOWN = 0x0204;
export const WM_MOUSEMOVE = 0x0200;
export const WM_TIMER = 0x0113;
export const WM_COMMAND = 0x0111;
export const WM_USER = 0x0400;

export const DT_CENTER = 0x0001;
export const DT_VCENTER = 0x0004;
export const DT_SINGLELINE = 0x0020;

export function isGuiModule(nxw) {
  if (!nxw) return false;
  if ((nxw.subsystem >>> 0) === 2) return true;
  const imports = nxw.manifest?.imports || [];
  return imports.some((i) => {
    if (!/user32/i.test(i.dll || "")) return false;
    return (i.functions || []).some((f) =>
      /createwindow|registerclass|getmessage|peekmessage|showwindow/i.test(f)
    );
  });
}

export function isGuiPackage(pkgOrNxw) {
  if (pkgOrNxw?.modules) {
    const entry = pkgOrNxw.modules[pkgOrNxw.entryIndex ?? 0];
    return isGuiModule(entry?.nxw);
  }
  return isGuiModule(pkgOrNxw);
}

export class DisplaySurface {
  constructor(options = {}) {
    this.canvas = options.canvas || null;
    this.width = options.width || 640;
    this.height = options.height || 400;
    this.title = "";
    this.visible = false;
    this.hwnd = 0;
    this.wndProc = 0;
    this.hInstance = 0;
    this.className = "";
    this.bgColor = "#1e2a3a";
    this.textColor = "#ffffff";
    this.bkMode = 1; // TRANSPARENT
    this.messages = [];
    this.quit = false;
    this.quitCode = 0;
    this.paintNeeded = true;
    this.idleYields = 0;
    this.frame = 0;
    this.onPresent = null;
    this.onTitle = null;
    this.classes = new Map(); // name -> { wndProc, bg }
    this.nextHwnd = 0x00010000;
    this.nextGdi = 0x00020000;
    this.gdiObjects = new Map(); // handle -> { type, color }
    /** Guest GDI/text draws that actually paint pixels (not clear/present). */
    this.contentDraws = 0;
    /** BitBlt/StretchBlt calls — currently no-op stubs. */
    this.blitCalls = 0;
    /** Runtime-detected GPU libraries (opengl32, d3d11, …). */
    this.gpuLibraries = new Set();
    this._unsupportedNotice = false;
    /** When true, HostGL owns the visible pixels — skip GDI blit in present(). */
    this.glOwnsScreen = false;
    /** @type {Map<number, { hwnd: number, id: number, due: number, ms: number }>} */
    this.timers = new Map();
    this.keys = new Uint8Array(256);
    this._ctx = null;
    this._soft = null;
    this.resize(this.width, this.height);
  }

  setKey(vk, down) {
    this.keys[(vk | 0) & 255] = down ? 1 : 0;
  }

  clearKeys() {
    this.keys.fill(0);
  }

  setTimer(hwnd, id, ms) {
    const key = ((hwnd >>> 0) << 16) ^ (id >>> 0);
    this.timers.set(key, {
      hwnd: hwnd >>> 0,
      id: id >>> 0,
      ms: Math.max(1, ms | 0),
      due: Date.now() + Math.max(1, ms | 0),
    });
    return id >>> 0;
  }

  killTimer(hwnd, id) {
    const key = ((hwnd >>> 0) << 16) ^ (id >>> 0);
    return this.timers.delete(key) ? 1 : 0;
  }

  noteGpuLibrary(name) {
    const tag = classifyGraphicsLibrary(name);
    if (tag) this.gpuLibraries.add(tag);
    return tag;
  }

  hasGpuDemand() {
    return this.gpuLibraries.size > 0;
  }

  /**
   * Paint an explanatory banner when the guest never presented a real frame.
   * Draws to the offscreen buffer AND the visible canvas (if attached).
   */
  showUnsupportedGraphicsNotice(apis = [], extraLines = []) {
    const list = (apis.length ? apis : [...this.gpuLibraries]).map(String);
    const why = list.length
      ? `This app uses ${list.join(", ")}.`
      : "This app did not draw with supported Win32 GDI APIs.";
    const lines = [
      "Screen is blank — no frames presented",
      why,
      "GDI (FillRect/TextOut) and HostGL (OpenGL→WebGL) can paint Screen.",
      "D3D/Vulkan are not emulated yet. OpenGL apps need successful SwapBuffers.",
      ...extraLines.map(String).filter(Boolean).slice(0, 10),
    ];
    this.clear("#141820");
    const paint = (ctx) => {
      if (!ctx) return;
      const cx = this.width / 2;
      let cy = this.height / 2 - 48;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < lines.length; i++) {
        if (i === 0) {
          ctx.fillStyle = "#e8eef7";
          ctx.font = "bold 18px Segoe UI, sans-serif";
        } else if (i < 4) {
          ctx.fillStyle = "#9aa8bc";
          ctx.font = "13px Segoe UI, sans-serif";
        } else {
          ctx.fillStyle = "#c4a574";
          ctx.font = "12px Consolas, monospace";
          ctx.textAlign = "left";
        }
        const x = i >= 4 ? 16 : cx;
        ctx.fillText(lines[i].slice(0, 110), x, cy, this.width - 32);
        cy += i === 0 ? 32 : 20;
      }
    };
    paint(this._ctx);
    this._unsupportedNotice = true;
    this.present();
    // Belt-and-suspenders: some browsers fail OffscreenCanvas→canvas blit.
    if (this.canvas) {
      try {
        const live = this.canvas.getContext("2d");
        if (live) {
          live.fillStyle = "#141820";
          live.fillRect(0, 0, this.canvas.width, this.canvas.height);
          paint(live);
        }
      } catch {
        /* ignore */
      }
    }
  }

  /** Live init/status overlay while the guest has no HWND yet. */
  showInitStatus(title, detailLines = []) {
    this.clear("#1a2332");
    const lines = [String(title || "Starting…"), ...detailLines.map(String)].slice(0, 12);
    const paint = (ctx) => {
      if (!ctx) return;
      ctx.fillStyle = "#e8eef7";
      ctx.font = "bold 18px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(lines[0].slice(0, 100), this.width / 2, 24, this.width - 32);
      ctx.fillStyle = "#9aa8bc";
      ctx.font = "12px Consolas, monospace";
      ctx.textAlign = "left";
      let y = 64;
      for (let i = 1; i < lines.length; i++) {
        ctx.fillText(lines[i].slice(0, 120), 16, y, this.width - 32);
        y += 16;
      }
    };
    paint(this._ctx);
    this.present();
    if (this.canvas) {
      try {
        const live = this.canvas.getContext("2d");
        if (live) {
          live.fillStyle = "#1a2332";
          live.fillRect(0, 0, this.canvas.width, this.canvas.height);
          paint(live);
        }
      } catch {
        /* ignore */
      }
    }
  }

  attachCanvas(canvas) {
    this.canvas = canvas;
    if (canvas) {
      canvas.width = this.width;
      canvas.height = this.height;
    }
    // Never drop the offscreen 2D context — clearing it made every GDI draw a no-op
    // in the browser (FillRect/TextOut painted nowhere; Screen stayed black).
    if (!this._ctx) {
      if (this._off) this._ctx = this._off.getContext("2d");
      else if (!this._soft) this.resize(this.width, this.height);
    }
    this.present();
  }

  resize(w, h) {
    this.width = Math.max(1, w | 0);
    this.height = Math.max(1, h | 0);
    if (typeof OffscreenCanvas !== "undefined") {
      this._off = new OffscreenCanvas(this.width, this.height);
      this._ctx = this._off.getContext("2d");
    } else if (typeof document !== "undefined") {
      this._off = document.createElement("canvas");
      this._off.width = this.width;
      this._off.height = this.height;
      this._ctx = this._off.getContext("2d");
    } else {
      this._off = null;
      this._ctx = null;
      this._soft = new Uint8ClampedArray(this.width * this.height * 4);
    }
    if (this.canvas) {
      this.canvas.width = this.width;
      this.canvas.height = this.height;
    }
    this.clear(this.bgColor);
  }

  parseColor(c) {
    if (typeof c === "number") {
      const r = c & 0xff;
      const g = (c >> 8) & 0xff;
      const b = (c >> 16) & 0xff;
      return `rgb(${r},${g},${b})`;
    }
    return c || "#000000";
  }

  clear(color) {
    const col = this.parseColor(color);
    if (this._ctx) {
      this._ctx.fillStyle = col;
      this._ctx.fillRect(0, 0, this.width, this.height);
    } else if (this._soft) {
      const m = col.match(/\d+/g);
      const r = m ? +m[0] : 0, g = m ? +m[1] : 0, b = m ? +m[2] : 0;
      for (let i = 0; i < this._soft.length; i += 4) {
        this._soft[i] = r; this._soft[i + 1] = g; this._soft[i + 2] = b; this._soft[i + 3] = 255;
      }
    }
  }

  fillRect(x, y, w, h, color) {
    this.contentDraws++;
    const col = this.parseColor(color);
    if (this._ctx) {
      this._ctx.fillStyle = col;
      this._ctx.fillRect(x, y, w, h);
      return;
    }
    if (!this._soft) return;
    const m = col.match(/\d+/g);
    const r = m ? +m[0] : 0, g = m ? +m[1] : 0, b = m ? +m[2] : 0;
    const x0 = Math.max(0, x | 0), y0 = Math.max(0, y | 0);
    const x1 = Math.min(this.width, x0 + (w | 0)), y1 = Math.min(this.height, y0 + (h | 0));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const i = (py * this.width + px) * 4;
        this._soft[i] = r; this._soft[i + 1] = g; this._soft[i + 2] = b; this._soft[i + 3] = 255;
      }
    }
  }

  drawText(text, x, y, w, h, flags, color) {
    this.contentDraws++;
    const col = this.parseColor(color ?? this.textColor);
    if (this._ctx) {
      this._ctx.fillStyle = col;
      this._ctx.font = "16px Segoe UI, sans-serif";
      this._ctx.textBaseline = "middle";
      let tx = x + 8;
      let ty = y + h / 2;
      if (flags & DT_CENTER) {
        this._ctx.textAlign = "center";
        tx = x + w / 2;
      } else {
        this._ctx.textAlign = "left";
      }
      if (!(flags & DT_VCENTER)) {
        this._ctx.textBaseline = "top";
        ty = y + 8;
      }
      this._ctx.fillText(text, tx, ty, Math.max(1, w - 16));
      return;
    }
    // software: stamp a bar so something visible appears
    this.fillRect(x + 8, y + (h >> 1) - 4, Math.min(w - 16, (text.length * 8) | 0), 8, col);
  }

  present() {
    // After SwapBuffers, the guest-screen already shows the GL backbuffer.
    // Do not overwrite it with the empty GDI offscreen on GetMessage yields.
    if (!this.glOwnsScreen) {
      if (this.canvas && this._ctx && this._off) {
        const ctx = this.canvas.getContext("2d");
        ctx.drawImage(this._off, 0, 0);
      } else if (this.canvas && this._soft) {
        const ctx = this.canvas.getContext("2d");
        ctx.putImageData(new ImageData(this._soft, this.width, this.height), 0, 0);
      }
    }
    if (typeof this.onPresent === "function") this.onPresent(this);
    if (typeof this.onTitle === "function") this.onTitle(this.title);
  }

  post(hwnd, message, wParam = 0, lParam = 0) {
    this.messages.push({
      hwnd: hwnd || this.hwnd || 0,
      message: message >>> 0,
      wParam: wParam >>> 0,
      lParam: Number(lParam),
      time: Date.now() >>> 0,
      ptX: 0,
      ptY: 0,
    });
  }

  postQuit(code = 0) {
    this.quit = true;
    this.quitCode = code | 0;
    this.post(null, WM_QUIT, code, 0);
  }

  requestPaint(hwnd) {
    this.paintNeeded = true;
    this.post(hwnd || this.hwnd, WM_PAINT, 0, 0);
  }

  /** Called by host each animation frame while yielded. */
  onHostFrame() {
    this.frame++;
    const now = Date.now();
    for (const t of this.timers.values()) {
      if (now >= t.due) {
        this.post(t.hwnd || this.hwnd, WM_TIMER, t.id, 0);
        t.due = now + t.ms;
      }
    }
    if (this.visible && this.paintNeeded) {
      this.post(this.hwnd, WM_PAINT, 0, 0);
    } else if (this.visible && this.timers.size === 0 && (this.frame % 30) === 0) {
      // keep GUI apps alive with light timer/paint cadence
      this.post(this.hwnd, WM_TIMER, 1, 0);
    }
  }

  popMessage(hwndFilter = 0) {
    if (this.messages.length === 0) return null;
    if (!hwndFilter) return this.messages.shift();
    const idx = this.messages.findIndex((m) => m.hwnd === hwndFilter || m.message === WM_QUIT);
    if (idx < 0) return null;
    return this.messages.splice(idx, 1)[0];
  }

  peekMessage(hwndFilter = 0, remove = false) {
    if (this.messages.length === 0) return null;
    let idx = 0;
    if (hwndFilter) {
      idx = this.messages.findIndex((m) => m.hwnd === hwndFilter || m.message === WM_QUIT);
      if (idx < 0) return null;
    }
    if (remove) return this.messages.splice(idx, 1)[0];
    return this.messages[idx];
  }

  createBrush(colorRef) {
    const h = this.nextGdi++;
    this.gdiObjects.set(h, { type: "brush", color: colorRef >>> 0 });
    return h;
  }

  getBrushColor(h) {
    const o = this.gdiObjects.get(h >>> 0);
    if (o?.type === "brush") return o.color;
    // COLOR_* + 1 stock brushes
    if (h >= 1 && h <= 32) return 0x00f0f0f0;
    return 0x000000;
  }

  deleteObject(h) {
    this.gdiObjects.delete(h >>> 0);
    return 1;
  }

  registerClass(name, wndProc, bg) {
    this.classes.set(String(name).toLowerCase(), { wndProc, bg });
  }

  createWindow({ className, title, x, y, w, h, hInstance, style }) {
    const cls = this.classes.get(String(className).toLowerCase());
    this.hwnd = this.nextHwnd++;
    this.wndProc = cls?.wndProc || 0;
    this.hInstance = hInstance;
    this.className = className;
    this.title = title || "Untitled";
    if (w > 0 && h > 0) this.resize(w, h);
    else this.resize(640, 400);
    if (cls?.bg != null && cls.bg > 100) {
      // HBRUSH handle
      this.bgColor = this.parseColor(this.getBrushColor(cls.bg));
    } else {
      this.bgColor = "#2a3344";
    }
    this.clear(this.bgColor);
    this.visible = !!(style & 0x10000000); // WS_VISIBLE
    this.post(this.hwnd, WM_CREATE, 0, 0);
    this.post(this.hwnd, WM_SIZE, 0, (this.height << 16) | (this.width & 0xffff));
    this.requestPaint(this.hwnd);
    if (typeof this.onTitle === "function") this.onTitle(this.title);
    void x; void y;
    return this.hwnd;
  }
}
