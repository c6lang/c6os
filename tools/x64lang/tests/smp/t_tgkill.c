/* SPDX-License-Identifier: MIT */
/* t_tgkill.c -- a thread-directed signal runs its handler on that task.
 *
 * The handler records the tid it ran on, so the assertion is not "some handler
 * ran" but "the handler ran on the task tgkill(234) named".
 */
#include "smp.h"

struct ksa {
    unsigned long handler;
    unsigned long flags;
    unsigned long restorer;
    unsigned long mask;
};

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;
static volatile int target_tid;
static volatile long hits;
static volatile int hit_tid;
static volatile int stop;
static volatile int yield_count;

static void handler(int sig)
{
    (void)sig;
    hits = hits + 1;
    hit_tid = (int)sys_gettid();
}

static long worker(void *arg)
{
    (void)arg;
    while (!stop) {
        yield_count++;
        sys_sched_yield();
    }
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0, i;
    struct ksa act;

    act.handler = (unsigned long)handler;
    act.flags = 0;   /* no SA_RESTORER: the runtime supplies the restorer */
    act.restorer = 0;
    act.mask = 0;
    CHECK_EQ(sys_rt_sigaction(10 /* SIGUSR1 */, &act, 0, 8), 0,
             "rt_sigaction(13) for SIGUSR1");

    tid_word = 0;
    target_tid = (int)clone_thread(stacks[0] + sizeof(stacks[0]),
                                   (int *)&tid_word, worker, 0);
    CHECK(target_tid > 1, "cloned the target task");
    while (yield_count < 2)
        sys_sched_yield();

    CHECK_EQ(sys_tgkill(1, target_tid, 10), 0, "tgkill(234) to the target tid");
    for (i = 0; i < 6 && hits == 0; i++)
        sys_sched_yield();

    CHECK_EQ(hits, 1, "exactly one delivery");
    CHECK_EQ(hit_tid, target_tid, "the handler ran on the task tgkill named");
    print("hit_tid=");
    print_num(hit_tid);
    print(" target_tid=");
    print_num(target_tid);
    print("\n");

    CHECK_EQ(sys_tkill(target_tid, 0), 0, "tkill(200) with signal 0 is a probe");
    CHECK_EQ(sys_tgkill(1, 9999, 10), -3, "tgkill to an unknown tid is -ESRCH");
    CHECK_EQ(sys_tgkill(1, target_tid, 65), -22, "tgkill with a bad signal is -EINVAL");

    stop = 1;
    sys_sched_yield();
    join_thread(&tid_word);
    print(fails ? "FAIL t_tgkill\n" : "PASS t_tgkill\n");
    sys_exit(fails ? 1 : 0);
}
