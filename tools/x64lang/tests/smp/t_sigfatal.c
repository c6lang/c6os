/* SPDX-License-Identifier: MIT */
/* t_sigfatal.c -- a terminating signal aimed at one thread has the Linux
 * group action: the whole thread group dies with 128+signum.
 *
 * The harness asserts exit status 143 (SIGTERM) and that the main task's
 * post-yield marker never appears.
 */
#include "smp.h"

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;
static volatile int target_tid;
static volatile int ready;

static long worker(void *arg)
{
    (void)arg;
    ready = 1;
    for (;;)
        sys_sched_yield();
    return 0;
}

ENTRY void _start(void)
{
    tid_word = 0;
    target_tid = (int)clone_thread(stacks[0] + sizeof(stacks[0]),
                                   (int *)&tid_word, worker, 0);
    while (!ready)
        sys_sched_yield();
    sys_tgkill(1, target_tid, 15 /* SIGTERM */);
    /* The signal is taken at the target's next syscall boundary; this task
     * keeps yielding until the group dies, so reaching the print is a failure. */
    sys_sched_yield();
    print("NOTREACHED main survived a fatal thread-directed signal\n");
    sys_exit(0);
}
