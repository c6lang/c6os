/* SPDX-License-Identifier: MIT */
/* t_sig.c -- the guest side of the native signal-engine test.
 *
 * No libc: every call is a raw x86-64 Linux syscall, so the lifted program
 * takes exactly the path a real static guest takes. The scenarios run in one
 * process, in order, and end with the terminating default action (the harness
 * asserts exit status 130).
 *
 * Built by run.sh: clang -static -no-pie -> lift with x64lang -> link natively
 * with the patched x64_runtime.c + t_sig_host.c (X64_SIG_ENGINE=1).
 */

typedef unsigned long u64;
typedef long i64;

#define SYS_WRITE           1
#define SYS_RT_SIGACTION   13
#define SYS_RT_SIGPROCMASK 14
#define SYS_RT_SIGRETURN   15
#define SYS_GETPID         39
#define SYS_EXIT_GROUP    231
#define SYS_KILL           62

#define SIGINT  2
#define SIGUSR1 10

#define SIG_BLOCK   0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2

#define SA_SIGINFO  0x00000004UL
#define SA_RESTORER 0x04000000UL
#define SA_RESTART  0x10000000UL

/* struct sigaction, x86-64: handler, flags, restorer, mask. */
struct ksa {
    u64 handler;
    u64 flags;
    u64 restorer;
    u64 mask;
};

static long sc6(long n, long a, long b, long c, long d, long e, long f)
{
    register long r10 __asm__("r10") = d;
    register long r8 __asm__("r8") = e;
    register long r9 __asm__("r9") = f;
    long ret;

    __asm__ volatile ("syscall"
                      : "=a"(ret)
                      : "a"(n), "D"(a), "S"(b), "d"(c),
                        "r"(r10), "r"(r8), "r"(r9)
                      : "rcx", "r11", "memory");
    return ret;
}

#define sc0(n) sc6((n), 0, 0, 0, 0, 0, 0)
#define sc1(n, a) sc6((n), (long)(a), 0, 0, 0, 0, 0)
#define sc2(n, a, b) sc6((n), (long)(a), (long)(b), 0, 0, 0, 0)
#define sc3(n, a, b, c) sc6((n), (long)(a), (long)(b), (long)(c), 0, 0, 0)
#define sc4(n, a, b, c, d) \
    sc6((n), (long)(a), (long)(b), (long)(c), (long)(d), 0, 0)

static long slen(const char *s)
{
    long n = 0;

    while (s[n] != 0)
        n++;
    return n;
}

static void outs(const char *s)
{
    (void)sc3(SYS_WRITE, 1, (long)s, slen(s));
}

static void outnum(long v)
{
    char buf[24];
    int i = 23;
    int neg = 0;

    buf[i] = 0;
    if (v < 0) {
        neg = 1;
        v = -v;
    }
    if (v == 0)
        buf[--i] = '0';
    while (v > 0) {
        buf[--i] = (char)('0' + (v % 10));
        v /= 10;
    }
    if (neg)
        buf[--i] = '-';
    (void)sc3(SYS_WRITE, 1, (long)(buf + i), 23 - i);
}

int g_fail;
int g_hits;
static volatile long g_sig_seen;
static volatile long g_code_seen;
static volatile long g_uc_rip;
static volatile long g_uc_rsp;

static void fail(const char *what)
{
    outs("FAIL ");
    outs(what);
    outs("\n");
    g_fail = 1;
}

/* The restorer a real user-space sigaction installs (glibc's __restore_rt has
 * this shape). In the lifted model the runtime resolves the address to an
 * rt_sigreturn, so the instruction is never executed; it is the marker. */
extern void sig_restorer(void);

/* Naked handler: the entry stack is [%rsp] = pretcode, exactly the kernel's
 * layout, and it clobbers %rbx on purpose to prove the engine restores the
 * interrupted callee-saved register. */
extern void h_clobber(long sig);
/* Naked handler that issues rt_sigreturn itself after popping pretcode. */
extern void h_ret15(void);

static void h_sig(long sig, long *si, long *uc)
{
    g_hits++;
    g_sig_seen = si[0] & 0xffffffff;  /* si_signo */
    g_code_seen = si[1] & 0xffffffff; /* si_code */
    /* uc is the ucontext_t: {uc_flags, uc_link, uc_stack[3], uc_mcontext...},
     * so uc[5] is mcontext.r8 and mcontext.rsp/rip follow 15/16 words in. */
    g_uc_rsp = uc[5 + 15];
    g_uc_rip = uc[5 + 16];
    outs("H(");
    outnum(sig);
    outs(")\n");
}

static void h_plain(long sig)
{
    g_hits++;
    outs("h(");
    outnum(sig);
    outs(")\n");
}

