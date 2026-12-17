#include <stdio.h>

static int read_show(const char* path) {
    char buf[64];
    FILE* f = fopen(path, "rb");
    size_t n;
    if (!f) {
        printf("missing %s\n", path);
        return 1;
    }
    n = fread(buf, 1, 63, f);
    buf[n] = 0;
    fclose(f);
    printf("%s: %s\n", path, buf);
    return 0;
}

int main(void) {
    int rc = read_show("hello.txt");
    rc |= read_show("assets/hello.txt");
    rc |= read_show("pack/note.txt");
    rc |= read_show("assets/pack/note.txt");
    return rc;
}
