/* SPDX-License-Identifier: MIT */
/* t_exit_group.c -- exit_group(2) from a thread ends the whole group.
 *
 * The harness asserts two things: the process exits with status 5, and the
 * marker the main task would print after its yield never appears (the group
 * dies inside the yielding task's switch, before the main task is resumed).
 */
#include "smp.h"

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;

static long killer(void *arg)
{
    (void)arg;
    sys_sched_yield();       /* let the creator reach its own yield */
    sys_exit_group(5);       /* 231: the whole thread group */
    return 0;
}

ENTRY void _start(void)
{
    tid_word = 0;
    clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word, killer, 0);
    sys_sched_yield();       /* the group dies while this task is parked */
    print("NOTREACHED main survived exit_group\n");
    sys_exit(0);
}
