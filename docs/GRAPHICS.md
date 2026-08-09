# Graphics roadmap (HostGL → full games)

Goal: pack and play real Windows games in the browser (Godot near-term experiments, XNA/FNA titles like Terraria much later).

## What works today

| Path | Status |
|------|--------|
| Win32 GDI (`FillRect`, `TextOut`, brushes) | Supported — `samples/gui32`, `gui64` |
| **HostGL** WGL + clear/swap + shaders/buffers/textures/draw → WebGL | **Milestone 2** — `samples/glclear64` |
| OpenGL ES / Godot-complete probe surface | Partial — expand via missing `wglGetProcAddress` logs |
| Direct3D 9 / 11 / 12, DXGI | Not yet |
| Vulkan | Not yet |

## Architecture

```
Guest EXE
  └─ opengl32 / wgl* / SwapBuffers  (win32-stubs + gpu/opengl-stubs.js)
        └─ HostGL  (gpu/host-gl.js)
              └─ WebGL2 OffscreenCanvas
                    └─ blit → #guest-screen (DisplaySurface)
```

GDI and HostGL share the Screen canvas. After `SwapBuffers`, `display.glOwnsScreen` stops GDI `present()` from wiping GL frames.

## Milestones

1. **MVP (done)** — pixel format, wglCreateContext/MakeCurrent, `glClearColor`/`glClear`/`glViewport`, `SwapBuffers`, LoadLibrary/GetProcAddress for `opengl32`
2. **Shader/buffer/texture/draw (in progress)** — guest stubs wired to HostGL; WebGL compile/link/draw path live
3. **Godot smoke** — fill missing `wglGetProcAddress` probes; GLES3 compatibility quirks
4. **Textured game content** — validate real GLES2/3 engines paint sprites/meshes end-to-end
5. **D3D9 → HostGL** — translate a subset of D3D9 (FNA/XNA style) for 2D games
6. **D3D11 / Terraria-class** — large undertaking: effects, render targets, constant buffers, content pipeline / FNA assets

## Terraria note

Terraria on Windows is **FNA/XNA → Direct3D** (not OpenGL). Path is milestone 5–6, after HostGL can draw textured sprites reliably. Do not expect Terraria until that D3D translation layer exists.

## Sample

```powershell
clang -target x86_64-w64-mingw32 -Os -mwindows -o samples\glclear64.exe samples\glclear64.c -lopengl32 -lgdi32
.\exe2nxw.exe samples\glclear64.exe samples\glclear64.nxw
# runtime → drop glclear64.nxw → Run → Screen should pulse teal via WebGL
```
