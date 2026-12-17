/* D3D9 window: cornflower clear plus one pretransformed colored triangle.
 * clang -Os -mwindows -o samples/d3dclear.exe samples/d3dclear.c -ld3d9 -lgdi32
 * exe2nxw samples/d3dclear.exe samples/d3dclear.nxw
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>

static LPDIRECT3D9 g_d3d;
static LPDIRECT3DDEVICE9 g_dev;
static int g_drawn;

static void draw(void) {
    struct Vert { float x, y, z, rhw; DWORD c; } v[3];
    if (!g_dev || g_drawn) return;
    g_dev->lpVtbl->Clear(g_dev, 0, NULL, D3DCLEAR_TARGET, D3DCOLOR_XRGB(30, 90, 180), 1.0f, 0);
    g_dev->lpVtbl->BeginScene(g_dev);
    v[0].x = 320; v[0].y = 48;  v[0].z = 0; v[0].rhw = 1; v[0].c = D3DCOLOR_XRGB(255, 220, 80);
    v[1].x = 70;  v[1].y = 340; v[1].z = 0; v[1].rhw = 1; v[1].c = D3DCOLOR_XRGB(255, 80, 80);
    v[2].x = 570; v[2].y = 340; v[2].z = 0; v[2].rhw = 1; v[2].c = D3DCOLOR_XRGB(80, 210, 120);
    g_dev->lpVtbl->SetFVF(g_dev, D3DFVF_XYZRHW | D3DFVF_DIFFUSE);
    g_dev->lpVtbl->DrawPrimitiveUP(g_dev, D3DPT_TRIANGLELIST, 1, v, sizeof(v[0]));
    g_dev->lpVtbl->EndScene(g_dev);
    g_dev->lpVtbl->Present(g_dev, NULL, NULL, NULL, NULL);
    g_drawn = 1;
}

static LRESULT CALLBACK wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_PAINT:
        draw();
        ValidateRect(hwnd, NULL);
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hwnd, msg, wp, lp);
}

int WINAPI WinMain(HINSTANCE inst, HINSTANCE prev, LPSTR cmd, int show) {
    WNDCLASSA wc;
    HWND hwnd;
    D3DPRESENT_PARAMETERS pp;
    MSG msg;
    (void)prev;
    (void)cmd;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = wndproc;
    wc.hInstance = inst;
    wc.lpszClassName = "NxwD3D9";
    RegisterClassA(&wc);
    hwnd = CreateWindowExA(0, "NxwD3D9", "NXW D3D9", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        80, 60, 640, 400, NULL, NULL, inst, NULL);
    ShowWindow(hwnd, show);

    g_d3d = Direct3DCreate9(D3D_SDK_VERSION);
    if (!g_d3d) return 1;
    ZeroMemory(&pp, sizeof(pp));
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.BackBufferFormat = D3DFMT_UNKNOWN;
    pp.BackBufferWidth = 640;
    pp.BackBufferHeight = 400;
    if (FAILED(g_d3d->lpVtbl->CreateDevice(g_d3d, 0, D3DDEVTYPE_HAL, hwnd,
            D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &g_dev)))
        return 2;
    draw();

    while (GetMessageA(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageA(&msg);
    }
    return (int)msg.wParam;
}
