# NXP Format (Nexa Web Package) v1

NXP is a ZIP archive that bundles one or more **NXW/NXD** modules (converted EXE/DLL
files) plus optional assets so the browser runtime can run a multi-module program
or small game.

## Layout

```
package.json          required manifest
modules/
  game.nxw            entry EXE (converted)
  engine.nxd          dependency DLL (converted)
assets/               optional game data files
  ...
```

ZIP compression: store or deflate are both accepted by the runtime.

## package.json

```json
{
  "name": "mygame",
  "entry": "game.nxw",
  "modules": [
    { "file": "game.nxw", "name": "game.exe" },
    { "file": "engine.nxd", "name": "engine.dll" }
  ]
}
```

| Field | Meaning |
|-------|---------|
| `entry` | Module file name under `modules/` to start |
| `modules[].file` | Path relative to `modules/` (or `modules/...`) |
| `modules[].name` | Original PE name used by `LoadLibrary` lookup |

If `modules` is omitted, every `modules/*.nxw` and `modules/*.nxd` is loaded.

## DLL modules (NXD)

DLLs are converted with the same NXW container (`exe2nxw`). Convention:

- EXE → `.nxw`
- DLL → `.nxd`

Flags bit 1 marks a DLL. The manifest includes `exports` (`name`, `ordinal`, `rva`)
and relocation info so the loader can rebase modules into one guest address space.

## Runtime behavior

1. Unzip NXP and parse `package.json`
2. Map every module into emulated RAM (rebase + apply `.reloc`)
3. Resolve IATs: package exports first, then Win32/UCRT stubs
4. Call each DLL entry (`DllMain`) with `DLL_PROCESS_ATTACH`
5. Run the entry EXE
6. `LoadLibrary` / `GetProcAddress` resolve against packaged modules

## Building a package

```powershell
# Convert individually
.\bin\exe2nxw.exe game.exe
.\bin\exe2nxw.exe engine.dll

# Or pack from sources / converted modules
node tools\nxwpack.mjs -o game.nxp samples\game\game.exe samples\game\engine.dll
```

Load `game.nxp` in `runtime/index.html` the same way as a single `.nxw`.

## Custom package config (`.nxcfg`)

An optional `.nxcfg` JSON file (e.g. `game.nxcfg`) can be placed in the folder passed to `--dir` or passed directly to `nxwpack.mjs`. It is stored as `config.nxcfg` inside the `.nxp` and applied automatically at startup:

```json
{
  "preload": ["special.dll", "mods/patch.dll"],
  "args": ["--windowed"],
  "env": { "MY_VAR": "1" },
  "cwd": "data"
}
```

| Field | Meaning |
|-------|---------|
| `preload` | Extra DLLs to convert, bundle into `modules/`, and automatically load (`DllMain`) before the entry EXE starts |
| `args` | Default command-line arguments when none are passed |
| `env` | Environment variables to set before startup |
| `cwd` | Working directory relative to `C:\app\` |

