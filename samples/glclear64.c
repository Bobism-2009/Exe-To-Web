/* Minimal WGL sample: clear the backbuffer to teal and SwapBuffers.
 * Build (MinGW):
 *   clang -target x86_64-w64-mingw32 -Os -mwindows -o samples/glclear64.exe samples/glclear64.c -lopengl32 -lgdi32
 *   ./exe2nxw.exe samples/glclear64.exe samples/glclear64.nxw
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <GL/gl.h>

static HDC g_hdc;
static HGLRC g_rc;
static int g_frames;
/* Precomputed greens so the guest never needs CVTSI2SS / DIVSS. */
static const float g_greens[8] = {
    0.30f, 0.34f, 0.38f, 0.42f, 0.46f, 0.50f, 0.54f, 0.58f
};

static void setupGL(HWND hwnd) {
    PIXELFORMATDESCRIPTOR pfd;
    ZeroMemory(&pfd, sizeof(pfd));
    pfd.nSize = sizeof(pfd);
    pfd.nVersion = 1;
    pfd.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    pfd.iPixelType = PFD_TYPE_RGBA;
    pfd.cColorBits = 32;
    pfd.cDepthBits = 24;

    g_hdc = GetDC(hwnd);
    int pf = ChoosePixelFormat(g_hdc, &pfd);
    SetPixelFormat(g_hdc, pf, &pfd);
    g_rc = wglCreateContext(g_hdc);
    wglMakeCurrent(g_hdc, g_rc);

    RECT rc;
    GetClientRect(hwnd, &rc);
    glViewport(0, 0, rc.right - rc.left, rc.bottom - rc.top);
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_CREATE:
        setupGL(hwnd);
        return 0;
    case WM_PAINT: {
        PAINTSTRUCT ps;
        BeginPaint(hwnd, &ps);
        EndPaint(hwnd, &ps);
        if (g_rc && g_frames < 90) {
            glClearColor(0.05f, g_greens[g_frames & 7], 0.45f, 1.0f);
            glClear(GL_COLOR_BUFFER_BIT);
            SwapBuffers(g_hdc);
            g_frames++;
            InvalidateRect(hwnd, NULL, FALSE);
        } else if (g_frames >= 90) {
            PostQuitMessage(0);
        }
        return 0;
    }
    case WM_SIZE:
        if (g_rc) glViewport(0, 0, LOWORD(lParam), HIWORD(lParam));
        return 0;
    case WM_DESTROY:
        if (g_rc) {
            wglMakeCurrent(NULL, NULL);
            wglDeleteContext(g_rc);
        }
        if (g_hdc) ReleaseDC(hwnd, g_hdc);
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcA(hwnd, msg, wParam, lParam);
}

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR lpCmd, int nShow) {
    (void)hPrev;
    (void)lpCmd;
    WNDCLASSA wc;
    ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.lpszClassName = "NxwGlClear";
    RegisterClassA(&wc);

    HWND hwnd = CreateWindowExA(
        0, "NxwGlClear", "NXW HostGL clear/swap",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        80, 60, 640, 400,
        NULL, NULL, hInst, NULL);
    ShowWindow(hwnd, nShow);

    MSG msg;
    while (GetMessageA(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageA(&msg);
    }
    return (int)msg.wParam;
}
