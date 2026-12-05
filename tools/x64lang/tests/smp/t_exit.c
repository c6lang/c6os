/* SPDX-License-Identifier: MIT */
/* t_exit.c -- exit(2) ends one thread.  The group (and the main task) keeps
 * running and reaps the thread through its clear-tid word.
 */
#include "smp.h"

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word[2];
static volatile int alive;

static long quick(void *arg)
{
    (void)arg;
    return 7; /* exit(60) with status 7 */
}

static long slower(void *arg)
{
    int i;

    (void)arg;
    for (i = 0; i < 3; i++)
        sys_sched_yield();
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0;

    alive = 1;
    tid_word[0] = 0;
    clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word[0], quick, 0);
    join_thread(&tid_word[0]);
    CHECK_EQ(tid_word[0], 0, "exit(60) cleared the clear-tid word");
    CHECK_EQ(sys_getpid(), 1, "the process is still alive after a thread exit");
    CHECK(alive == 1, "the group's memory is still there");

    /* and the group still works */
    tid_word[1] = 0;
    clone_thread(stacks[1] + sizeof(stacks[1]), (int *)&tid_word[1], slower, 0);
    join_thread(&tid_word[1]);
    CHECK_EQ(tid_word[1], 0, "a second thread ran and exited normally");
    print(fails ? "FAIL t_exit\n" : "PASS t_exit\n");
    sys_exit(fails ? 1 : 0);
}
