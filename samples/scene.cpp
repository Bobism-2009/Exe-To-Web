/* Depth, alpha blend, a scissor, one directional light, and a waveOut beep.
 * clang++ -Os -o samples/scene.exe samples/scene.cpp -ld3d9 -lgdi32 -luser32 -lwinmm
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>
#include <mmsystem.h>
#include <stdio.h>

static const int kW = 640;
static const int kH = 400;

struct Vtx {
    float x, y, z;
    DWORD color;
};

struct Lit {
    float x, y, z;
    float nx, ny, nz;
    DWORD color;
};

static void translation(D3DMATRIX* m, float x, float y, float z) {
    ZeroMemory(m, sizeof(*m));
    m->_11 = m->_22 = m->_33 = m->_44 = 1.0f;
    m->_41 = x;
    m->_42 = y;
    m->_43 = z;
}

static void orthoPixels(D3DMATRIX* m, float w, float h) {
    ZeroMemory(m, sizeof(*m));
    float l = 0.0f, r = w, b = h, t = 0.0f, zn = 0.0f, zf = 1.0f;
    m->_11 = 2.0f / (r - l);
    m->_22 = 2.0f / (t - b);
    m->_33 = 1.0f / (zf - zn);
    m->_41 = (l + r) / (l - r);
    m->_42 = (t + b) / (b - t);
    m->_43 = zn / (zn - zf);
    m->_44 = 1.0f;
}

static void quad(Vtx* v, float x, float y, float w, float h, float z, DWORD c) {
    v[0] = { x, y, z, c };
    v[1] = { x, y + h, z, c };
    v[2] = { x + w, y, z, c };
    v[3] = { x + w, y, z, c };
    v[4] = { x, y + h, z, c };
    v[5] = { x + w, y + h, z, c };
}

static LRESULT CALLBACK wndProc(HWND hw, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hw, msg, wp, lp);
}

static unsigned wave_beep() {
    WAVEFORMATEX wf;
    ZeroMemory(&wf, sizeof(wf));
    wf.wFormatTag = WAVE_FORMAT_PCM;
    wf.nChannels = 1;
    wf.nSamplesPerSec = 22050;
    wf.wBitsPerSample = 16;
    wf.nBlockAlign = 2;
    wf.nAvgBytesPerSec = 44100;
    short pcm[64];
    for (int i = 0; i < 64; i++) pcm[i] = (i & 8) ? 4000 : -4000;
    WAVEHDR hdr;
    ZeroMemory(&hdr, sizeof(hdr));
    hdr.lpData = (LPSTR)pcm;
    hdr.dwBufferLength = sizeof(pcm);
    HWAVEOUT hwo = NULL;
    MMRESULT mr = waveOutOpen(&hwo, WAVE_MAPPER, &wf, 0, 0, CALLBACK_NULL);
    if (mr != MMSYSERR_NOERROR) return mr;
    waveOutPrepareHeader(hwo, &hdr, sizeof(hdr));
    mr = waveOutWrite(hwo, &hdr, sizeof(hdr));
    unsigned done = hdr.dwFlags & WHDR_DONE;
    waveOutClose(hwo);
    return mr == MMSYSERR_NOERROR && done ? 0 : 1;
}

int main() {
    WNDCLASSA wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = wndProc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "NxwScene";
    RegisterClassA(&wc);
    HWND hwnd = CreateWindowExA(0, "NxwScene", "NXW Scene", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        80, 60, kW, kH, NULL, NULL, wc.hInstance, NULL);
    ShowWindow(hwnd, SW_SHOW);

    IDirect3D9* d3d = Direct3DCreate9(D3D_SDK_VERSION);
    if (!d3d) return 1;
    D3DCAPS9 caps;
    ZeroMemory(&caps, sizeof(caps));
    d3d->GetDeviceCaps(0, D3DDEVTYPE_HAL, &caps);
    D3DPRESENT_PARAMETERS pp;
    ZeroMemory(&pp, sizeof(pp));
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.BackBufferFormat = D3DFMT_UNKNOWN;
    pp.BackBufferWidth = kW;
    pp.BackBufferHeight = kH;
    pp.EnableAutoDepthStencil = TRUE;
    pp.AutoDepthStencilFormat = D3DFMT_D24S8;
    IDirect3DDevice9* dev = NULL;
    if (FAILED(d3d->CreateDevice(0, D3DDEVTYPE_HAL, hwnd, D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev)))
        return 2;
    IDirect3DSurface9* zs = NULL;
    if (FAILED(dev->CreateDepthStencilSurface(kW, kH, D3DFMT_D24S8, D3DMULTISAMPLE_NONE, 0, TRUE, &zs, NULL)))
        return 3;
    dev->SetDepthStencilSurface(zs);

    D3DMATRIX view;
    translation(&view, 0, 0, 0);
    D3DMATRIX proj;
    orthoPixels(&proj, (float)kW, (float)kH);
    dev->SetTransform(D3DTS_VIEW, &view);
    dev->SetTransform(D3DTS_PROJECTION, &proj);
    dev->SetTransform(D3DTS_WORLD, &view);
    dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_NONE);
    dev->SetRenderState(D3DRS_LIGHTING, FALSE);
    dev->SetRenderState(D3DRS_ZENABLE, TRUE);
    dev->SetRenderState(D3DRS_ZWRITEENABLE, TRUE);
    dev->SetRenderState(D3DRS_ZFUNC, D3DCMP_LESSEQUAL);
    dev->SetFVF(D3DFVF_XYZ | D3DFVF_DIFFUSE);

    dev->Clear(0, NULL, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER, D3DCOLOR_XRGB(18, 22, 32), 1.0f, 0);
    dev->BeginScene();

    Vtx blue[6];
    quad(blue, 40, 40, 180, 140, 0.6f, D3DCOLOR_XRGB(40, 80, 220));
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, blue, sizeof(Vtx));

    Vtx dark[6];
    quad(dark, 40, 40, 50, 50, 0.9f, D3DCOLOR_XRGB(8, 8, 8));
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, dark, sizeof(Vtx));

    Vtx red[4] = {
        { 140, 100, 0.3f, D3DCOLOR_XRGB(220, 40, 40) },
        { 140, 240, 0.3f, D3DCOLOR_XRGB(220, 40, 40) },
        { 300, 100, 0.3f, D3DCOLOR_XRGB(220, 40, 40) },
        { 300, 240, 0.3f, D3DCOLOR_XRGB(220, 40, 40) },
    };
    unsigned short ri[6] = { 0, 1, 2, 2, 1, 3 };
    dev->DrawIndexedPrimitiveUP(D3DPT_TRIANGLELIST, 0, 4, 2, ri, D3DFMT_INDEX16, red, sizeof(Vtx));

    dev->SetRenderState(D3DRS_ALPHABLENDENABLE, TRUE);
    dev->SetRenderState(D3DRS_SRCBLEND, D3DBLEND_SRCALPHA);
    dev->SetRenderState(D3DRS_DESTBLEND, D3DBLEND_INVSRCALPHA);
    Vtx green[6];
    quad(green, 160, 120, 80, 80, 0.1f, D3DCOLOR_ARGB(128, 40, 220, 40));
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, green, sizeof(Vtx));
    dev->SetRenderState(D3DRS_ALPHABLENDENABLE, FALSE);

    dev->SetRenderState(D3DRS_SCISSORTESTENABLE, TRUE);
    RECT sc = { 400, 30, 520, 110 };
    dev->SetScissorRect(&sc);
    Vtx white[6];
    quad(white, 360, 10, 220, 170, 0.2f, D3DCOLOR_XRGB(255, 255, 255));
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, white, sizeof(Vtx));
    dev->SetRenderState(D3DRS_SCISSORTESTENABLE, FALSE);

    dev->SetRenderState(D3DRS_LIGHTING, TRUE);
    D3DMATERIAL9 mat;
    ZeroMemory(&mat, sizeof(mat));
    mat.Diffuse.r = mat.Diffuse.g = mat.Diffuse.b = mat.Diffuse.a = 1.0f;
    mat.Ambient.r = mat.Ambient.g = mat.Ambient.b = mat.Ambient.a = 1.0f;
    dev->SetMaterial(&mat);
    D3DLIGHT9 light;
    ZeroMemory(&light, sizeof(light));
    light.Type = D3DLIGHT_DIRECTIONAL;
    light.Diffuse.r = 1.0f;
    light.Diffuse.g = 0.75f;
    light.Diffuse.b = 0.2f;
    light.Diffuse.a = 1.0f;
    light.Direction.z = 1.0f;
    dev->SetLight(0, &light);
    dev->LightEnable(0, TRUE);
    dev->SetFVF(D3DFVF_XYZ | D3DFVF_NORMAL | D3DFVF_DIFFUSE);
    Lit tri[3] = {
        { 430, 220, 0.4f, 0, 0, -1, D3DCOLOR_XRGB(40, 80, 220) },
        { 430, 360, 0.4f, 0, 0, -1, D3DCOLOR_XRGB(40, 80, 220) },
        { 600, 220, 0.4f, 0, 0, -1, D3DCOLOR_XRGB(40, 80, 220) },
    };
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 1, tri, sizeof(Lit));

    dev->EndScene();
    dev->Present(NULL, NULL, NULL, NULL);
    unsigned wave = wave_beep();
    printf("caps %u wave %u\n", caps.MaxActiveLights, wave);
    return caps.MaxActiveLights >= 1 && wave == 0 ? 0 : 4;
}
