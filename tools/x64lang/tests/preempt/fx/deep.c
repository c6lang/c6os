/* deep.c -- recursion depth vs the per-task return-stack slice.
 *
 * The flat call stack keeps the guest return address in a per-task slice of
 * @x64_retstack (--preempt-retstack N, default 65536 entries). A chain deeper
 * than the slice must fail *honestly*: reason 9 (retstack depth) at the call
 * that would have overwritten the next task's frames, not a corrupted return.
 *
 *   gcc -DDEPTH=60000  -> exits 0        (fits: 60000 < 65536)
 *   gcc -DDEPTH=200000 -> traps reason 9 (200000 > 65536, and the guest stack
 *                                         would not hold it either)
 *
 * The recursion is deliberately not a tail call: `1 + rec(n-1)` keeps every
 * frame alive, so every level is one return-stack entry and one guest frame.
 */
typedef unsigned long u64;

#ifndef DEPTH
#define DEPTH 60000
#endif

volatile u64 sink;

long rec(long n)
{
    if (n == 0)
        return 0;
    return 1 + rec(n - 1);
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
    long d = rec(DEPTH);
    sink = (u64)d;
    /* The exit status is the check: 0 only when the depth came back exact. */
    sys3(231, d == DEPTH ? 0 : 1, 0, 0);
    for (;;)
        ;
}