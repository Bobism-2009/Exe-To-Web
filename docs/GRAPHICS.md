# Graphics roadmap

Goal: run graphical Windows programs in the browser by translating their graphics APIs to WebGL.

## What works today

| Path | Status |
|------|--------|
| Win32 GDI (`FillRect`, `TextOut`, brushes) | Supported — `samples/gui32`, `gui64` |
| **HostGL** WGL + clear/swap + shaders/buffers/textures/draw → WebGL | **Milestone 2** — `samples/glclear64` |
| OpenGL ES / Godot-complete probe surface | Partial — expand via missing `wglGetProcAddress` logs |
| **D3D9** clear, present, XYZRHW triangles, A8R8G8B8 textures | Started — `samples/d3dclear`, `samples/sprite` |
| Direct3D 10 / 11 / 12, DXGI, Vulkan | Not yet |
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
4. **Textured content** — validate real GLES2/3 engines paint sprites/meshes end-to-end
5. **D3D9 → HostGL** — translate a subset of D3D9 (FNA/XNA style) for 2D rendering
6. **D3D11** — large undertaking: effects, render targets, constant buffers, content pipeline / FNA assets

## XNA / FNA note

XNA/FNA programs on Windows render through **Direct3D**, not OpenGL. They depend on milestones 5–6, after HostGL can draw textured sprites reliably.

## Sample

```powershell
clang -target x86_64-w64-mingw32 -Os -mwindows -o samples\glclear64.exe samples\glclear64.c -lopengl32 -lgdi32
.\bin\exe2nxw.exe samples\glclear64.exe samples\glclear64.nxw
# runtime → drop glclear64.nxw → Run → Screen should pulse teal via WebGL
```
