/* SPDX-License-Identifier: MIT */
/* t_mutex.c -- two threads, one futex mutex, 100000 lock/unlock each, and an
 * exact final count.  This is the futex(202) FUTEX_WAIT/FUTEX_WAKE path under
 * contention: every contended lock parks its task and every unlock wakes one.
 */
#include "smp.h"

#define ROUNDS 100000

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int m;               /* 0 free, 1 held */
static volatile unsigned long counter;
static volatile int done[2];
static volatile int tid_word[2];

static void lock(void)
{
    if (__sync_val_compare_and_swap(&m, 0, 1) == 0)
        return;
    while (__sync_lock_test_and_set(&m, 1) != 0)
        sys_futex((int *)&m, FUTEX_WAIT, 1, 0, 0, 0);
}

static void unlock(void)
{
    __sync_lock_release(&m);
    sys_futex((int *)&m, FUTEX_WAKE, 1, 0, 0, 0);
}

static long worker(void *arg)
{
    int id = (int)(long)arg;
    int i;

    for (i = 0; i < ROUNDS; i++) {
        lock();
        counter++;
        unlock();
    }
    done[id] = 1;
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0;
    int i;

    for (i = 0; i < 2; i++) {
        tid_word[i] = 0;
        if (clone_thread(stacks[i] + sizeof(stacks[i]), (int *)&tid_word[i],
                         worker, (void *)(long)i) <= 1) {
            print("FAIL clone\n");
            sys_exit(1);
        }
    }
    for (i = 0; i < 2; i++)
        join_thread(&tid_word[i]);

    CHECK_EQ(counter, 2 * ROUNDS, "shared counter under a futex mutex");
    CHECK_EQ(done[0] + done[1], 2, "both workers ran to completion");
    print(fails ? "FAIL t_mutex\n" : "PASS t_mutex\n");
    sys_exit(fails ? 1 : 0);
}