/* rt_sigaction(sig, &act, NULL, 8). */
static long install(long sig, void *fn, u64 flags, void *restorer)
{
    struct ksa act;

    act.handler = (u64)fn;
    act.flags = flags;
    act.restorer = (u64)restorer;
    act.mask = 0;
    return sc4(SYS_RT_SIGACTION, sig, &act, 0, 8);
}

static long do_raise(long sig)
{
    long pid = sc0(SYS_GETPID);

    return sc2(SYS_KILL, pid, sig);
}

/* The same raise, but as one inlined block: the syscall instruction then sits
 * in the *caller's* body, so the explicit-rt_sigreturn scenario runs on a
 * host-entry frame (expected == 0) and the naked handler's `ret` after the
 * restore is a flat return instead of a frame check. */
static __attribute__((always_inline)) inline long inline_raise(long sig)
{
    register long rax __asm__("rax") = SYS_GETPID;
    long pid, ret;

    __asm__ volatile ("syscall" : "+a"(rax) : : "rcx", "r11", "memory");
    pid = rax;
    rax = SYS_KILL;
    __asm__ volatile ("syscall"
                      : "+a"(rax)
                      : "D"(pid), "S"(sig)
                      : "rcx", "r11", "memory");
    ret = rax;
    return ret;
}

static void scenario_ignore(void)
{
    g_hits = 0;
    (void)install(SIGINT, (void *)1 /* SIG_IGN */, 0, 0);
    (void)do_raise(SIGINT);
    if (g_hits != 0)
        fail("ignore");
    outs("IGN-OK\n");
}

static void scenario_handler_restorer(void)
{
    g_hits = 0;
    g_sig_seen = 0;
    g_code_seen = 0;
    g_uc_rip = 0;
    g_uc_rsp = 0;
    (void)install(SIGINT, (void *)h_sig, SA_SIGINFO | SA_RESTORER,
                  (void *)sig_restorer);
    (void)do_raise(SIGINT);
    if (g_hits != 1)
        fail("handler-restorer");
    if (g_sig_seen != SIGINT)
        fail("signo");
    if (g_code_seen != 0x80)
        fail("si_code");
    if (g_uc_rip == 0 || g_uc_rsp == 0)
        fail("ucontext");
    if (g_fail == 0)
        outs("HAND-OK\n");
}

static void scenario_trampoline(void)
{
    /* No SA_RESTORER: the runtime trampoline is the return address. The naked
     * handler clobbers %rbx, so a passing check proves rt_sigreturn put the
     * interrupted callee-saved register back. */
    register long keep __asm__("rbx") = 0x1234;

    g_hits = 0;
    (void)install(SIGINT, (void *)h_clobber, 0, 0);
    (void)do_raise(SIGINT);
    if (g_hits != 1)
        fail("trampoline-hits");
    if (keep != 0x1234) {
        outs("FAIL rbx=");
        outnum(keep);
        outs("\n");
        g_fail = 1;
    } else if (g_fail == 0) {
        outs("TRAMP-OK\n");
    }
}

static void scenario_block(void)
{
    u64 mask = 1UL << (SIGINT - 1);

    g_hits = 0;
    (void)install(SIGINT, (void *)h_plain, 0, 0);
    (void)sc4(SYS_RT_SIGPROCMASK, SIG_BLOCK, &mask, 0, 8);
    (void)do_raise(SIGINT);
    if (g_hits != 0)
        fail("blocked-delivered");
    outs("BLOCK-OK\n");
    /* Unblocking is where the queued SIGINT is delivered. */
    (void)sc4(SYS_RT_SIGPROCMASK, SIG_UNBLOCK, &mask, 0, 8);
    if (g_hits != 1)
        fail("unblock");
    if (g_fail == 0)
        outs("UNBLOCK-OK\n");
}

void _start(void)
{
    outs("start\n");
    scenario_ignore();
    scenario_handler_restorer();
    scenario_trampoline();
    scenario_block();

    /* Explicit rt_sigreturn: the naked handler pops pretcode (so %rsp is
     * &frame->uc, the state a restorer runs in) and issues syscall 15. */
    g_hits = 0;
    (void)install(SIGUSR1, (void *)h_ret15, 0, 0);
    (void)inline_raise(SIGUSR1);
    if (g_hits != 1)
        fail("ret15");
    else if (g_fail == 0)
        outs("RET15-OK\n");

    if (g_fail)
        (void)sc1(SYS_EXIT_GROUP, 1);
    /* The default action terminates with 128 + SIGINT. */
    (void)install(SIGINT, (void *)0 /* SIG_DFL */, 0, 0);
    (void)do_raise(SIGINT);
    outs("FAIL dfl-survived\n");
    (void)sc1(SYS_EXIT_GROUP, 2);
}