/* Pure numeric loop: 20M iterations, no syscall, no call. The workload the
 * preemption check must not tax. */
typedef unsigned long u64;
volatile u64 sink;
static inline long sys3(long nr, long a, long b, long c)
{
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(nr), "D"(a), "S"(b), "d"(c)
                     : "rcx", "r11", "memory");
    return r;
}
void work(void)
{
    u64 x = 1, i;
    for (i = 0; i < 20000000ul; i++) {
        x = x * 3ul + 1ul;
        x ^= x >> 7;
    }
    sink = x;
}
void _start(void)
{
    work();
    sys3(231, 0, 0, 0);
    for (;;)
        ;
}
