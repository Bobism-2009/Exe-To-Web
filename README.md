# Exe-To-Web

Convert Windows **EXE** and **DLL** files into **NXW/NXD** modules, then pack them into an **NXP** ZIP so a full multi-file program can run in the browser.

Built with [Nexa](https://github.com/Bobism-2009/Nexa-Lang).

## Components

| Path | Description |
|------|-------------|
| `src/exe2nxw.nxa` | Convert PE EXE/DLL → `.nxw` / `.nxd` |
| `tools/nxwpack.mjs` | Pack modules (+ optional assets) into `.nxp` |
| `runtime/` | Browser runtime — NXW/NXD/NXP loader + x86/x64 emulators + **WASM JIT** |
| `docs/NXW-FORMAT.md` | Module container spec |
| `docs/NXP-FORMAT.md` | Program package (ZIP) spec |

## Quick Start

### 1. Build the converter

```powershell
C:\Users\Zachary\Projects\Nexa-Lang\NexaC.exe src\exe2nxw.nxa -o exe2nxw
```

### 2. Convert EXE or DLL

```powershell
.\exe2nxw.exe path\to\app.exe          # → app.nxw
.\exe2nxw.exe path\to\engine.dll       # → engine.nxd
.\exe2nxw.exe --compress --html app.html path\to\app.exe
.\exe2nxw.exe --html app.html --separate path\to\app.exe
# app.html embeds the program, or --separate makes the page load app.nxw beside it
```

`--html` writes one page with no converter UI. It embeds the converted file and runs it: console text, or the program window. `--separate` leaves the `.nxw` or `.nxp` as its own file and the page loads that file, so the two have to stay together. `--compress` stores the NXW payload as raw deflate (several modules become a deflated `.nxp`). Node.js is required for those options.

### 3. Pack a full program (EXE + DLLs + assets)

```powershell
node tools\nxwpack.mjs -o game.nxp game.exe engine.dll helper.dll
# or from a folder (also packs assets\ if present):
node tools\nxwpack.mjs -o game.nxp --dir samples\game
```

### 4. Run in the browser

```powershell
npm start
```

Open http://localhost:8080/runtime/ — drop a `.nxw`, `.nxd`, or `.nxp` and click **Run Program**.

Deep link to auto-run a package: `/runtime/?pkg=/samples/game/game.nxp&run=1` (add `&embed=1` for chrome-less fullscreen).

### Nexa runtime (native and browser)

`runtime/nx/` is the runtime written in Nexa. It runs `.nxw` / `.nxp` natively and builds to WebAssembly for the browser:

```powershell
cd runtime\nx
NexaC nxrun.nxa -o build\nxrun            # native: build\nxrun.exe game.nxp
NexaC web.nxa --wasm -o build\web\nxrun   # browser page: build\web\nxrun.html
```

Serve the repository with `npm start` (`tools/serve.mjs`, which sends the cross-origin isolation headers the threaded wasm build needs and answers Range requests) and open `http://localhost:8080/runtime/nx/build/web/nxrun.html?pkg=/path/to/game.nxp`. Files next to the package that are not inside it are streamed from the server on demand, and saves go to the browser's local storage.

Native test options: `--headless`, `--stats`, `--shots DIR MS`, `--input "ms:click:x,y;ms:down:x,y;..."`, `--save PATH`, `--threads N`, `--no-frameskip`.

GUI apps (`IMAGE_SUBSYSTEM_WINDOWS_GUI`, or user32 window imports) open a **Screen** panel with a live framebuffer; console apps keep the text console.

**Screen rendering**
- Win32 GDI: `samples/gui32` / `gui64`
- **HostGL (experimental):** WGL + clear/swap + shaders/buffers/textures/draw → WebGL — `samples/glclear64`
- D3D9 clear, present, and colored or textured triangles, drawn in software by the Nexa runtime (desktop and the browser page). D3D10+, Vulkan, and full Godot are not covered yet (see [docs/GRAPHICS.md](docs/GRAPHICS.md))

## Samples

| File | Description |
|------|-------------|
| `samples/hello32` / `hello64` | Single-module hello |
| `samples/minimal32` / `minimal64` | Kernel32-only hello |
| `samples/snake32` | Console snake benchmark |
| `samples/loop64` | x64 tight-loop JIT stress (5M iters) |
| `samples/gui32` / `gui64` | Win32 GUI demo (screen mode) |
| `samples/glclear64` | HostGL WGL clear/swap → WebGL |
| `samples/d3dclear` | D3D9 clear and a colored triangle |
| `samples/sprite.cpp` | C++ D3D9 window: textured sprite, arrow keys |
| `samples/game/` | **Full package demo**: `game.exe` + `engine.dll` → `game.nxp` |

```powershell
clang -target i686-w64-mingw32 -Os -mwindows -o samples\gui32.exe samples\gui32.c
clang -target x86_64-w64-mingw32 -Os -mwindows -o samples\gui64.exe samples\gui64.c
.\exe2nxw.exe samples\gui32.exe samples\gui32.nxw
.\exe2nxw.exe samples\gui64.exe samples\gui64.nxw

clang -target x86_64-w64-mingw32 -Os -mwindows -o samples\glclear64.exe samples\glclear64.c -lopengl32 -lgdi32
.\exe2nxw.exe samples\glclear64.exe samples\glclear64.nxw

clang -target i686-w64-mingw32 -Os -shared -o samples\game\engine.dll samples\game\engine.c
clang -target i686-w64-mingw32 -Os -o samples\game\game.exe samples\game\game.c
node tools\nxwpack.mjs -o samples\game\game.nxp samples\game\game.exe samples\game\engine.dll
```

`game.exe` calls `LoadLibrary("engine.dll")` / `GetProcAddress` and runs exported game logic from the DLL.

## How packaging works

1. Each PE becomes an NXW module (same binary format; `.nxd` = DLL convention)
2. Exports, imports, and relocations are recorded in the module manifest
3. NXP ZIP contains `package.json` + `modules/*` + optional `assets/`
4. Runtime maps every module into one guest address space, rebases with `.reloc`, resolves cross-module imports, runs `DllMain`, then the entry EXE

## WASM JIT (x86-32 / x86-64)

The runtime can **JIT-compile basic blocks to WebAssembly** instead of interpreting every instruction. Unsupported opcodes and import stubs fall back to the JS interpreter.

- Toggle **WASM JIT** in the runtime UI (on by default)
- Short programs can be *slower* (compile cost); hot loops win — x64 backward branches are fused into WASM `loop`s
- Example: `samples/loop64` (~5M iterations) ≈ **60×** faster with JIT in Node
- x86-64 uses i64 WASM locals and translates guest VA → host offset (`guest - imageBase`)

Key files: `runtime/js/wasm-emit.js`, `runtime/js/x86-wasm-jit.js`, `runtime/js/x64-wasm-jit.js`.

## Limitations

- Console PE apps (32/64-bit) with common kernel32/UCRT imports
- Packaged DLLs via static imports or `LoadLibrary` / `GetProcAddress`
- GUI: user32/gdi32 + HostGL MVP (WGL clear/swap). No D3D/Vulkan/Godot yet — see `docs/GRAPHICS.md`
- Threading and large Win32 surfaces are not supported yet
- Exotic CPU opcodes may still be missing
- WASM JIT covers common ALU/branch/memory ops on both arches; SSE and rarer encodings fall back
