#include <windows.h>

__attribute__((noreturn))
static void die(void) {
    ExitProcess(0);
}

void __cdecl mainCRTStartup(void) {
    const char msg[] = "Hello from NXW web runtime!\r\n";
    DWORD written = 0;
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    WriteFile(out, msg, sizeof(msg) - 1, &written, NULL);
    die();
}
