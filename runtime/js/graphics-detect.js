/** GPU stacks: OpenGL has a HostGL MVP; D3D/Vulkan still unsupported. */
const GPU_DLL_RE =
  /^(opengl32|glu32|vulkan-1|vulkan|d3d9|d3d10|d3d11|d3d12|dxgi|d3dcompiler_\d+|libegl|libglesv2|glew\d*|nvapi\d*|amd_ags_x\d+)$/i;
const OPENGL_DLL_RE = /^(opengl32|glu32|libegl|libglesv2|glew\d*)$/i;
const HARD_GPU_DLL_RE =
  /^(vulkan-1|vulkan|d3d10|d3d11|d3d12|dxgi|d3dcompiler_\d+|nvapi\d*|amd_ags_x\d+)$/i;
const D3D9_DLL_RE = /^d3d9$/i;

/**
 * Match real GL/D3D entry points. Must NOT use a blanket /i on `gl[A-Z]` —
 * that falsely matches kernel32 GlobalAlloc / GlobalFree / etc.
 */
function isGpuFunction(fn) {
  const n = String(fn || "");
  if (/^SwapBuffers$/i.test(n)) return "opengl32";
  if (/^wgl[A-Z]/.test(n)) return "opengl32";
  if (/^gl[A-Z]/.test(n)) return "opengl32"; // glClear — not Global*
  if (/^egl[A-Z]/.test(n)) return "libegl";
  if (/^vk[A-Z]/.test(n)) return "vulkan-1";
  if (/^(D3D1[012]|CreateDXGI|DXGI)/i.test(n)) return "dxgi";
  return null;
}

/**
 * Scan NXW/NXP imports for graphics stacks.
 * If OpenGL is present alongside DXGI/D3D, prefer HostGL (engines often link both).
 * @returns {{ apis: string[], unsupported: boolean, experimental: boolean, label: string, level: 'none'|'hostgl'|'unsupported' }}
 */
export function detectUnsupportedGraphics(pkgOrNxw) {
  const modules = pkgOrNxw?.modules
    ? pkgOrNxw.modules.map((m) => m.nxw).filter(Boolean)
    : pkgOrNxw
      ? [pkgOrNxw]
      : [];
  const found = new Set();
  for (const nxw of modules) {
    for (const imp of nxw.manifest?.imports || []) {
      const dll = String(imp.dll || "").replace(/\.dll$/i, "");
      if (GPU_DLL_RE.test(dll)) found.add(dll.toLowerCase());
      for (const fn of imp.functions || []) {
        const tag = isGpuFunction(fn);
        if (tag) found.add(tag);
      }
    }
  }
  const apis = [...found].sort();
  const hasHard = apis.some((a) => HARD_GPU_DLL_RE.test(a));
  const hasGL = apis.some((a) => OPENGL_DLL_RE.test(a));
  const hasD3D9 = apis.some((a) => D3D9_DLL_RE.test(a));
  // Prefer HostGL when OpenGL is available — DXGI may be an unused alternate backend.
  // D3D9 alone can clear, present, and draw colored triangles.
  const level = hasGL ? "hostgl" : hasD3D9 && !hasHard ? "d3d9" : hasHard ? "unsupported" : apis.length ? "unsupported" : "none";
  const labelApis = hasGL
    ? apis.filter((a) => OPENGL_DLL_RE.test(a) || a === "opengl32")
    : apis;
  return {
    apis,
    unsupported: level === "unsupported",
    experimental: level === "hostgl" || level === "d3d9",
    label: (labelApis.length ? labelApis : apis).join(", "),
    level,
  };
}

/** Classify a LoadLibrary / GetProcAddress target at runtime. */
export function classifyGraphicsLibrary(name) {
  const base = String(name || "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.dll$/i, "");
  if (GPU_DLL_RE.test(base)) return base.toLowerCase();
  return null;
}
