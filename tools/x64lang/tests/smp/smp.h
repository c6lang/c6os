/* SPDX-License-Identifier: MIT */
/* smp.h -- raw-syscall helpers for the M1 thread tests.
 *
 * No libc: every number is the x86-64 Linux number the runtime implements, and
 * every call is the bare `syscall` instruction.  The tests are therefore
 * deterministic -- no allocator, no stdio buffering, no compiler-inserted
 * library calls -- which is what lets them assert an exact interleaving.
 */
#ifndef SMP_H
#define SMP_H

typedef unsigned long u64;
typedef long i64;
typedef unsigned int u32;
typedef unsigned char u8;

/* Linux numbers used here. */
#define NR_READ 0
#define NR_WRITE 1
#define NR_CLOSE 3
#define NR_PIPE2 293
#define NR_RDTSC 0 /* not a syscall: see rdns() */
#define NR_GETPID 39
#define NR_CLONE 56
#define NR_EXIT 60
#define NR_EXIT_GROUP 231
#define NR_GETTID 186
#define NR_SET_TID_ADDRESS 218
#define NR_FUTEX 202
#define NR_NANOSLEEP 35
#define NR_SCHED_YIELD 24
#define NR_SCHED_GETAFFINITY 204
#define NR_SCHED_SETAFFINITY 203
#define NR_GETCPU 309
#define NR_SET_ROBUST_LIST 273
#define NR_GET_ROBUST_LIST 274
#define NR_TGKILL 234
#define NR_TKILL 200
#define NR_RT_SIGACTION 13
#define NR_RT_SIGPROCMASK 14
#define NR_CLOCK_GETTIME 228

#define FUTEX_WAIT 0
#define FUTEX_WAKE 1
#define FUTEX_WAIT_BITSET 9
#define FUTEX_WAKE_BITSET 10
#define FUTEX_PRIVATE_FLAG 128
#define FUTEX_CLOCK_REALTIME 256
#define FUTEX_BITSET_MATCH_ANY 0xffffffffUL

#define CLONE_VM 0x00000100UL
#define CLONE_FS 0x00000200UL
#define CLONE_FILES 0x00000400UL
#define CLONE_SIGHAND 0x00000800UL
#define CLONE_THREAD 0x00010000UL
#define CLONE_SYSVSEM 0x00040000UL
#define CLONE_SETTLS 0x00080000UL
#define CLONE_PARENT_SETTID 0x00100000UL
#define CLONE_CHILD_CLEARTID 0x00200000UL
#define CLONE_CHILD_SETTID 0x01000000UL

/* The kernel enters a static ELF with %rsp 16-byte aligned, while the C ABI for
 * a function body assumes the call shape (%rsp = 8 mod 16).  A -nostdlib guest
 * has no crt1.o to realign, so the entry does it -- the same attribute the
 * runtime puts on its own x86-64 entry points.  Without it a compiler-generated
 * aligned SSE spill traps ("misaligned SSE memory operand"). */
#define ENTRY __attribute__((force_align_arg_pointer))

static inline long sys6(long nr, long a, long b, long c, long d, long e, long f)
{
    register long r10 __asm__("r10") = d;
    register long r8 __asm__("r8") = e;
    register long r9 __asm__("r9") = f;
    long ret;
    __asm__ volatile("syscall"
                     : "=a"(ret)
                     : "a"(nr), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8),
                       "r"(r9)
                     : "rcx", "r11", "memory");
    return ret;
}

static inline long sys_exit(long code) { return sys6(NR_EXIT, code, 0, 0, 0, 0, 0); }
static inline long sys_exit_group(long code) { return sys6(NR_EXIT_GROUP, code, 0, 0, 0, 0, 0); }
static inline long sys_write(long fd, const void *p, unsigned long n) { return sys6(NR_WRITE, fd, (long)p, (long)n, 0, 0, 0); }
static inline long sys_read(long fd, void *p, unsigned long n) { return sys6(NR_READ, fd, (long)p, (long)n, 0, 0, 0); }
static inline long sys_close(int fd) { return sys6(NR_CLOSE, fd, 0, 0, 0, 0, 0); }
static inline long sys_pipe2(int *fds, long flags) { return sys6(NR_PIPE2, (long)fds, flags, 0, 0, 0, 0); }
static inline long sys_getpid(void) { return sys6(NR_GETPID, 0, 0, 0, 0, 0, 0); }
static inline long sys_gettid(void) { return sys6(NR_GETTID, 0, 0, 0, 0, 0, 0); }
static inline long sys_set_tid_address(const volatile void *p) { return sys6(NR_SET_TID_ADDRESS, (long)(const void *)p, 0, 0, 0, 0, 0); }
static inline long sys_sched_yield(void) { return sys6(NR_SCHED_YIELD, 0, 0, 0, 0, 0, 0); }
static inline long sys_nanosleep(const long *ts) { return sys6(NR_NANOSLEEP, (long)ts, 0, 0, 0, 0, 0); }
static inline long sys_futex(int *uaddr, long op, long val, const void *timeout,
                             int *uaddr2, long val3)
{
    return sys6(NR_FUTEX, (long)uaddr, op, val, (long)timeout, (long)uaddr2,
                val3);
}
static inline long sys_getaffinity(int pid, long len, void *mask) { return sys6(NR_SCHED_GETAFFINITY, pid, len, (long)mask, 0, 0, 0); }
static inline long sys_setaffinity(int pid, long len, const void *mask) { return sys6(NR_SCHED_SETAFFINITY, pid, len, (long)mask, 0, 0, 0); }
static inline long sys_set_robust_list(const volatile void *head, long len) { return sys6(NR_SET_ROBUST_LIST, (long)(const void *)head, len, 0, 0, 0, 0); }
static inline long sys_getcpu(int *cpu, int *node) { return sys6(NR_GETCPU, (long)cpu, (long)node, 0, 0, 0, 0); }
static inline long sys_get_robust_list(int pid, void **head, long *len) { return sys6(NR_GET_ROBUST_LIST, pid, (long)head, (long)len, 0, 0, 0); }
static inline long sys_tgkill(int tgid, int tid, int sig) { return sys6(NR_TGKILL, tgid, tid, sig, 0, 0, 0); }
static inline long sys_tkill(int tid, int sig) { return sys6(NR_TKILL, tid, sig, 0, 0, 0, 0); }
static inline long sys_rt_sigaction(int sig, const void *act, void *old, long sz) { return sys6(NR_RT_SIGACTION, sig, (long)act, (long)old, sz, 0, 0); }
static inline long sys_rt_sigprocmask(int how, const void *set, void *old, long sz) { return sys6(NR_RT_SIGPROCMASK, how, (long)set, (long)old, sz, 0, 0); }

