/* A D3D9 mesh: vertex buffer, index buffer, world / view / projection.
 * One triangle faces the camera and one is wound the other way, so culling
 * drops it. A third triangle is drawn from the vertex buffer with no indices.
 * clang++ -Os -mwindows -fno-exceptions -fno-rtti -o samples/mesh.exe samples/mesh.cpp -ld3d9 -lgdi32 -luser32
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>

static const int kW = 640;
static const int kH = 400;

struct Vert {
    float x, y, z;
    DWORD color;
};

static void translation(D3DMATRIX* m, float x, float y, float z) {
    ZeroMemory(m, sizeof(*m));
    m->_11 = m->_22 = m->_33 = m->_44 = 1.0f;
    m->_41 = x;
    m->_42 = y;
    m->_43 = z;
}

// Maps world pixels (x right, y down) onto the backbuffer.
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

static LRESULT CALLBACK wndProc(HWND hw, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hw, msg, wp, lp);
}

int WINAPI WinMain(HINSTANCE inst, HINSTANCE, LPSTR, int show) {
    WNDCLASSA wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = wndProc;
    wc.hInstance = inst;
    wc.lpszClassName = "NxwMesh";
    RegisterClassA(&wc);
    HWND hwnd = CreateWindowExA(0, "NxwMesh", "NXW Mesh", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        80, 60, kW, kH, NULL, NULL, inst, NULL);
    ShowWindow(hwnd, show);

    IDirect3D9* d3d = Direct3DCreate9(D3D_SDK_VERSION);
    if (!d3d) return 1;
    D3DPRESENT_PARAMETERS pp;
    ZeroMemory(&pp, sizeof(pp));
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.BackBufferFormat = D3DFMT_UNKNOWN;
    pp.BackBufferWidth = kW;
    pp.BackBufferHeight = kH;
    IDirect3DDevice9* dev = NULL;
    if (FAILED(d3d->CreateDevice(0, D3DDEVTYPE_HAL, hwnd, D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev)))
        return 2;

    // Screen-space CCW is (0,0), (0,100), (120,0). The second copy is clockwise.
    Vert verts[9] = {
        { 0, 0, 0, D3DCOLOR_XRGB(220, 40, 40) },
        { 0, 100, 0, D3DCOLOR_XRGB(220, 40, 40) },
        { 120, 0, 0, D3DCOLOR_XRGB(220, 40, 40) },
        { 0, 0, 0, D3DCOLOR_XRGB(40, 220, 40) },
        { 120, 0, 0, D3DCOLOR_XRGB(40, 220, 40) },
        { 0, 100, 0, D3DCOLOR_XRGB(40, 220, 40) },
        { 0, 0, 0, D3DCOLOR_XRGB(40, 80, 220) },
        { 0, 40, 0, D3DCOLOR_XRGB(40, 80, 220) },
        { 40, 0, 0, D3DCOLOR_XRGB(40, 80, 220) },
    };
    unsigned short idx[6] = { 0, 1, 2, 3, 4, 5 };

    IDirect3DVertexBuffer9* vb = NULL;
    IDirect3DIndexBuffer9* ib = NULL;
    if (FAILED(dev->CreateVertexBuffer(sizeof(verts), 0, D3DFVF_XYZ | D3DFVF_DIFFUSE, D3DPOOL_MANAGED, &vb, NULL)))
        return 3;
    if (FAILED(dev->CreateIndexBuffer(sizeof(idx), 0, D3DFMT_INDEX16, D3DPOOL_MANAGED, &ib, NULL)))
        return 4;
    void* bits = NULL;
    if (FAILED(vb->Lock(0, 0, &bits, 0))) return 5;
    memcpy(bits, verts, sizeof(verts));
    vb->Unlock();
    if (FAILED(ib->Lock(0, 0, &bits, 0))) return 6;
    memcpy(bits, idx, sizeof(idx));
    ib->Unlock();

    D3DMATRIX view;
    translation(&view, 0, 0, 0);
    D3DMATRIX proj;
    orthoPixels(&proj, (float)kW, (float)kH);
    dev->SetTransform(D3DTS_VIEW, &view);
    dev->SetTransform(D3DTS_PROJECTION, &proj);
    dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_CCW);
    dev->SetRenderState(D3DRS_LIGHTING, FALSE);
    dev->SetFVF(D3DFVF_XYZ | D3DFVF_DIFFUSE);
    dev->SetStreamSource(0, vb, 0, sizeof(Vert));
    dev->SetIndices(ib);

    dev->Clear(0, NULL, D3DCLEAR_TARGET, D3DCOLOR_XRGB(18, 22, 32), 1.0f, 0);
    dev->BeginScene();

    D3DMATRIX world;
    translation(&world, 80, 60, 0);
    dev->SetTransform(D3DTS_WORLD, &world);
    dev->DrawIndexedPrimitive(D3DPT_TRIANGLELIST, 0, 0, 3, 0, 1);

    translation(&world, 300, 60, 0);
    dev->SetTransform(D3DTS_WORLD, &world);
    dev->DrawIndexedPrimitive(D3DPT_TRIANGLELIST, 0, 3, 3, 3, 1);

    translation(&world, 400, 250, 0);
    dev->SetTransform(D3DTS_WORLD, &world);
    dev->DrawPrimitive(D3DPT_TRIANGLELIST, 6, 1);

    dev->EndScene();
    dev->Present(NULL, NULL, NULL, NULL);
    return 0;
}
