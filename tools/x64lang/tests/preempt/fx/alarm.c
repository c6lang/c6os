/* A CPU-bound guest with no syscall in the loop that must still take a
 * SIGALRM on a real host timer, with the handler running on its own stack. */
typedef unsigned long u64;
volatile u64 sigs, ticks;
#define NEED 5u

static inline long sys4(long nr, long a, long b, long c, long d)
{
    register long r10 __asm__("r10") = d;
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(nr), "D"(a), "S"(b), "d"(c),
                     "r"(r10) : "rcx", "r11", "memory");
    return r;
}
static inline long sys3(long nr, long a, long b, long c)
{
    return sys4(nr, a, b, c, 0);
}
void handler(int s)
{
    (void)s;
    sigs = sigs + 1;
}
__attribute__((naked)) void restorer(void)
{
    __asm__ volatile("mov $15, %eax\n\tsyscall\n\t");
}
struct ksigaction {
    void *h;
    u64 flags;
    void *rest;
    u64 mask;
};
struct itimerval2 {
    u64 isec, iusec, vsec, vusec;
};
void _start(void)
{
    struct ksigaction act;
    struct itimerval2 it;
    act.h = (void *)handler;
    act.flags = 0x04000000ul; /* SA_RESTORER */
    act.rest = (void *)restorer;
    act.mask = 0;
    sys4(13 /* rt_sigaction */, 14 /* SIGALRM */, (long)&act, 0, 8);
    it.isec = 0;
    it.iusec = 2000;
    it.vsec = 0;
    it.vusec = 2000;
    sys3(38 /* setitimer */, 0 /* ITIMER_REAL */, (long)&it, 0);
    while (sigs < NEED)
        ticks = ticks + 1;
    sys3(231, (sigs == NEED && ticks != 0) ? 0 : 1, 0, 0);
    for (;;)
        ;
}
