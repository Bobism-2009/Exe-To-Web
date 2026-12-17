# NXW Format (Nexa Web Binary) v1

NXW is a container format produced by `exe2nxw` from Windows PE executables.
It preserves PE sections and import metadata so the web runtime can load and
execute 32-bit and 64-bit console programs in the browser.

## File Layout

All multi-byte integers are **little-endian**.

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 | Magic `NXW\x01` |
| 4 | 2 | Version (1) |
| 6 | 2 | Flags (bit 0 = 64-bit PE, bit 1 = DLL, bit 2 = payload is raw deflate) |
| 8 | 2 | Machine (PE IMAGE_FILE_MACHINE_*) |
| 10 | 2 | Subsystem (PE IMAGE_SUBSYSTEM_*) |
| 12 | 4 | Entry point RVA |
| 16 | 4 | Image base (low 32 bits) |
| 20 | 4 | Image base (high 32 bits, 0 for PE32) |
| 24 | 4 | Size of image |
| 28 | 4 | Size of headers |
| 32 | 4 | Manifest length |
| 36 | 2 | Number of sections |
| 38 | 2 | Number of import DLLs |
| 40 | 8 | Original EXE size |
| 48 | 4 | Payload CRC32 |
| 52 | ... | UTF-8 manifest JSON |
| ... | ... | Section directory |
| ... | ... | Raw section data (raw deflate of this region when flags bit 2 is set) |

Section file offsets still refer to the uncompressed file. Loaders inflate the payload,
clear bit 2, then read sections as usual. The CRC32 is of the uncompressed payload.

### Section Directory Entry (32 bytes each)

| Offset | Size | Field |
|--------|------|-------|
| 0 | 8 | Name (null-padded) |
| 8 | 4 | Virtual address |
| 12 | 4 | Virtual size |
| 16 | 4 | Raw size |
| 20 | 4 | Characteristics |
| 24 | 4 | File offset to raw data |
| 28 | 4 | Reserved |

### Manifest JSON

```json
{
  "source": "hello.exe",
  "dll": false,
  "imports": [
    { "dll": "KERNEL32.dll", "functions": ["ExitProcess", "GetStdHandle"] }
  ],
  "exports": [],
  "relocRva": 0,
  "relocSize": 0
}
```

DLL modules use the same container (conventionally named `.nxd`) with `"dll": true`
and a populated `exports` array (`name`, `ordinal`, `rva`).

For multi-module games, see [NXP-FORMAT.md](NXP-FORMAT.md).

## Web Runtime

The browser runtime (`runtime/`) parses NXW/NXD/NXP, maps sections into emulated RAM,
resolves imports to JavaScript Win32 stubs or sibling modules, and runs through
the built-in x86-32 / x86-64 CPU emulator.

Supported today: 32-bit and 64-bit PE console EXEs/DLLs with common kernel32/UCRT imports.
Guest VAs for PE64 are mapped into a compact host buffer; modules are rebased with `.reloc`.
