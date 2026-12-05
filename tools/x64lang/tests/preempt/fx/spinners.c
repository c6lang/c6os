/* Two CPU-bound guest tasks that make no syscall in their loops. If
 * preemption works they interleave; the switch trace shows the points. */
typedef unsigned long u64;
#define LIM 4000000ul
volatile u64 countA, countB;
void spinA(void)
{
    while (countA < LIM)
        countA = countA + 1;
}
void spinB(void)
{
    while (countB < LIM)
        countB = countB + 1;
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
    spinA();
    while (countB < LIM)
        ;                        /* task 0 waits for task 1 in guest code */
    sys3(231, countB == LIM ? 0 : 1, 0, 0);
    for (;;)
        ;
}
