/* D3DX math, a BMP sprite, a vertex declaration, stencil, and ColorFill.
 * clang++ -Os -o samples/d3dxscene.exe samples/d3dxscene.cpp -ld3dx9 -ld3d9 -lgdi32 -luser32
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>
#include <d3dx9.h>
#include <stdio.h>
#include <math.h>

static const int kW = 640;
static const int kH = 400;

struct Rhw {
    float x, y, z, rhw;
    DWORD color;
};

static LRESULT CALLBACK wndProc(HWND hw, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hw, msg, wp, lp);
}

static int nearf(float a, float b) {
    float d = a - b;
    if (d < 0) d = -d;
    return d < 0.002f;
}

static int pix(IDirect3DSurface9* surf, int x, int y, int r, int g, int b) {
    D3DLOCKED_RECT lr;
    RECT rc = { x, y, x + 1, y + 1 };
    if (FAILED(surf->LockRect(&lr, &rc, D3DLOCK_READONLY))) return 0;
    unsigned char* p = (unsigned char*)lr.pBits;
    int ok = p[2] == r && p[1] == g && p[0] == b;
    surf->UnlockRect();
    return ok;
}

static void rhw_quad(IDirect3DDevice9* dev, float x, float y, float w, float h, DWORD c) {
    Rhw v[6] = {
        { x, y, 0, 1, c },
        { x, y + h, 0, 1, c },
        { x + w, y, 0, 1, c },
        { x + w, y, 0, 1, c },
        { x, y + h, 0, 1, c },
        { x + w, y + h, 0, 1, c },
    };
    dev->SetFVF(D3DFVF_XYZRHW | D3DFVF_DIFFUSE);
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, v, sizeof(Rhw));
}

int main() {
    D3DXMATRIX proj;
    D3DXMatrixPerspectiveFovLH(&proj, 3.14159265f * 0.5f, 640.0f / 400.0f, 1.0f, 100.0f);
    D3DXVECTOR3 ax(1, 0, 0), ay(0, 1, 0), up(0, 3, 0), nrm;
    float dot = D3DXVec3Dot(&ax, &ay);
    D3DXVec3Normalize(&nrm, &up);
    int math_ok = nearf(proj._11, 0.625f) && nearf(dot, 0.0f) && nearf(nrm.x, 0.0f) && nearf(nrm.y, 1.0f) && nearf(nrm.z, 0.0f);

    WNDCLASSA wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = wndProc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "NxwD3dx";
    RegisterClassA(&wc);
    HWND hwnd = CreateWindowExA(0, "NxwD3dx", "NXW D3DX", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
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

    dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_NONE);
    dev->SetRenderState(D3DRS_LIGHTING, FALSE);
    dev->SetRenderState(D3DRS_ZENABLE, TRUE);
    dev->SetRenderState(D3DRS_ZWRITEENABLE, TRUE);
    dev->SetRenderState(D3DRS_ZFUNC, D3DCMP_LESSEQUAL);
    dev->Clear(0, NULL, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL, D3DCOLOR_XRGB(18, 22, 32), 1.0f, 0);
    dev->BeginScene();

    IDirect3DSurface9* bb = NULL;
    if (FAILED(dev->GetBackBuffer(0, 0, D3DBACKBUFFER_TYPE_MONO, &bb))) return 3;
    RECT fill = { 10, 10, 40, 40 };
    dev->ColorFill(bb, &fill, D3DCOLOR_XRGB(200, 30, 30));
    RECT src = { 10, 10, 40, 40 };
    RECT dst = { 10, 50, 40, 80 };
    dev->StretchRect(bb, &src, bb, &dst, D3DTEXF_POINT);

    unsigned char bmp[54 + 16 * 4];
    ZeroMemory(bmp, sizeof(bmp));
    bmp[0] = 'B';
    bmp[1] = 'M';
    *(unsigned*)(bmp + 2) = sizeof(bmp);
    *(unsigned*)(bmp + 10) = 54;
    *(unsigned*)(bmp + 14) = 40;
    *(int*)(bmp + 18) = 4;
    *(int*)(bmp + 22) = 4;
    *(unsigned short*)(bmp + 26) = 1;
    *(unsigned short*)(bmp + 28) = 32;
    for (int i = 0; i < 16; i++) {
        bmp[54 + i * 4 + 0] = 32;
        bmp[54 + i * 4 + 1] = 140;
        bmp[54 + i * 4 + 2] = 255;
        bmp[54 + i * 4 + 3] = 255;
    }
    IDirect3DTexture9* tex = NULL;
    if (FAILED(D3DXCreateTextureFromFileInMemory(dev, bmp, sizeof(bmp), &tex))) return 4;
    ID3DXSprite* sprite = NULL;
    if (FAILED(D3DXCreateSprite(dev, &sprite))) return 5;
    sprite->Begin(D3DXSPRITE_ALPHABLEND);
    D3DXVECTOR3 at(80, 40, 0);
    sprite->Draw(tex, NULL, NULL, &at, 0xffffffff);
    sprite->End();

    D3DVERTEXELEMENT9 decl[] = {
        { 0, 0, D3DDECLTYPE_FLOAT4, D3DDECLMETHOD_DEFAULT, D3DDECLUSAGE_POSITIONT, 0 },
        { 0, 16, D3DDECLTYPE_D3DCOLOR, D3DDECLMETHOD_DEFAULT, D3DDECLUSAGE_COLOR, 0 },
        D3DDECL_END()
    };
    IDirect3DVertexDeclaration9* vd = NULL;
    if (FAILED(dev->CreateVertexDeclaration(decl, &vd))) return 6;
    dev->SetVertexDeclaration(vd);
    Rhw tri[3] = {
        { 200, 40, 0, 1, D3DCOLOR_XRGB(40, 180, 40) },
        { 200, 80, 0, 1, D3DCOLOR_XRGB(40, 180, 40) },
        { 260, 40, 0, 1, D3DCOLOR_XRGB(40, 180, 40) },
    };
    dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 1, tri, sizeof(Rhw));

    dev->SetRenderState(D3DRS_STENCILENABLE, TRUE);
    dev->SetRenderState(D3DRS_STENCILFUNC, D3DCMP_ALWAYS);
    dev->SetRenderState(D3DRS_STENCILPASS, D3DSTENCILOP_REPLACE);
    dev->SetRenderState(D3DRS_STENCILREF, 1);
    dev->SetRenderState(D3DRS_STENCILMASK, 0xff);
    dev->SetRenderState(D3DRS_STENCILWRITEMASK, 0xff);
    rhw_quad(dev, 300, 40, 40, 40, D3DCOLOR_XRGB(18, 22, 32));
    dev->SetRenderState(D3DRS_STENCILFUNC, D3DCMP_EQUAL);
    rhw_quad(dev, 280, 30, 80, 80, D3DCOLOR_XRGB(220, 20, 20));
    dev->SetRenderState(D3DRS_STENCILENABLE, FALSE);

    dev->SetRenderState(D3DRS_COLORWRITEENABLE, D3DCOLORWRITEENABLE_RED);
    rhw_quad(dev, 400, 40, 20, 20, D3DCOLOR_XRGB(255, 0, 0));
    dev->SetRenderState(D3DRS_COLORWRITEENABLE, 0xf);

    dev->EndScene();
    dev->Present(NULL, NULL, NULL, NULL);

    int pixels = pix(bb, 20, 20, 200, 30, 30)
        && pix(bb, 20, 60, 200, 30, 30)
        && pix(bb, 81, 41, 255, 140, 32)
        && pix(bb, 210, 50, 40, 180, 40)
        && pix(bb, 310, 50, 220, 20, 20)
        && pix(bb, 290, 50, 18, 22, 32)
        && pix(bb, 405, 45, 255, 22, 32);
    printf("math %d pixels %d\n", math_ok, pixels);
    return math_ok && pixels ? 0 : 7;
}
