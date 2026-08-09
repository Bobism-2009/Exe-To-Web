import { parseNXW, MACHINE_NAMES, SUBSYSTEM_NAMES } from "./nxw-format.js";
import { parseNXP, isZipBuffer } from "./nxp-format.js";
import { NXWRunner, isGuiPackage } from "./nxw-runner.js";
import {
  WM_LBUTTONDOWN,
  WM_LBUTTONUP,
  WM_MOUSEMOVE,
  WM_KEYDOWN,
  WM_CLOSE,
} from "./display.js";
import { detectUnsupportedGraphics } from "./graphics-detect.js";

const fileInput = document.getElementById("nxw-file");
const dropZone = document.getElementById("drop-zone");
const metaPanel = document.getElementById("meta-panel");
const runBtn = document.getElementById("run-btn");
const stopBtn = document.getElementById("stop-btn");
const jitToggle = document.getElementById("jit-toggle");
const consoleOut = document.getElementById("console-out");
const statusEl = document.getElementById("status");
const loadProgressEl = document.getElementById("load-progress");
const loadProgressLabel = document.getElementById("load-progress-label");
const loadProgressCounts = document.getElementById("load-progress-counts");
const loadProgressBar = document.getElementById("load-progress-bar");
const loadProgressLeft = document.getElementById("load-progress-left");
const loadProgressPct = document.getElementById("load-progress-pct");
const screenLoadOverlay = document.getElementById("screen-load-overlay");
const screenLoadText = document.getElementById("screen-load-text");
const screenLoadBar = document.getElementById("screen-load-bar");
const displayTitle = document.getElementById("display-title");
const tabTerminal = document.getElementById("tab-terminal");
const tabScreen = document.getElementById("tab-screen");
const terminalView = document.getElementById("terminal-view");
const terminalDraft = document.getElementById("terminal-draft");
const terminalHint = document.getElementById("terminal-hint");
const screenView = document.getElementById("screen-view");
const guestScreen = document.getElementById("guest-screen");
const closeWindowBtn = document.getElementById("close-window");

let current = null; // { kind: 'nxw'|'nxp', data, name, gui }
let activeRunner = null;
let running = false;
let displayMode = "terminal"; // 'terminal' | 'screen'
let terminalEnabled = false;
let terminalWaiting = false;
let draft = "";
let logBase = ""; // console text without the live draft echo

function setStatus(msg, kind = "") {
  statusEl.textContent = msg;
  statusEl.className = kind ? `status ${kind}` : "status";
}

function hideLoadProgressUi() {
  loadProgressEl?.classList.add("hidden");
  screenLoadOverlay?.classList.add("hidden");
}

