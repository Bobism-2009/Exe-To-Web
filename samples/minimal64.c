#include <windows.h>

__attribute__((noreturn))
static void die(void) {
    ExitProcess(0);
}

void mainCRTStartup(void) {
    const char msg[] = "Hello from NXW x86-64 runtime!\r\n";
    DWORD written = 0;
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    WriteFile(out, msg, sizeof(msg) - 1, &written, NULL);
    die();
}
