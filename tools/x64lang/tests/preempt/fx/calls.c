/* Call-heavy: fib(32) is ~7M guest calls, so every lifted function entry gets
 * charged the preemption check. */
typedef unsigned long u64;
volatile u64 sink;
static inline long sys3(long nr, long a, long b, long c)
{
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(nr), "D"(a), "S"(b), "d"(c)
                     : "rcx", "r11", "memory");
    return r;
}
__attribute__((noinline)) u64 fib(u64 n)
{
    if (n < 2)
        return n;
    return fib(n - 1) + fib(n - 2);
}
void _start(void)
{
    sink = fib(32);
    sys3(231, 0, 0, 0);
    for (;;)
        ;
}
