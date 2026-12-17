/* A colored cube, spinning on two axes. Depth keeps the near faces.
 * clang++ -Os -o samples/cube.exe samples/cube.cpp -ld3d9 -lgdi32 -luser32
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>
#include <math.h>

static const int kW = 640;
static const int kH = 400;

struct Vert {
    float x, y, z;
    DWORD color;
};

static void ident(D3DMATRIX* m) {
    ZeroMemory(m, sizeof(*m));
    m->_11 = m->_22 = m->_33 = m->_44 = 1.0f;
}

static void mul(D3DMATRIX* o, const D3DMATRIX* a, const D3DMATRIX* b) {
    D3DMATRIX r;
    ZeroMemory(&r, sizeof(r));
    const float* A = &a->_11;
    const float* B = &b->_11;
    float* R = &r._11;
    for (int row = 0; row < 4; row++) {
        for (int col = 0; col < 4; col++) {
            float s = 0.0f;
            for (int k = 0; k < 4; k++) s += A[row * 4 + k] * B[k * 4 + col];
            R[row * 4 + col] = s;
        }
    }
    *o = r;
}

static void rotX(D3DMATRIX* m, float a) {
    ident(m);
    float c = cosf(a), s = sinf(a);
    m->_22 = c;
    m->_23 = s;
    m->_32 = -s;
    m->_33 = c;
}

static void rotY(D3DMATRIX* m, float a) {
    ident(m);
    float c = cosf(a), s = sinf(a);
    m->_11 = c;
    m->_13 = -s;
    m->_31 = s;
    m->_33 = c;
}

static void translation(D3DMATRIX* m, float x, float y, float z) {
    ident(m);
    m->_41 = x;
    m->_42 = y;
    m->_43 = z;
}

static void perspective(D3DMATRIX* m, float fovY, float aspect, float zn, float zf) {
    ZeroMemory(m, sizeof(*m));
    float yScale = 1.0f / tanf(fovY * 0.5f);
    float xScale = yScale / aspect;
    float q = zf / (zf - zn);
    m->_11 = xScale;
    m->_22 = yScale;
    m->_33 = q;
    m->_34 = 1.0f;
    m->_43 = -zn * q;
}

static void tri(Vert* v, float x0, float y0, float z0, float x1, float y1, float z1, float x2, float y2, float z2, DWORD c) {
    v[0] = { x0, y0, z0, c };
    v[1] = { x1, y1, z1, c };
    v[2] = { x2, y2, z2, c };
}

static void face(Vert* v, float x0, float y0, float z0, float x1, float y1, float z1, float x2, float y2, float z2, float x3, float y3, float z3, DWORD c) {
    tri(v, x0, y0, z0, x1, y1, z1, x2, y2, z2, c);
    tri(v + 3, x0, y0, z0, x2, y2, z2, x3, y3, z3, c);
}

static LRESULT CALLBACK wndProc(HWND hw, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    if (msg == WM_KEYDOWN && wp == VK_ESCAPE) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hw, msg, wp, lp);
}

int main() {
    WNDCLASSA wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = wndProc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "NxwCube";
    RegisterClassA(&wc);
    HWND hwnd = CreateWindowExA(0, "NxwCube", "NXW Cube", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        80, 60, kW, kH, NULL, NULL, wc.hInstance, NULL);
    ShowWindow(hwnd, SW_SHOW);

    IDirect3D9* d3d = Direct3DCreate9(D3D_SDK_VERSION);
    if (!d3d) return 1;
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

    const float s = 0.85f;
    Vert verts[36];
    face(verts + 0,  -s, -s,  s,  -s,  s,  s,   s,  s,  s,   s, -s,  s, D3DCOLOR_XRGB(40, 80, 220));
    face(verts + 6,   s, -s, -s,   s,  s, -s,  -s,  s, -s,  -s, -s, -s, D3DCOLOR_XRGB(255, 140, 32));
    face(verts + 12, -s,  s,  s,  -s,  s, -s,   s,  s, -s,   s,  s,  s, D3DCOLOR_XRGB(240, 200, 40));
    face(verts + 18, -s, -s, -s,  -s, -s,  s,   s, -s,  s,   s, -s, -s, D3DCOLOR_XRGB(80, 80, 90));
    face(verts + 24,  s, -s,  s,   s,  s,  s,   s,  s, -s,   s, -s, -s, D3DCOLOR_XRGB(220, 40, 40));
    face(verts + 30, -s, -s, -s,  -s,  s, -s,  -s,  s,  s,  -s, -s,  s, D3DCOLOR_XRGB(40, 180, 40));

    IDirect3DVertexBuffer9* vb = NULL;
    if (FAILED(dev->CreateVertexBuffer(sizeof(verts), 0, D3DFVF_XYZ | D3DFVF_DIFFUSE, D3DPOOL_MANAGED, &vb, NULL)))
        return 3;
    void* bits = NULL;
    if (FAILED(vb->Lock(0, 0, &bits, 0))) return 4;
    memcpy(bits, verts, sizeof(verts));
    vb->Unlock();

    D3DMATRIX proj;
    perspective(&proj, 0.9f, (float)kW / (float)kH, 0.1f, 100.0f);
    D3DMATRIX view;
    translation(&view, 0.0f, 0.0f, 4.2f);
    dev->SetTransform(D3DTS_VIEW, &view);
    dev->SetTransform(D3DTS_PROJECTION, &proj);
    dev->SetRenderState(D3DRS_LIGHTING, FALSE);
    dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_CCW);
    dev->SetRenderState(D3DRS_ZENABLE, TRUE);
    dev->SetFVF(D3DFVF_XYZ | D3DFVF_DIFFUSE);
    dev->SetStreamSource(0, vb, 0, sizeof(Vert));

    DWORD t0 = GetTickCount();
    MSG msg;
    for (;;) {
        while (PeekMessageA(&msg, NULL, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) return 0;
            TranslateMessage(&msg);
            DispatchMessageA(&msg);
        }
        float t = (float)(GetTickCount() - t0) * 0.001f;
        D3DMATRIX rx, ry, world;
        rotX(&rx, 0.55f);
        rotY(&ry, t * 1.3f);
        mul(&world, &rx, &ry);
        dev->SetTransform(D3DTS_WORLD, &world);
        dev->Clear(0, NULL, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER, D3DCOLOR_XRGB(18, 22, 32), 1.0f, 0);
        dev->BeginScene();
        dev->DrawPrimitive(D3DPT_TRIANGLELIST, 0, 12);
        dev->EndScene();
        dev->Present(NULL, NULL, NULL, NULL);
        Sleep(16);
    }
}