/** @param {{ done: number, total: number, left: number, complete?: boolean } | null | undefined} lp */
function updateLoadProgressUi(lp, steps = 0) {
  if (!lp || !(lp.total > 0)) {
    hideLoadProgressUi();
    return;
  }
  const done = lp.done | 0;
  const total = lp.total | 0;
  const left = Math.max(0, lp.left ?? total - done);
  const pct = lp.complete ? 100 : Math.min(100, Math.floor((done * 100) / Math.max(1, total)));
  const stepsM = (steps / 1e6).toFixed(1);

  loadProgressEl?.classList.remove("hidden");
  if (loadProgressLabel) {
    loadProgressLabel.textContent = lp.complete ? "Assets loaded" : "Loading assets";
  }
  if (loadProgressCounts) loadProgressCounts.textContent = `${done} / ${total}`;
  if (loadProgressBar) loadProgressBar.style.width = `${pct}%`;
  if (loadProgressLeft) {
    loadProgressLeft.textContent = lp.complete ? "done" : `${left} left · ${stepsM}M steps`;
  }
  if (loadProgressPct) loadProgressPct.textContent = `${pct}%`;

  if (screenLoadOverlay && screenLoadText && screenLoadBar) {
    if (lp.complete) {
      screenLoadOverlay.classList.add("hidden");
    } else {
      screenLoadOverlay.classList.remove("hidden");
      screenLoadText.textContent = `${done} / ${total} loaded · ${left} left (${pct}%)`;
      screenLoadBar.style.width = `${pct}%`;
    }
  }

  setStatus(
    lp.complete
      ? `Assets loaded: ${total} / ${total}`
      : `Loading assets: ${done} / ${total} (${left} left, ${pct}%) · ${stepsM}M steps`,
    lp.complete ? "ok" : ""
  );
  if (displayTitle && !lp.complete) {
    displayTitle.textContent = `Screen — ${done}/${total} (${left} left)`;
  }
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function setDisplayMode(mode) {
  displayMode = mode;
  const isTerm = mode === "terminal";
  tabTerminal.classList.toggle("active", isTerm);
  tabScreen.classList.toggle("active", !isTerm);
  tabTerminal.setAttribute("aria-selected", isTerm ? "true" : "false");
  tabScreen.setAttribute("aria-selected", isTerm ? "false" : "true");
  terminalView.classList.toggle("hidden", !isTerm);
  screenView.classList.toggle("hidden", isTerm);
  if (isTerm) terminalView.focus();
  else guestScreen.focus();
}

function setDisplayChrome({ gui = false, title = "", packageName = "" } = {}) {
  document.body.classList.toggle("gui-mode", !!gui);
  tabScreen.disabled = !gui;
  closeWindowBtn.classList.toggle("hidden", !gui);
  const modeLabel = gui ? "Screen available" : "Terminal";
  displayTitle.textContent = title
    ? title
    : packageName
      ? `${packageName} · ${modeLabel}`
      : modeLabel;
  if (!gui && displayMode === "screen") setDisplayMode("terminal");
}

function renderTerminalLog(text) {
  logBase = text || "";
  consoleOut.textContent = logBase;
  consoleOut.scrollTop = consoleOut.scrollHeight;
  terminalDraft.textContent = draft;
}

function setTerminalEnabled(on, waiting = false) {
  terminalEnabled = !!on;
  terminalWaiting = !!(on && waiting);
  terminalView.classList.toggle("disabled", !on);
  terminalView.classList.toggle("waiting", terminalWaiting);
  if (waiting) {
    terminalHint.textContent = "Waiting for input — type and press Enter";
    if (displayMode === "terminal") terminalView.focus();
  } else if (on) {
    terminalHint.textContent = "Click the terminal, type, then press Enter to send";
  } else {
    terminalHint.textContent = running ? "Program running…" : "Click here, then type. Press Enter to send.";
  }
}

function sendTerminalLine() {
  if (!activeRunner || !terminalEnabled) return;
  const line = draft;
  draft = "";
  terminalDraft.textContent = "";
  activeRunner.pushConsoleInput(line);
  setTerminalEnabled(true, false);
  setStatus("Running…", "");
}

function onTerminalKeyDown(ev) {
  if (displayMode !== "terminal") return;
  if (!terminalEnabled) return;
  // Don't steal browser shortcuts
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

  if (ev.key === "Enter") {
    ev.preventDefault();
    sendTerminalLine();
    return;
  }
  if (ev.key === "Backspace") {
    ev.preventDefault();
    draft = draft.slice(0, -1);
    terminalDraft.textContent = draft;
    return;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    draft = "";
    terminalDraft.textContent = "";
    return;
  }
  if (ev.key === "Tab") {
    ev.preventDefault();
    draft += "\t";
    terminalDraft.textContent = draft;
    return;
  }
  if (ev.key.length === 1) {
    ev.preventDefault();
    draft += ev.key;
    terminalDraft.textContent = draft;
  }
}

function graphicsWarningHtml(gfx) {
  if (!gfx || gfx.level === "none") return "";
  if (gfx.level === "hostgl") {
    return `<p class="graphics-warn graphics-warn-hostgl"><strong>HostGL (experimental):</strong> OpenGL via WebGL —
      clear/swap, shaders, buffers, textures, and draw calls are wired. Godot may still miss extensions/probes.</p>`;
  }
  return `<p class="graphics-warn"><strong>Screen will stay blank:</strong> this package needs
    <code>${gfx.label}</code>. D3D/Vulkan are not emulated yet (roadmap: OpenGL HostGL → D3D9/11 for XNA/FNA).</p>`;
}

function renderNXW(nxw, buffer) {
  const machine = MACHINE_NAMES[nxw.machine] || `0x${nxw.machine.toString(16)}`;
  const subsystem = SUBSYSTEM_NAMES[nxw.subsystem] || nxw.subsystem;
  const gui = isGuiPackage(nxw);
  const gfx = detectUnsupportedGraphics(nxw);
  const imports = (nxw.manifest.imports || [])
    .map((i) => `<li><strong>${i.dll}</strong>: ${(i.functions || []).join(", ")}</li>`)
    .join("");
  const exports = (nxw.manifest.exports || [])
    .map((e) => `<li>${e.name} <span class="muted">ord ${e.ordinal} rva 0x${(e.rva >>> 0).toString(16)}</span></li>`)
    .join("");

  metaPanel.innerHTML = `
    <h2>Package Info</h2>
    ${graphicsWarningHtml(gfx)}
    <dl>
      <dt>Source</dt><dd>${nxw.manifest.source || "unknown"}</dd>
      <dt>Type</dt><dd>${nxw.isDll || nxw.manifest.dll ? "DLL (.nxd)" : "EXE (.nxw)"}${gui ? " · GUI" : ""}</dd>
      <dt>Original size</dt><dd>${formatBytes(Number(nxw.originalSize))}</dd>
      <dt>NXW size</dt><dd>${formatBytes(buffer.byteLength)}</dd>
      <dt>Architecture</dt><dd>${machine}${nxw.pe64 ? " (64-bit)" : " (32-bit)"}</dd>
      <dt>Subsystem</dt><dd>${subsystem}${gui ? " → screen mode" : " → terminal"}</dd>
      <dt>Graphics</dt><dd>${
        gfx.level === "hostgl"
          ? `HostGL experimental (${gfx.label})`
          : gfx.unsupported
            ? `unsupported (${gfx.label})`
            : gui
              ? "Win32 GDI (supported)"
              : "n/a (console)"
      }</dd>
      <dt>Entry point</dt><dd>0x${nxw.entryPoint.toString(16)}</dd>
      <dt>Image base</dt><dd>0x${nxw.imageBase.toString(16)}</dd>
      <dt>Sections</dt><dd>${nxw.sections.length}</dd>
    </dl>
    <h3>Imports</h3>
    <ul class="imports">${imports || "<li>none listed</li>"}</ul>
    ${exports ? `<h3>Exports</h3><ul class="imports">${exports}</ul>` : ""}
    <h3>Sections</h3>
    <table>
      <thead><tr><th>Name</th><th>VA</th><th>Size</th><th>Raw</th></tr></thead>
      <tbody>
        ${nxw.sections.map((s) => `
          <tr>
            <td>${s.name || "(unnamed)"}</td>
            <td>0x${s.virtualAddress.toString(16)}</td>
            <td>0x${s.virtualSize.toString(16)}</td>
            <td>${formatBytes(s.rawSize)}</td>
          </tr>`).join("")}
      </tbody>
    </table>
  `;
  return { gui, gfx };
}

function renderNXP(pkg, buffer) {
  const gui = isGuiPackage(pkg);
  const gfx = detectUnsupportedGraphics(pkg);
  const mods = pkg.modules.map((m) => {
    const kind = m.nxw.isDll || m.nxw.manifest.dll ? "DLL" : "EXE";
    const ex = (m.nxw.manifest.exports || []).length;
    return `<li><strong>${m.name}</strong> → ${m.file} <span class="muted">(${kind}${ex ? `, ${ex} exports` : ""})</span></li>`;
  }).join("");
  metaPanel.innerHTML = `
    <h2>Game Package (NXP)</h2>
    ${graphicsWarningHtml(gfx)}
    <dl>
      <dt>Name</dt><dd>${pkg.name}</dd>
      <dt>NXP size</dt><dd>${formatBytes(buffer.byteLength)}</dd>
      <dt>Architecture</dt><dd>${pkg.pe64 ? "x86-64" : "x86-32"}</dd>
      <dt>Mode</dt><dd>${gui ? "GUI (screen + terminal log)" : "Console (terminal)"}</dd>
      <dt>Graphics</dt><dd>${
        gfx.level === "hostgl"
          ? `HostGL experimental (${gfx.label})`
          : gfx.unsupported
            ? `unsupported (${gfx.label})`
            : gui
              ? "Win32 GDI (supported)"
              : "n/a (console)"
      }</dd>
      <dt>Entry</dt><dd>${pkg.modules[pkg.entryIndex].file}</dd>
      <dt>Modules</dt><dd>${pkg.modules.length}</dd>
      <dt>Assets</dt><dd>${pkg.assets.size}</dd>
    </dl>
    <h3>Modules</h3>
    <ul class="imports">${mods}</ul>
  `;
  return { gui, gfx };
}

async function loadBuffer(buffer, name) {
  try {
    const u8 = new Uint8Array(buffer);
    if (isZipBuffer(u8) || /\.nxp$/i.test(name)) {
      const pkg = await parseNXP(buffer);
      const { gui, gfx } = renderNXP(pkg, u8);
      current = { kind: "nxp", data: pkg, name, buffer, gui, gfx };
      runBtn.disabled = false;
      draft = "";
      renderTerminalLog("");
      setDisplayChrome({ gui, packageName: pkg.name || name });
      setDisplayMode(gui ? "screen" : "terminal");
      if (gfx.level === "hostgl") {
        setStatus(`Loaded ${name} — HostGL experimental (${gfx.label}). Shaders/draw path enabled.`, "warn");
      } else if (gfx.unsupported) {
        setStatus(
          `Loaded ${name} — Screen cannot render ${gfx.label} yet (D3D/Vulkan). CPU can still “run”.`,
          "warn"
        );
      } else {
        setStatus(`Loaded package ${name} (${pkg.modules.length} modules, ${pkg.pe64 ? "x86-64" : "x86-32"}${gui ? ", GUI" : ", console"})`, "ok");
      }
      return;
    }
    const nxw = parseNXW(buffer);
    const { gui, gfx } = renderNXW(nxw, u8);
    current = { kind: "nxw", data: nxw, name, buffer, gui, gfx };
    runBtn.disabled = false;
    draft = "";
    renderTerminalLog("");
    setDisplayChrome({ gui, packageName: name });
    setDisplayMode(gui ? "screen" : "terminal");
    if (gfx.level === "hostgl") {
      setStatus(`Loaded ${name} — HostGL experimental (${gfx.label}). Shaders/draw path enabled.`, "warn");
    } else if (gfx.unsupported) {
      setStatus(
        `Loaded ${name} — Screen cannot render ${gfx.label} yet (D3D/Vulkan). CPU can still “run”.`,
        "warn"
      );
    } else {
      setStatus(`Loaded ${name} (${nxw.pe64 ? "x86-64" : "x86-32"}${nxw.isDll ? " DLL" : ""}${gui ? ", GUI" : ", console"})`, "ok");
    }
  } catch (err) {
    current = null;
    runBtn.disabled = true;
    metaPanel.innerHTML = "";
    setDisplayChrome({ gui: false });
    setStatus(err.message, "err");
  }
}

function wireDisplayInput(display) {
  display.attachCanvas(guestScreen);
  display.onTitle = (t) => {
    displayTitle.textContent = t ? `Screen — ${t}` : "Screen";
  };

  const toGuest = (ev) => {
    const rect = guestScreen.getBoundingClientRect();
    const x = Math.floor((ev.clientX - rect.left) * (display.width / rect.width));
    const y = Math.floor((ev.clientY - rect.top) * (display.height / rect.height));
    return { x, y };
  };

  guestScreen.onmousedown = (ev) => {
    guestScreen.focus();
    // Unlock Web Audio after a user gesture (BASS OGG/music playback).
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (AC && !globalThis.__nxwAudioCtx) globalThis.__nxwAudioCtx = new AC();
      globalThis.__nxwAudioCtx?.resume?.();
    } catch {
      /* ignore */
    }
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    display._mouseButtons = (display._mouseButtons | 0) | 1;
    display.post(display.hwnd, WM_LBUTTONDOWN, 1, (y << 16) | (x & 0xffff));
    // Queue host SexyApp mouse inject for the next yield (safe vs mid-slice).
    if (activeRunner) {
      if (!activeRunner._pvzPendingMouse) activeRunner._pvzPendingMouse = [];
      activeRunner._pvzPendingMouse.push({ x, y, down: true });
    }
  };
  guestScreen.onmouseup = (ev) => {
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    display._mouseButtons = (display._mouseButtons | 0) & ~1;
    display.post(display.hwnd, WM_LBUTTONUP, 0, (y << 16) | (x & 0xffff));
    if (activeRunner) {
      if (!activeRunner._pvzPendingMouse) activeRunner._pvzPendingMouse = [];
      activeRunner._pvzPendingMouse.push({ x, y, down: false });
    }
  };
  guestScreen.onmousemove = (ev) => {
    const { x, y } = toGuest(ev);
    display._mouseX = x;
    display._mouseY = y;
    display.post(
      display.hwnd,
      WM_MOUSEMOVE,
      ev.buttons ? 1 : 0,
      (y << 16) | (x & 0xffff)
    );
  };
  guestScreen.onkeydown = (ev) => {
    if (!activeRunner?.guiMode || displayMode !== "screen") return;
    display.post(display.hwnd, WM_KEYDOWN, ev.keyCode || 0, 0);
  };
}

