#include <stdio.h>
#include <stdint.h>

#ifndef ITERS
#define ITERS 5000000
#endif

int main(void) {
    volatile uint64_t acc = 0;
    for (uint64_t i = 0; i < (uint64_t)ITERS; i++) {
        acc += i ^ (i << 1);
    }
    printf("acc=%u\n", (unsigned)(acc & 0xffffffffu));
    return 0;
}
