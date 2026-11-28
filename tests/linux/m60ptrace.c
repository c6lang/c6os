/* M60 验收：ptrace（Chrome crashpad 在 guest 里 attach 取栈所需的最小集合）
 *
 * 为什么是这些用例：crashpad 的 tracer 是**被调试进程的子进程**
 * （chrome_crashpad_handler 由 chrome fork 出来），attach 之后用
 *
 *   wait4(pid, &st, __WALL, 0)     // 注意 __WALL，不带 WUNTRACED
 *   ptrace(PTRACE_GETREGS, pid, 0, &user_regs_struct)
 *   ptrace(PTRACE_PEEKDATA/PEEKTEXT, pid, addr, 0)
 *   ptrace(PTRACE_CONT/DETACH, pid, 0, 0)
 *
 * 取崩溃线程的 RIP/RSP 和栈内存。所以这里覆盖：
 *   1) TRACEME + raise(SIGSTOP) → wait4(__WALL) 看到 WIFSTOPPED/WSTOPSIG
 *   2) 致命信号（SIGSEGV）先变成 signal-delivery-stop，CONT 时 sig=0 吞掉
 *   3) ATTACH 一个阻塞在 read 上的进程 → stop → GETREGS → DETACH 后继续
 *   4) 调试者不是父进程（兄弟进程）时也能 wait4 到 stop
 *
 * 输出约定与其它 M* 用例一致：^PASS: m60ptrace / ^FAIL: m60ptrace */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <sys/ptrace.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <sys/user.h>
#include <time.h>
#include <unistd.h>

#ifndef __WALL
#define __WALL 0x40000000
#endif

static int fails;
static int checks;
static int report[2];                  /* 子进程 → 父进程的同步管道 */

#define CHECK(x) do { checks++; if (!(x)) { \
    char b[160]; int n = __builtin_snprintf(b, sizeof b, \
        "FAIL: %s (line %d, errno=%d)\n", #x, __LINE__, errno); \
    (void)!write(2, b, n); fails++; } } while (0)

static void kid_byte(int fd, char c)
{
    (void)!write(fd, &c, 1);
}

static char parent_byte(void)
{
    char c = 0;

    (void)!read(report[0], &c, 1);
    return c;
}

/* 父进程知道这个函数的地址；fork 之后子进程是同一份映像（COW），
 * 于是 PEEKTEXT 能把这段真代码读出来做逐字节比对。 */
static long __attribute__((noinline)) marker_fn(long x)
{
    volatile long a = x + 1;

    return a * 3;
}

