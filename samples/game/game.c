#include <windows.h>
#include <stdio.h>

typedef const char* (*name_fn)(void);
typedef int (*add_fn)(int, int);

int main(void) {
    HMODULE eng = LoadLibraryA("engine.dll");
    if (!eng) {
        puts("Failed to LoadLibrary engine.dll");
        return 1;
    }

    name_fn name = (name_fn)GetProcAddress(eng, "engine_name");
    add_fn add = (add_fn)GetProcAddress(eng, "engine_add");
    if (!name || !add) {
        puts("Missing exports in engine.dll");
        return 2;
    }

    puts("NXW full-game package demo");
    puts(name());
    if (add(40, 2) == 42) puts("score=42");
    else puts("score=bad");
    puts("Package OK");
    ExitProcess(0);
    return 0;
}