/* The runtime's monotonic nanosecond counter (docs/semantics.md 2.14). */
static inline u64 rdns(void)
{
    unsigned int lo, hi;
    __asm__ volatile("rdtsc" : "=a"(lo), "=d"(hi));
    return ((u64)hi << 32) | lo;
}

/* clone(): the child continues on `stack` with %rax = 0, calls fn(arg) and
 * exits with its return value.  `word` receives the tid in the parent's
 * context (CLONE_PARENT_SETTID) and is zeroed + futex-woken when the thread
 * exits (CLONE_CHILD_CLEARTID); `setword`, when non-NULL, is the
 * CLONE_CHILD_SETTID target the runtime fills in before the child's first
 * instruction (Linux fills it on the child's first schedule). */
long clone_asm(unsigned long flags, void *stack, int *ptid, int *ctid,
               long (*fn)(void *), void *arg);

/* `ptid` gets the tid in the parent's context, `ctid` in the child's, and
 * `ctid` is zeroed + futex-woken at exit. */
static inline long clone_thread2(unsigned long flags, void *stack, int *ptid,
                                 int *ctid, long (*fn)(void *), void *arg)
{
    unsigned long f = flags | CLONE_VM | CLONE_THREAD | CLONE_SIGHAND |
                      CLONE_PARENT_SETTID | CLONE_CHILD_SETTID |
                      CLONE_CHILD_CLEARTID;

    return clone_asm(f, stack, ptid, ctid, fn, arg);
}

#define clone_thread(stack, word, fn, arg)                                     \
    clone_thread2(0, (stack), (word), (word), (fn), (arg))

static unsigned long slen(const char *s)
{
    unsigned long n = 0;
    while (s[n])
        n++;
    return n;
}

static void print(const char *s) { sys_write(1, s, slen(s)); }

static void print_num(long v)
{
    char b[24];
    int i = 23;
    unsigned long u = v < 0 ? (unsigned long)(-v) : (unsigned long)v;
    b[i] = 0;
    if (u == 0)
        b[--i] = '0';
    while (u) {
        b[--i] = (char)('0' + (u % 10));
        u /= 10;
    }
    if (v < 0)
        b[--i] = '-';
    sys_write(1, b + i, slen(b + i));
}

#define CHECK(cond, msg)                                                       \
    do {                                                                       \
        if (cond) {                                                            \
            print("ok ");                                                      \
            print(msg);                                                        \
            print("\n");                                                       \
        } else {                                                               \
            print("FAIL ");                                                    \
            print(msg);                                                        \
            print("\n");                                                       \
            fails++;                                                           \
        }                                                                      \
    } while (0)

#define CHECK_EQ(a, b, msg)                                                    \
    do {                                                                       \
        long _a = (long)(a), _b = (long)(b);                                    \
        if (_a == _b) {                                                        \
            print("ok ");                                                      \
            print(msg);                                                        \
            print("\n");                                                       \
        } else {                                                               \
            print("FAIL ");                                                    \
            print(msg);                                                        \
            print(" got=");                                                    \
            print_num(_a);                                                     \
            print(" want=");                                                   \
            print_num(_b);                                                     \
            print("\n");                                                       \
            fails++;                                                           \
        }                                                                      \
    } while (0)

/* Join a thread through its clear-tid word: the runtime zeroes it at exit and
 * wakes this futex, so the loop is the classic pthread_join wait. */
static void join_thread(volatile int *tidword)
{
    for (;;) {
        int v = *tidword;
        if (v == 0)
            return;
        sys_futex((int *)tidword, FUTEX_WAIT, v, 0, 0, 0);
    }
}

#endif