tabTerminal.addEventListener("click", () => setDisplayMode("terminal"));
tabScreen.addEventListener("click", () => {
  if (!tabScreen.disabled) setDisplayMode("screen");
});

terminalView.addEventListener("click", () => {
  if (!terminalView.classList.contains("disabled")) terminalView.focus();
});

terminalView.addEventListener("keydown", onTerminalKeyDown);

closeWindowBtn.addEventListener("click", () => {
  if (!activeRunner?.display) return;
  activeRunner.display.post(activeRunner.display.hwnd, WM_CLOSE, 0, 0);
});

fileInput.accept = ".nxw,.nxd,.nxp,application/octet-stream,application/zip";

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;
  loadBuffer(await file.arrayBuffer(), file.name);
});

dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("drag");
});

dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag"));

dropZone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropZone.classList.remove("drag");
  const file = e.dataTransfer.files[0];
  if (file) loadBuffer(await file.arrayBuffer(), file.name);
});

stopBtn.addEventListener("click", () => {
  if (activeRunner) activeRunner.requestStop();
});

runBtn.addEventListener("click", async () => {
  if (!current || running) return;
  running = true;
  runBtn.disabled = true;
  stopBtn.disabled = false;
  draft = "";
  renderTerminalLog("Running...\n");
  setTerminalEnabled(true, false);
  const arch = current.kind === "nxp"
    ? (current.data.pe64 ? "x86-64" : "x86-32")
    : (current.data.pe64 ? "x86-64" : "x86-32");
  const gui = !!current.gui;
  const gfx = current.gfx || detectUnsupportedGraphics(current.data);
  if (gui && gfx.unsupported) {
    setStatus(`Running CPU only — Screen cannot show ${gfx.label}`, "warn");
  } else if (gui && gfx.level === "hostgl") {
    setStatus(`Executing with HostGL (WebGL) — ${arch}`, "warn");
  } else {
    setStatus(gui ? `Executing GUI app in ${arch} emulator...` : `Executing in ${arch} emulator...`, "");
  }
  setDisplayChrome({
    gui,
    packageName: current.kind === "nxp" ? current.data.name : current.name,
    title: gui ? "Screen — starting…" : "Terminal — running",
  });
  setDisplayMode(gui ? "screen" : "terminal");
  if (!gui) terminalView.focus();

  try {
    const opts = { jit: !!jitToggle?.checked };
    const runner = new NXWRunner(current.data, opts);
    activeRunner = runner;
    if (gui) {
      wireDisplayInput(runner.display);
      if (gfx.unsupported) runner.display.showUnsupportedGraphicsNotice(gfx.apis);
    }

    const t0 = performance.now();
    // Show progress as soon as the runner has counted pack assets.
    updateLoadProgressUi(runner.loadProgress, 0);
    // Coalesce DOM updates — firing on every CreateFile during a tight load
    // can itself stall the tab.
    let loadUiRaf = 0;
    runner.onLoadProgress = (lp) => {
      if (loadUiRaf) return;
      loadUiRaf = requestAnimationFrame(() => {
        loadUiRaf = 0;
        updateLoadProgressUi(lp, runner.cpu?.steps || 0);
      });
    };
    const result = await runner.runAsync({
      interactive: true,
      maxFrames: 1_000_000,
      maxWallMs: 30 * 60_000,
      // Larger slices so LoadingThreadProc + ShowGameSelector finish in-browser.
      sliceSteps: 1_000_000,
      onFrame: () => {
        updateLoadProgressUi(runner.loadProgress, runner.cpu?.steps || 0);
        return new Promise((r) => requestAnimationFrame(r));
      },
      onConsole: (text) => {
        renderTerminalLog(text || "(no output)");
      },
      onStdinWait: (waiting) => {
        setTerminalEnabled(true, waiting);
        if (waiting) {
          setDisplayMode("terminal");
          setStatus("Waiting for terminal input — click the terminal and type", "ok");
          displayTitle.textContent = "Terminal — waiting for input";
        }
      },
    });
    const ms = Math.round(performance.now() - t0);

    let final = result.consoleOut || "(no output)";
    final += `\n---\nEmulator: ${result.steps.toLocaleString()} CPU steps in ${ms} ms`;
    if (result.steps > 0) {
      const kps = Math.round(result.steps / Math.max(1, ms));
      final += ` (${kps.toLocaleString()} steps/ms)`;
    }
    if (result.gui) {
      final += `\nGUI: ${result.display?.width}×${result.display?.height} “${result.display?.title || ""}”`;
      if (result.frames != null) final += `, ${result.frames} host frames`;
      final += `, GDI draws=${result.display?.contentDraws ?? 0}`;
    }
    if (result.blankScreen || (result.gpuApis && result.gpuApis.length)) {
      final += `\nGraphics: blank Screen — need GPU backend for ${
        (result.gpuApis && result.gpuApis.length ? result.gpuApis : gfx.apis).join(", ") || "non-GDI renderer"
      }`;
    }
    if (result.jit) {
      const j = result.jit;
      final += `\nJIT: ${j.blocks} blocks, ${j.compiles} compiles, ${j.hits.toLocaleString()} hits, ${j.nativeSteps.toLocaleString()} native steps, ${j.fallbacks.toLocaleString()} fallbacks`;
      if (j.cacheFlushes) final += `, ${j.cacheFlushes} spill-flush(es)`;
      if (j.missOps && typeof j.missOps === "object") {
        const top = Object.entries(j.missOps)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([k, n]) => `${k}×${n}`)
          .join(", ");
        if (top) final += `\nJIT miss ops: ${top}`;
      }
    }
    if (runner.loadProgress?.total) {
      const lp = runner.loadProgress;
      final += `\nLoad: ${lp.done} / ${lp.total} assets` + (lp.complete ? " (complete)" : ` (${lp.left} left)`);
      updateLoadProgressUi(lp, result.steps || 0);
    } else {
      hideLoadProgressUi();
    }
    renderTerminalLog(final);

    let status = result.stopped
      ? "Stopped"
      : result.halted
        ? "Program finished"
        : result.sliceYield || result.yielded
          ? "Stopped (time/slice limit)"
          : "Stopped (step limit)";
    if (result.blankScreen) {
      status = "Finished — Screen blank (init failed before CreateWindow/GL)";
      setStatus(status, "warn");
      setDisplayMode("terminal");
      displayTitle.textContent = "Terminal — see errors above";
    } else if (runner.loadProgress?.total && !runner.loadProgress.complete) {
      const lp = runner.loadProgress;
      setStatus(
        `${status} — assets ${lp.done}/${lp.total} (${lp.left} left)`,
        "warn"
      );
    } else {
      setStatus(status, result.halted && !result.stopped ? "ok" : "warn");
    }
    if (gui && result.display?.title && !result.blankScreen) {
      displayTitle.textContent = `Screen — ${result.display.title}`;
    }
  } catch (err) {
    renderTerminalLog((logBase || "") + `\nError: ${err.message}`);
    setStatus(err.message, "err");
    if (activeRunner?.loadProgress?.total) {
      updateLoadProgressUi(activeRunner.loadProgress, activeRunner.cpu?.steps || 0);
    }
  } finally {
    running = false;
    runBtn.disabled = false;
    stopBtn.disabled = true;
    setTerminalEnabled(false, false);
    if (activeRunner) activeRunner.onLoadProgress = null;
  }
});

setDisplayChrome({ gui: false });
setDisplayMode("terminal");
setTerminalEnabled(false, false);
setStatus("Drop a .nxw / .nxd / .nxp file or click Browse", "");

// Auto-load from arcade / deep links:
//   /runtime/?pkg=/games/pvz/pvz.nxp&run=1&embed=1
//   /runtime/?nxp=...  /runtime/?nxw=...  (aliases)
(async () => {
  try {
    const q = new URLSearchParams(location.search);
    if (q.get("embed") === "1") document.body.classList.add("embed");
    const pkg = q.get("pkg") || q.get("nxp") || q.get("nxw");
    if (!pkg) return;
    setStatus(`Fetching ${pkg}…`, "");
    const res = await fetch(pkg);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${pkg}`);
    const buf = await res.arrayBuffer();
    const name = pkg.split("/").pop() || "game.nxp";
    await loadBuffer(buf, name);
    if (q.get("run") === "1" && !runBtn.disabled) {
      runBtn.click();
    }
  } catch (e) {
    setStatus(`Auto-load failed: ${e.message}`, "err");
  }
})();
