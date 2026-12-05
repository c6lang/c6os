/* Byte-exact `rep movsb` across preemption points: the copy checksum must be
 * unchanged when a switch lands in the middle of the string instruction. */
typedef unsigned long u64;
#define N 65536u
#define ROUNDS 6u
static unsigned char src[N];
static unsigned char dst[N];
volatile u64 spin_c;   /* task 1's counter, just to make a second runnable */
volatile u64 sum;
void spinB(void)
{
    while (spin_c < 4000000ul)
        spin_c = spin_c + 1;
}
static inline void mycpy(void *d, const void *s, u64 n)
{
    __asm__ volatile("rep movsb" : "+D"(d), "+S"(s), "+c"(n) : : "memory");
}
static inline long sys3(long nr, long a, long b, long c)
{
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(nr), "D"(a), "S"(b), "d"(c)
                     : "rcx", "r11", "memory");
    return r;
}
void _start(void)
{
    u64 i, k, acc = 0, want = 0;
    for (i = 0; i < N; i++) {
        src[i] = (unsigned char)((i * 7u + 3u) & 0xffu);
        want += src[i];
    }
    want *= ROUNDS;
    for (k = 0; k < ROUNDS; k++) {
        for (i = 0; i < N; i++)
            dst[i] = (unsigned char)0xaa;    /* dirty the destination */
        mycpy(dst, src, N);
        for (i = 0; i < N; i++)
            acc += dst[i];
    }
    sum = acc;
    sys3(231, acc == want ? 0 : 1, 0, 0);
    for (;;)
        ;
}
