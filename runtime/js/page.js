// Bare page player. The generated HTML sets window.__NXW_PAGE, then this runs
// the embedded .nxw / .nxp with no converter chrome — the page is the program.
import { openNXW } from "./nxw-format.js";
import { parseNXP, isZipBuffer } from "./nxp-format.js";
import { NXWRunner } from "./nxw-runner.js";
import {
  isGuiPackage,
  WM_LBUTTONDOWN,
  WM_LBUTTONUP,
  WM_MOUSEMOVE,
  WM_KEYDOWN,
  WM_KEYUP,
} from "./display.js";

const logEl = document.getElementById("log");
const screenEl = document.getElementById("screen");

let runner = null;
let gui = false;
let waiting = false;
let logBase = "";
let draft = "";

function show(text) {
  if (logEl) logEl.textContent = text;
}

function paint() {
  show(logBase + (waiting ? draft : ""));
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
}

function setScreen(on) {
  gui = on;
  document.body.classList.toggle("screen", on && !waiting);
  document.body.classList.toggle("stdin", waiting);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function unlockAudio() {
  try {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (AC && !globalThis.__nxwAudioCtx) globalThis.__nxwAudioCtx = new AC();
    globalThis.__nxwAudioCtx?.resume?.();
  } catch {
    /* the program can still run without audio */
  }
}

function wireScreen(display) {
  if (!screenEl) return;
  display.attachCanvas(screenEl);
  display.onTitle = (t) => {
    if (t) document.title = t;
  };
  const toGuest = (ev) => {
    const rect = screenEl.getBoundingClientRect();
    const sx = rect.width > 0 ? display.width / rect.width : 1;
    const sy = rect.height > 0 ? display.height / rect.height : 1;
    return {
      x: Math.max(0, Math.min(display.width - 1, Math.floor((ev.clientX - rect.left) * sx))),
      y: Math.max(0, Math.min(display.height - 1, Math.floor((ev.clientY - rect.top) * sy))),
    };
  };
  screenEl.addEventListener("mousedown", (ev) => {
    unlockAudio();
    screenEl.focus();
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    display._mouseButtons = (display._mouseButtons | 0) | 1;
    if (display.hwnd) display.post(display.hwnd, WM_LBUTTONDOWN, 1, (y << 16) | (x & 0xffff));
  });
  screenEl.addEventListener("mouseup", (ev) => {
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    display._mouseButtons = (display._mouseButtons | 0) & ~1;
    if (display.hwnd) display.post(display.hwnd, WM_LBUTTONUP, 0, (y << 16) | (x & 0xffff));
  });
  screenEl.addEventListener("mousemove", (ev) => {
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    if (display.hwnd) {
      display.post(display.hwnd, WM_MOUSEMOVE, ev.buttons ? 1 : 0, (y << 16) | (x & 0xffff));
    }
  });
}

function guestKey(ev, down) {
  if (!gui || waiting || !runner?.display?.hwnd) return false;
  if (ev.key.length === 1 || ev.key.startsWith("Arrow") || ev.key === "Enter" || ev.key === "Backspace" || ev.key === "Escape" || ev.key === "Tab" || ev.key === " ") {
    ev.preventDefault();
  }
  const vk = ev.keyCode || 0;
  runner.display.setKey(vk, down);
  runner.display.post(runner.display.hwnd, down ? WM_KEYDOWN : WM_KEYUP, vk, 0);
  return true;
}

document.addEventListener("keydown", (ev) => {
  if (ev.key === "F5" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.repeat && gui && !waiting && runner?.display?.hwnd) {
    runner.display.setKey(ev.keyCode || 0, true);
    return;
  }
  if (guestKey(ev, true)) return;
  if (!runner) return;
  if (ev.key === "Enter") {
    ev.preventDefault();
    const line = draft;
    draft = "";
    waiting = false;
    setScreen(gui);
    runner.pushConsoleInput(line);
    return;
  }
  if (ev.key === "Backspace") {
    ev.preventDefault();
    draft = draft.slice(0, -1);
    paint();
    return;
  }
  if (ev.key.length === 1) {
    ev.preventDefault();
    draft += ev.key;
    paint();
  }
});

document.addEventListener("keyup", (ev) => {
  if (ev.key === "F5" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  guestKey(ev, false);
});

window.addEventListener("blur", () => runner?.display?.clearKeys?.());

async function programBytes(spec) {
  if (spec.b64) return b64ToBytes(spec.b64);
  const res = await fetch(spec.src);
  if (!res.ok) {
    throw new Error(
      "Could not load " + spec.src + " (" + res.status + "). Keep this page and the program file together and open them from a local server."
    );
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function loadProgram(spec) {
  const bytes = await programBytes(spec);
  if (isZipBuffer(bytes) || /\.nxp$/i.test(spec.file || "")) {
    return parseNXP(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  return openNXW(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

async function boot() {
  const spec = globalThis.__NXW_PAGE;
  if (!spec || (!spec.b64 && !spec.src)) {
    show("This page has no program.");
    return;
  }
  if (spec.title) document.title = spec.title;
  try {
    const program = await loadProgram(spec);
    gui = isGuiPackage(program);
    setScreen(gui);
    runner = new NXWRunner(program, { jit: true });
    if (gui) wireScreen(runner.display);
    else logEl?.focus?.();
    const result = await runner.runAsync({
      interactive: true,
      maxFrames: 1_000_000,
      maxWallMs: 30 * 60_000,
      sliceSteps: 1_000_000,
      onFrame: () => new Promise((r) => requestAnimationFrame(r)),
      onConsole: (text) => {
        logBase = text || "";
        paint();
      },
      onStdinWait: (on) => {
        waiting = !!on;
        setScreen(gui);
        if (on) logEl?.focus?.();
        paint();
      },
    });
    logBase = result.consoleOut || logBase || "";
    waiting = false;
    setScreen(gui && !!runner.display?.hwnd);
    paint();
  } catch (err) {
    show((logBase ? logBase + "\n" : "") + (err && err.message ? err.message : String(err)));
  }
}

boot();
