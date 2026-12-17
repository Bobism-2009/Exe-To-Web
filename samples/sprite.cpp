/* A small C++ program: a window, a textured sprite, and arrow keys.
 * clang++ -Os -mwindows -fno-exceptions -fno-rtti -o samples/sprite.exe samples/sprite.cpp -ld3d9 -lgdi32
 * exe2nxw --html build/sprite.html --separate samples/sprite.exe
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>

static const int kW = 640;
static const int kH = 400;
static const int kTex = 64;

struct Vert {
    float x, y, z, rhw;
    DWORD color;
    float u, v;
};

class Sprite {
public:
    float x, y, vx, vy;

    Sprite() : x(280.0f), y(160.0f), vx(2.4f), vy(1.7f) {}

    void steer(bool left, bool right, bool up, bool down) {
        if (left) vx -= 0.45f;
        if (right) vx += 0.45f;
        if (up) vy -= 0.45f;
        if (down) vy += 0.45f;
        if (vx > 7.0f) vx = 7.0f;
        if (vx < -7.0f) vx = -7.0f;
        if (vy > 7.0f) vy = 7.0f;
        if (vy < -7.0f) vy = -7.0f;
    }

    void step() {
        x += vx;
        y += vy;
        if (x < 8.0f) { x = 8.0f; vx = -vx; }
        if (y < 8.0f) { y = 8.0f; vy = -vy; }
        if (x > (float)(kW - kTex - 8)) { x = (float)(kW - kTex - 8); vx = -vx; }
        if (y > (float)(kH - kTex - 8)) { y = (float)(kH - kTex - 8); vy = -vy; }
    }
};

class App {
    HWND hwnd;
    IDirect3D9* d3d;
    IDirect3DDevice9* dev;
    IDirect3DTexture9* tex;
    Sprite sprite;

    static LRESULT CALLBACK wndProc(HWND hw, UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_DESTROY) {
            PostQuitMessage(0);
            return 0;
        }
        return DefWindowProcA(hw, msg, wp, lp);
    }

    bool makeTexture() {
        if (FAILED(dev->CreateTexture(kTex, kTex, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, &tex, NULL)))
            return false;
        D3DLOCKED_RECT lr;
        if (FAILED(tex->LockRect(0, &lr, NULL, 0))) return false;
        for (int y = 0; y < kTex; y++) {
            DWORD* row = (DWORD*)((char*)lr.pBits + y * lr.Pitch);
            for (int x = 0; x < kTex; x++) {
                float dx = (float)x - 31.5f;
                float dy = (float)y - 31.5f;
                float d = dx * dx + dy * dy;
                if (d > 30.0f * 30.0f) {
                    row[x] = 0;
                    continue;
                }
                int r = 255, g = 140, b = 32;
                if (d < 11.0f * 11.0f) { r = 255; g = 236; b = 190; }
                row[x] = D3DCOLOR_ARGB(255, r, g, b);
            }
        }
        tex->UnlockRect(0);
        return true;
    }

    void paintQuad(float x, float y) {
        Vert v[6];
        float x1 = x + (float)kTex;
        float y1 = y + (float)kTex;
        DWORD c = D3DCOLOR_XRGB(255, 255, 255);
        Vert quad[4] = {
            { x,  y,  0, 1, c, 0, 0 },
            { x1, y,  0, 1, c, 1, 0 },
            { x,  y1, 0, 1, c, 0, 1 },
            { x1, y1, 0, 1, c, 1, 1 },
        };
        int idx[6] = { 0, 1, 2, 2, 1, 3 };
        for (int i = 0; i < 6; i++) v[i] = quad[idx[i]];
        dev->SetFVF(D3DFVF_XYZRHW | D3DFVF_DIFFUSE | D3DFVF_TEX1);
        dev->SetTexture(0, tex);
        dev->DrawPrimitiveUP(D3DPT_TRIANGLELIST, 2, v, sizeof(Vert));
    }

    void frame() {
        sprite.steer(
            (GetAsyncKeyState(VK_LEFT) & 0x8000) != 0,
            (GetAsyncKeyState(VK_RIGHT) & 0x8000) != 0,
            (GetAsyncKeyState(VK_UP) & 0x8000) != 0,
            (GetAsyncKeyState(VK_DOWN) & 0x8000) != 0);
        sprite.step();
        dev->Clear(0, NULL, D3DCLEAR_TARGET, D3DCOLOR_XRGB(18, 22, 32), 1.0f, 0);
        dev->BeginScene();
        paintQuad(sprite.x, sprite.y);
        dev->EndScene();
        dev->Present(NULL, NULL, NULL, NULL);
    }

public:
    App() : hwnd(NULL), d3d(NULL), dev(NULL), tex(NULL) {}

    int run(HINSTANCE inst, int show) {
        WNDCLASSA wc;
        ZeroMemory(&wc, sizeof(wc));
        wc.lpfnWndProc = wndProc;
        wc.hInstance = inst;
        wc.lpszClassName = "NxwSprite";
        RegisterClassA(&wc);
        hwnd = CreateWindowExA(0, "NxwSprite", "NXW Sprite", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            80, 60, kW, kH, NULL, NULL, inst, NULL);
        ShowWindow(hwnd, show);

        d3d = Direct3DCreate9(D3D_SDK_VERSION);
        if (!d3d) return 1;
        D3DPRESENT_PARAMETERS pp;
        ZeroMemory(&pp, sizeof(pp));
        pp.Windowed = TRUE;
        pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
        pp.BackBufferFormat = D3DFMT_UNKNOWN;
        pp.BackBufferWidth = kW;
        pp.BackBufferHeight = kH;
        if (FAILED(d3d->CreateDevice(0, D3DDEVTYPE_HAL, hwnd,
                D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev)))
            return 2;
        if (!makeTexture()) return 3;

        MSG msg;
        for (;;) {
            while (PeekMessageA(&msg, NULL, 0, 0, PM_REMOVE)) {
                if (msg.message == WM_QUIT) return (int)msg.wParam;
                TranslateMessage(&msg);
                DispatchMessageA(&msg);
            }
            frame();
            Sleep(16);
        }
    }
};

int WINAPI WinMain(HINSTANCE inst, HINSTANCE, LPSTR, int show) {
    App app;
    return app.run(inst, show);
}