/* 1) TRACEME + raise(SIGSTOP) */
static void scenario_traceme(void)
{
    struct user_regs_struct regs;
    unsigned long word = 0;
    int st = 0;
    pid_t kid;
    char c;

    kid = fork();
    if (kid == 0) {
        close(report[0]);
        if (ptrace(PTRACE_TRACEME, 0, 0, 0) != 0) {
            _exit(11);
        }
        raise(SIGSTOP);                /* tracer 应看到 WSTOPSIG == SIGSTOP */
        kid_byte(report[1], 'A');      /* 只有 CONT 之后才会写出来 */
        _exit(0);
    }
    CHECK(kid > 0);
    errno = 0;
    CHECK(wait4(kid, &st, __WALL, 0) == kid);
    CHECK(WIFSTOPPED(st));
    CHECK(WSTOPSIG(st) == SIGSTOP);
    errno = 0;
    CHECK(ptrace(PTRACE_GETREGS, kid, 0, &regs) == 0);
    CHECK(regs.rip != 0);
    CHECK(regs.rsp != 0);
    /* PEEKTEXT：代码段 */
    errno = 0;
    word = (unsigned long)ptrace(PTRACE_PEEKTEXT, kid, (void *)&marker_fn, 0);
    CHECK(errno == 0);
    CHECK(word == *(const unsigned long *)(const void *)&marker_fn);
    /* PEEKDATA：栈 */
    errno = 0;
    (void)ptrace(PTRACE_PEEKDATA, kid, (void *)regs.rsp, 0);
    CHECK(errno == 0);
    CHECK(ptrace(PTRACE_CONT, kid, 0, 0) == 0);
    c = parent_byte();
    CHECK(c == 'A');
    CHECK(wait4(kid, &st, 0, 0) == kid);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

/* 2) 致命信号 → signal-delivery-stop；CONT(sig=0) 吞掉信号继续跑。
 *    这是 crashpad 取崩溃现场的那条路。 */
static void scenario_fatal_stop(void)
{
    struct user_regs_struct regs;
    int st = 0;
    pid_t kid;
    char c;

    kid = fork();
    if (kid == 0) {
        close(report[0]);
        if (ptrace(PTRACE_TRACEME, 0, 0, 0) != 0) {
            _exit(12);
        }
        kill(getpid(), SIGSEGV);       /* 默认动作是终止进程 */
        kid_byte(report[1], 'B');      /* 走到这里 = 信号被 tracer 吞掉了 */
        _exit(0);
    }
    CHECK(kid > 0);
    errno = 0;
    CHECK(wait4(kid, &st, __WALL, 0) == kid);
    CHECK(WIFSTOPPED(st));
    CHECK(WSTOPSIG(st) == SIGSEGV);
    errno = 0;
    CHECK(ptrace(PTRACE_GETREGS, kid, 0, &regs) == 0);
    CHECK(regs.rip >= 0x400000ul && regs.rip < 0x1000000ul);
    CHECK(regs.rsp != 0);
    errno = 0;
    (void)ptrace(PTRACE_PEEKDATA, kid, (void *)regs.rsp, 0);
    CHECK(errno == 0);
    CHECK(ptrace(PTRACE_CONT, kid, 0, 0) == 0);
    c = parent_byte();
    CHECK(c == 'B');
    CHECK(wait4(kid, &st, 0, 0) == kid);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

/* 3) ATTACH 一个阻塞在 read() 上的进程 → stop → GETREGS → DETACH 后继续 */
static void scenario_attach(void)
{
    struct user_regs_struct regs;
    struct timespec ts;
    int pfd[2];
    int st = 0;
    pid_t kid;
    char c;

    if (pipe(pfd) != 0) {
        return;
    }
    kid = fork();
    if (kid == 0) {
        char b = 0;

        close(pfd[1]);
        close(report[0]);
        kid_byte(report[1], 'r');      /* 马上要进 read 了 */
        (void)!read(pfd[0], &b, 1);    /* 阻塞点：调试点 */
        kid_byte(report[1], b);
        _exit(0);
    }
    close(pfd[0]);
    CHECK(kid > 0);
    CHECK(parent_byte() == 'r');
    /* 让它有机会真正进到 read 的阻塞里（协作调度：父进程必须让出） */
    ts.tv_sec = 0;
    ts.tv_nsec = 20000000L;
    (void)nanosleep(&ts, 0);
    errno = 0;
    CHECK(ptrace(PTRACE_ATTACH, kid, 0, 0) == 0);
    errno = 0;
    CHECK(wait4(kid, &st, __WALL, 0) == kid);
    CHECK(WIFSTOPPED(st));
    CHECK(WSTOPSIG(st) == SIGSTOP);
    errno = 0;
    CHECK(ptrace(PTRACE_GETREGS, kid, 0, &regs) == 0);
    CHECK(regs.rip != 0);
    CHECK(regs.rsp != 0);
    CHECK(ptrace(PTRACE_DETACH, kid, 0, 0) == 0);
    kid_byte(pfd[1], 'D');
    c = parent_byte();
    CHECK(c == 'D');
    CHECK(wait4(kid, &st, 0, 0) == kid);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    close(pfd[1]);
}

/* 4) 调试者不是父进程：兄弟进程 attach + wait4(__WALL)。
 *    crashpad 的 handler 就是被调试进程的子进程，wait 关系不能只看 ppid。 */
static void scenario_sibling_tracer(void)
{
    struct timespec ts;
    int pfd[2];
    int rfd[2];
    int st = 0;
    pid_t x;
    pid_t y;
    char c;

    if (pipe(pfd) != 0 || pipe(rfd) != 0) {
        return;
    }
    x = fork();
    if (x == 0) {
        char b = 0;

        close(pfd[1]);
        close(rfd[0]);
        close(rfd[1]);
        close(report[0]);
        kid_byte(report[1], 'x');
        (void)!read(pfd[0], &b, 1);
        kid_byte(report[1], b);
        _exit(0);
    }
    CHECK(x > 0);
    CHECK(parent_byte() == 'x');
    ts.tv_sec = 0;
    ts.tv_nsec = 20000000L;
    (void)nanosleep(&ts, 0);

    y = fork();
    if (y == 0) {
        struct user_regs_struct regs;
        int st2 = 0;
        char b = 'Y';

        close(pfd[0]);
        close(pfd[1]);
        close(report[0]);
        if (ptrace(PTRACE_ATTACH, x, 0, 0) != 0) {
            _exit(21);
        }
        if (wait4(x, &st2, __WALL, 0) != x) {
            _exit(22);
        }
        if (!WIFSTOPPED(st2) || WSTOPSIG(st2) != SIGSTOP) {
            _exit(23);
        }
        if (ptrace(PTRACE_GETREGS, x, 0, &regs) != 0 || regs.rip == 0) {
            _exit(24);
        }
        if (ptrace(PTRACE_DETACH, x, 0, 0) != 0) {
            _exit(25);
        }
        (void)!write(rfd[1], &b, 1);
        _exit(0);
    }
    close(rfd[1]);
    CHECK(y > 0);
    {
        char b = 0;

        (void)!read(rfd[0], &b, 1);
        CHECK(b == 'Y');
    }
    CHECK(wait4(y, &st, 0, 0) == y);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    close(rfd[0]);
    kid_byte(pfd[1], 'S');             /* 放被调试者继续 */
    c = parent_byte();
    CHECK(c == 'S');
    CHECK(wait4(x, &st, 0, 0) == x);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    close(pfd[1]);
}

int main(void)
{
    if (pipe(report) != 0) {
        return 90;
    }
    scenario_traceme();
    scenario_fatal_stop();
    scenario_attach();
    scenario_sibling_tracer();

    if (fails == 0) {
        char b[96];
        int n = __builtin_snprintf(b, sizeof b,
                                   "PASS: m60ptrace (%d/%d checks)\n", checks, checks);
        (void)!write(1, b, (unsigned long)n);
        return 0;
    }
    {
        char b[96];
        int n = __builtin_snprintf(b, sizeof b,
                                   "FAIL: m60ptrace (%d/%d)\n", fails, checks);
        (void)!write(2, b, (unsigned long)n);
    }
    return 1;
}
