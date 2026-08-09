#include <windows.h>

static int g_ready = 0;

BOOL WINAPI DllMain(HINSTANCE h, DWORD reason, LPVOID reserved) {
    (void)h;
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) g_ready = 1;
    return TRUE;
}

__declspec(dllexport) const char* engine_name(void) {
    return g_ready ? "NXW Demo Engine" : "not ready";
}

__declspec(dllexport) int engine_add(int a, int b) {
    return a + b;
}

__declspec(dllexport) void engine_banner(void) {
    /* Called from the host EXE via GetProcAddress */
}
