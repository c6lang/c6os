/* SPDX-License-Identifier: MIT */
/* t_sched.c -- the vCPU/identity surface: gettid, set_tid_address, getcpu,
 * sched_getaffinity/sched_setaffinity and the robust-list head pointer.
 *
 * N is not hard-coded here: the test reports the bit count it sees and the
 * harness checks it against --ncpu, which is how musl's
 * sysconf(_SC_NPROCESSORS_ONLN), nproc and /proc/cpuinfo find the number.
 */
#include "smp.h"

/* No __builtin_popcount: it lowers to `popcnt`, which the lifter refuses.
 * A bit loop keeps the guest inside the instruction set x64lang covers. */
static int pc8(unsigned char b)
{
    int n = 0;

    while (b) {
        n += (int)(b & 1u);
        b = (unsigned char)(b >> 1);
    }
    return n;
}

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;
static volatile int child_tid, child_pid, child_extra;
static volatile long child_bad_len;
static volatile unsigned long head;

static long worker(void *arg)
{
    unsigned char mask[128];
    long i, bits = 0;

    (void)arg;
    child_tid = (int)sys_gettid();
    child_pid = (int)sys_getpid();
    if (sys_getaffinity(0, 128, mask) == 0)
        for (i = 0; i < 128; i++)
            bits += pc8(mask[i]);
    child_extra = (int)bits;
    child_bad_len = sys_getaffinity(0, 4, mask);
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0, fails2 = 0;
    unsigned char mask[128];
    long i, bits = 0;
    unsigned long h = 0;
    long len = 0;
    int cpu = -1, node = -1;
    unsigned char one[8];

    /* Linux returns the size of the mask it copied (newer kernels) or 0 */
    CHECK(sys_getaffinity(0, 128, mask) >= 0, "sched_getaffinity(204)");
    for (i = 0; i < 128; i++)
        bits += pc8(mask[i]);
    print("ncpu=");
    print_num(bits);
    print("\n");
    CHECK(bits >= 1, "at least one vCPU is online");
    CHECK_EQ(sys_getaffinity(0, 4, mask), -22, "a mask smaller than 8 bytes is -EINVAL");

    /* pin to vCPU 1 (only when there is one) and read it back */
    if (bits > 1) {
        for (i = 0; i < 8; i++)
            one[i] = 0;
        one[0] = 2;
        CHECK_EQ(sys_setaffinity(0, 8, one), 0, "sched_setaffinity(203) to vCPU 1");
        for (i = 0; i < 128; i++)
            mask[i] = 0;
        CHECK(sys_getaffinity(0, 128, mask) >= 0, "read the affinity back");
        CHECK_EQ(mask[0], 2, "the affinity stuck");
        for (i = 0; i < 8; i++)
            one[i] = 0;
        CHECK_EQ(sys_setaffinity(0, 8, one), -22, "an empty affinity mask is -EINVAL");
        one[7] = 0x80;
        CHECK_EQ(sys_setaffinity(0, 8, one), -22, "a CPU past the online set is -EINVAL");
        one[7] = 0;
        one[0] = 0xff;
        CHECK_EQ(sys_setaffinity(0, 8, one), 0, "restore the full mask");
    }

    CHECK_EQ(sys_getcpu(&cpu, &node), 0, "getcpu(309)");
    CHECK(cpu >= 0 && cpu < bits, "getcpu reports an online vCPU");
    CHECK_EQ(node, 0, "one NUMA node");

    head = 0x1234;
    CHECK_EQ(sys_set_robust_list(&head, 24), 0, "set_robust_list(273) records the head");
    CHECK_EQ(sys_get_robust_list(0, (void **)&h, &len), 0, "get_robust_list(274)");
    CHECK_EQ(h, (long)&head, "get_robust_list returns the recorded head");
    CHECK_EQ(len, 24, "and the list length");
    CHECK_EQ(sys_set_robust_list(&head, 8), -22, "a bad robust-list length is -EINVAL");
    CHECK_EQ(sys_get_robust_list(9999, (void **)&h, &len), -3, "an unknown tid is -ESRCH");

    tid_word = 0;
    clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word, worker, 0);
    join_thread(&tid_word);
    CHECK_EQ(child_pid, 1, "a thread's getpid is the thread group's");
    CHECK(child_tid != 0 && child_tid != 1, "a thread's gettid is its own");
    CHECK_EQ(child_extra, bits, "the child sees the same CPU set");
    CHECK_EQ(child_bad_len, -22, "the child's bad affinity length is -EINVAL");

    (void)fails2;
    print(fails ? "FAIL t_sched\n" : "PASS t_sched\n");
    sys_exit(fails ? 1 : 0);
}
