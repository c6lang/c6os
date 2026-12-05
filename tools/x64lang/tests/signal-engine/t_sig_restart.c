/* SPDX-License-Identifier: MIT */
/* t_sig_restart.c -- -EINTR and SA_RESTART, driven by the scripted host in
 * t_sig_host.c (the native reference has no asynchronous signal source, so the
 * host answers the engine's syscall-boundary probe the way the page's adapter
 * answers it for a child blocked in a host read).
 */

typedef unsigned long u64;
typedef long i64;

#define SYS_WRITE           1
#define SYS_READ            0
#define SYS_RT_SIGACTION   13
#define SYS_RT_SIGPROCMASK 14
#define SYS_GETPID         39
#define SYS_EXIT_GROUP    231
#define SYS_KILL           62
#define SYS_PAUSE          34

#define SIGINT  2
#define SIG_BLOCK   0
#define SIG_UNBLOCK 1

#define SA_RESTORER 0x04000000UL
#define SA_RESTART  0x10000000UL

typedef i64 (*handler_fn)(i64);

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

int g_fail;
int g_hits;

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

    buf[i] = 0;
    if (v == 0)
        buf[--i] = '0';
    while (v > 0) {
        buf[--i] = (char)('0' + (v % 10));
        v /= 10;
    }
    (void)sc3(SYS_WRITE, 1, (long)(buf + i), 23 - i);
}

static void h_plain(long sig, long *si, long *uc)
{
    (void)sig;
    (void)si;
    (void)uc;
    g_hits++;
}

static long install(void *fn, u64 flags)
{
    struct ksa act;

    act.handler = (u64)fn;
    act.flags = flags;
    act.restorer = 0;
    act.mask = 0;
    return sc4(SYS_RT_SIGACTION, SIGINT, &act, 0, 8);
}

void _start(void)
{
    char buf[8];
    long r;

    outs("start\n");

    /* 1. A handler without SA_RESTART: the interrupted read returns -EINTR and
     *    is not performed. */
    g_hits = 0;
    (void)install((void *)h_plain, 0);
    r = sc3(SYS_READ, 0, buf, 8);
    if (r != -4) {
        outs("FAIL eintr r=");
        outnum(r);
        outs("\n");
        g_fail = 1;
    } else if (g_hits != 1) {
        outs("FAIL eintr-hits\n");
        g_fail = 1;
    } else {
        outs("EINTR-OK\n");
    }

    /* 2. The same interruption with SA_RESTART: the handler runs and the call
     *    is restarted instead of returning -EINTR. stdin is at EOF, so the
     *    restarted read returns 0. */
    g_hits = 0;
    (void)install((void *)h_plain, SA_RESTART);
    r = sc3(SYS_READ, 0, buf, 8);
    if (r != 0) {
        outs("FAIL restart r=");
        outnum(r);
        outs("\n");
        g_fail = 1;
    } else if (g_hits != 1) {
        outs("FAIL restart-hits\n");
        g_fail = 1;
    } else {
        outs("RESTART-OK\n");
    }

    /* 3. A host call that itself reports -EINTR (pause() in the native
     *    reference does not block and reports the interrupt): the engine
     *    delivers, honours SA_RESTART by retrying, then reports -EINTR when the
     *    retried call is still interrupted. */
    g_hits = 0;
    (void)install((void *)h_plain, SA_RESTART);
    r = sc0(SYS_PAUSE);
    if (r != -4) {
        outs("FAIL pause r=");
        outnum(r);
        outs("\n");
        g_fail = 1;
    } else if (g_hits != 1) {
        outs("FAIL pause-hits\n");
        g_fail = 1;
    } else {
        outs("PAUSE-EINTR-OK\n");
    }

    (void)sc1(SYS_EXIT_GROUP, g_fail ? 1 : 0);
}