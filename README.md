# Exe-To-Web

Exe-To-Web turns a Windows program into a package you can run on the desktop or in a browser. A converter reads an EXE or DLL, a packer bundles modules and side files, and a runtime executes the package.

The runtime is written in [Nexa](https://github.com/Bobism-2009/Nexa-Lang). It interprets x86 and x86-64, and it implements the Win32 and Direct3D 9 calls that the samples use.

## Install

You need [NexaC](https://github.com/Bobism-2009/Nexa-Lang) on your `PATH`. Node.js is used for packing and for the local web server. The host can be Windows or Linux; the guest program is still a Windows PE that the runtime emulates.

From the repository root, compile the setup program once, then run it:

```powershell
NexaC install.nxa -o install
.\install.exe
```

```bash
NexaC install.nxa -o install
./install
```

That builds the converter and desktop runtime into `bin/`. Extra options:

| Flag | Effect |
|------|--------|
| `--web` | Also build the browser page (needs the Emscripten SDK) |
| `--path` | Windows: add `bin/` to your user `PATH`. Linux: print an `export PATH=...` line |
| `--help` | Show usage |

Examples: `.\install.exe --web` or `./install --web --path`.

After a successful install:

```powershell
.\bin\exe2nxw.exe path\to\app.exe
.\bin\nxrun.exe path\to\app.nxw
```

```bash
./bin/exe2nxw path/to/app.exe
./bin/nxrun path/to/app.nxw
```

## What is in the repository

| Path | Role |
|------|------|
| `install.nxa` | Builds the tools into `bin/` |
| `src/exe2nxw.nxa` | Converts a PE file into an `.nxw` or `.nxd` module |
| `tools/nxwpack.mjs` | Packs modules and side files into an `.nxp` package |
| `runtime/nx/` | Desktop and browser runtime sources |
| `tools/serve.mjs` | Local server for the browser build |
| `samples/` | Source programs used to check the runtime |
| `docs/` | Module and package formats, graphics notes |

Compiled EXEs, DLLs, and packages are not checked in. Rebuild them with the installer and the sample commands below.

## Convert a program

```powershell
.\bin\exe2nxw.exe path\to\app.exe
.\bin\exe2nxw.exe path\to\helper.dll
```

That writes `app.nxw` or `helper.nxd` beside the input. Add `--html page.html` to also write a page that runs the module. `--separate` keeps the module as its own file next to the page. `--compress` stores the payload with raw deflate.

A program that loads DLLs, or that opens files next to the EXE, should be packed:

```powershell
node tools\nxwpack.mjs -o app.nxp app.exe helper.dll
node tools\nxwpack.mjs -o app.nxp --dir path\to\folder
```

`--dir` packs the EXE and DLLs in that folder. If the folder has an `assets` directory, those files are packed too. At run time the package is the program's current directory. Files that are larger than you want inside the package can stay next to the `.nxp`; the browser runtime fetches them by HTTP range as the program reads them.

## Run it on the desktop

```powershell
.\bin\nxrun.exe path\to\app.nxp
```

```bash
./bin/nxrun path/to/app.nxp
```

Arguments after the package are passed to the guest program. Runtime flags:

| Flag | Effect |
|------|--------|
| `--headless` | Run without opening a window |
| `--close-after ms` | Close the window after this many milliseconds |
| `--shot file.bmp` | Write the window to a bitmap when the run ends |
| `--shots dir ms` | Write a bitmap every `ms` milliseconds |
| `--input script` | Play clicks and key events. Entries look like `ms:click:x,y` |
| `--stats` | Print frame timing when the run ends |
| `--threads N` | Rasterize with N threads |
| `--no-frameskip` | Draw every frame |
| `--save path` | Where guest save data is written |

## Run it in a browser

Build the page with the installer (`--web`) or by hand:

```powershell
cd runtime\nx
$env:NEXA_CXXFLAGS = "-msimd128"
NexaC web.nxa --wasm -o ..\..\bin\web\nxrun
```

```bash
cd runtime/nx
NEXA_CXXFLAGS=-msimd128 NEXA_LDFLAGS='-sASYNCIFY_STACK_SIZE=1048576 -sMAXIMUM_MEMORY=4294901760' \
  NexaC web.nxa --wasm -o ../../bin/web/nxrun
```

`-msimd128` lets the Direct3D pixel shader use WebAssembly SIMD. From the repository root:

```powershell
npm start
```

```
http://localhost:8080/bin/web/nxrun.html?pkg=/path/to/app.nxw
```

`npm start` runs `tools/serve.mjs`. The server sends the cross-origin isolation headers the threaded page needs, and it answers HTTP range requests so a large file next to the package is not downloaded all at once.

The same page can open a module or package from the file picker.

## Samples

The samples are small stand-ins for the kinds of programs the runtime can start. They are source only; rebuild them with a MinGW clang, then convert:

```powershell
clang -target i686-w64-mingw32 -Os -o samples\hello32.exe samples\hello32.c
.\bin\exe2nxw.exe samples\hello32.exe
.\bin\nxrun.exe samples\hello32.nxw --headless
```

| Sample | What it checks |
|--------|----------------|
| `samples/hello32`, `hello64` | A single module that prints and exits |
| `samples/minimal32`, `minimal64` | The same, with only kernel32 |
| `samples/cpphello.cpp` | A C++ program and the C++ runtime |
| `samples/snake32` | A console loop |
| `samples/loop64` | A tight 64-bit loop, used to time the compiler |
| `samples/gui32`, `gui64` | A Win32 window drawn with GDI |
| `samples/d3dclear` | Direct3D 9 clear and one colored triangle |
| `samples/sprite.cpp` | A textured sprite moved with the arrow keys |
| `samples/mesh.cpp`, `scene.cpp`, `cube.cpp` | A few triangles in a scene |
| `samples/d3dxscene.cpp` | A scene loaded through D3DX helpers |
| `samples/filesay` | A program that reads a text file packed beside it |
| `samples/game/` | An EXE that loads a DLL with `LoadLibrary` |
| `samples/glclear64` | An OpenGL clear, for the older page under `runtime/` |

```powershell
clang -target i686-w64-mingw32 -Os -mwindows -o samples\gui32.exe samples\gui32.c
.\bin\exe2nxw.exe samples\gui32.exe

clang -target i686-w64-mingw32 -Os -shared -o samples\game\engine.dll samples\game\engine.c
clang -target i686-w64-mingw32 -Os -o samples\game\game.exe samples\game\game.c
node tools\nxwpack.mjs -o samples\game\game.nxp samples\game\game.exe samples\game\engine.dll
```

## What the runtime covers

A console program that calls common kernel32 and C runtime functions can run as a 32-bit or 64-bit module. A packed DLL is mapped into the same address space, relocated, and started with `DllMain` before the EXE. `LoadLibrary` and `GetProcAddress` resolve modules that were packed.

A window created with user32 and drawn with GDI is presented on the runtime's screen. Direct3D 9 is drawn in software: clears, render targets, textured triangles, and the fixed-function stages used by the samples. When texture-stage state matches a common blend (for example tex×diffuse with SRCALPHA), draws use an integer fast path even if a default pixel shader is bound. Direct3D 11 and Vulkan are not implemented. A program that requires them does not get a device.

Hot code compiles to WebAssembly in the browser. A loop runs as one compiled block while its branch returns to the start. Straight-line stretches of at least four instructions compile too, including `push`/`pop` and absolute `MOV`. Calls and returns stay in the interpreter. The rest of the set is arithmetic, moves, shifts, `lea`, and memory operands with a base, a scaled index, or a 32-bit absolute address. On Windows, 64-bit hot blocks compile to native code. Most SSE stays in the interpreter.

`runtime/index.html` and `runtime/js/` are an earlier browser page with its own x86 emulator and an OpenGL-to-WebGL path (`samples/glclear64`). New work goes through `runtime/nx`.

## Package layout

1. Each PE becomes one module. The bytes are the same format; `.nxd` is the name used for a DLL.
2. The module records exports, imports, and relocations.
3. An `.nxp` file is a zip of `package.json`, `modules/`, and optional `assets/`.
4. The runtime loads every module, rebases it, resolves imports between modules, runs each `DllMain`, then starts the EXE.
