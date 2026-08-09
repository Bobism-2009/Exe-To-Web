#include <stdio.h>

#define W 20
#define H 12
#define MAX_LEN 64
#ifndef MAX_TICKS
#define MAX_TICKS 200
#endif

typedef struct { int x; int y; } Point;

static Point snake[MAX_LEN];
static int snake_len = 4;
static int score = 0;
static int food_i = 0;
static int dx = 1;
static int dy = 0;

static const Point food_path[] = {
    {5, 2}, {12, 2}, {16, 4}, {10, 6}, {3, 8}, {14, 9}, {8, 3}, {17, 2},
    {6, 10}, {2, 5}, {15, 5}, {11, 8}, {4, 3}, {18, 8}, {7, 7}, {13, 4}
};
static const int food_count = 16;

static char board[H][W + 1];

static int wrap(int v, int max) {
    if (v < 0) return v + max;
    if (v >= max) return v - max;
    return v;
}

static int hit_tail(int x, int y) {
    int i = 1;
    while (i < snake_len) {
        if (snake[i].x == x && snake[i].y == y) return 1;
        i++;
    }
    return 0;
}

static void next_food(void) {
    food_i++;
    if (food_i >= food_count) food_i = 0;
}

static Point food(void) {
    return food_path[food_i];
}

static void turn_toward_food(void) {
    Point f = food();
    int sx = snake[0].x;
    int sy = snake[0].y;
    int tx = 0;
    int ty = 0;

    if (f.x > sx) tx = 1;
    else if (f.x < sx) tx = -1;
    if (f.y > sy) ty = 1;
    else if (f.y < sy) ty = -1;

    if (tx != -dx || ty != -dy) {
        if (tx != 0 && !hit_tail(wrap(sx + tx, W), sy)) { dx = tx; dy = 0; return; }
        if (ty != 0 && !hit_tail(wrap(sx, sy + ty), H)) { dx = 0; dy = ty; return; }
    }
}

static void step_once(void) {
    turn_toward_food();
    Point n;
    n.x = wrap(snake[0].x + dx, W);
    n.y = wrap(snake[0].y + dy, H);
    if (hit_tail(n.x, n.y)) {
        dx = 1; dy = 0;
        n.x = wrap(snake[0].x + dx, W);
        n.y = snake[0].y;
    }

    {
        int i = snake_len;
        while (i > 0) {
            snake[i] = snake[i - 1];
            i--;
        }
    }
    snake[0] = n;

    {
        Point f = food();
        if (n.x == f.x && n.y == f.y) {
            if (snake_len < MAX_LEN - 1) snake_len++;
            score += 10;
            next_food();
        }
    }
}

static void put_score(int v) {
    if (v >= 100) puts("  score=100+");
    else if (v >= 10) {
        char b[12];
        b[0] = ' '; b[1] = ' '; b[2] = 's'; b[3] = 'c'; b[4] = 'o'; b[5] = 'r'; b[6] = 'e'; b[7] = '=';
        b[8] = (char)('0' + (v / 10));
        b[9] = (char)('0' + (v % 10));
        b[10] = '\n'; b[11] = '\0';
        puts(b);
    } else if (v > 0) {
        char b[11];
        b[0] = ' '; b[1] = ' '; b[2] = 's'; b[3] = 'c'; b[4] = 'o'; b[5] = 'r'; b[6] = 'e'; b[7] = '=';
        b[8] = (char)('0' + v);
        b[9] = '\n'; b[10] = '\0';
        puts(b);
    } else {
        puts("  score=0");
    }
}

static void draw(void) {
    int y = 0;
    Point f = food();
    while (y < H) {
        int x = 0;
        while (x < W) {
            board[y][x] = '.';
            x++;
        }
        board[y][W] = '\0';
        y++;
    }
    board[f.y][f.x] = '*';
    {
        int i = 0;
        while (i < snake_len) {
            board[snake[i].y][snake[i].x] = (i == 0) ? '@' : 'o';
            i++;
        }
    }
    puts("+--------------------+");
    y = 0;
    while (y < H) { puts(board[y]); y++; }
    puts("+--------------------+");
}

int main(void) {
    snake[0].x = W / 2; snake[0].y = H / 2;
    snake[1].x = snake[0].x - 1; snake[1].y = snake[0].y;
    snake[2].x = snake[0].x - 2; snake[2].y = snake[0].y;
    snake[3].x = snake[0].x - 3; snake[3].y = snake[0].y;

    puts("NXW Snake perf game (32-bit console benchmark)");
    puts("Running 200 ticks of wrap-around auto-snake...");

    {
        int t = 1;
        while (t <= MAX_TICKS) {
            step_once();
            t++;
        }
    }

    puts("Final board:");
    draw();
    puts("Benchmark complete.");
    put_score(score);
    puts("  ticks=200");
    {
        char b[20];
        b[0]=' '; b[1]=' '; b[2]='f'; b[3]='i'; b[4]='n'; b[5]='a'; b[6]='l'; b[7]='_';
        b[8]='l'; b[9]='e'; b[10]='n'; b[11]='g'; b[12]='t'; b[13]='h'; b[14]='=';
        if (snake_len >= 10) {
            b[15] = (char)('0' + (snake_len / 10));
            b[16] = (char)('0' + (snake_len % 10));
            b[17] = '\n'; b[18] = '\0';
        } else {
            b[15] = (char)('0' + snake_len);
            b[16] = '\n'; b[17] = '\0';
        }
        puts(b);
    }
    return 0;
}
