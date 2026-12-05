/* SPDX-License-Identifier: MIT */
/* t_preempt.c -- the preemption budget at the syscall boundary.
 *
 * Two tasks run the same *syscall-only* loop (400 000 getpid calls, no yield,
 * no blocking) and record when their loop started and ended.  A voluntary
 * scheduler can only switch at a syscall that blocks or a yield, so without the
 * budget the two loops cannot overlap in time: whichever task is picked first
 * runs its whole loop, exits, and only then does the other one start.  With
 * -DX64_SMP_PREEMPT and a 0.2 ms slice the runtime rotates them every slice, so
 * the intervals overlap.
 *
 * This is the honest version of the caveat in docs/x64lang-smp.md 3: what the
 * budget preempts is a *syscall-heavy* loop.  A loop with no syscall at all
 * still cannot be preempted -- there is no interrupt source.
 */
#include "smp.h"

#ifndef ITERS
#define ITERS 400000L
#endif

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;
static volatile unsigned long main_iters, worker_iters;
static volatile u64 main_t0, main_t1, worker_t0, worker_t1;

static void spin(unsigned long *count, u64 *t0, u64 *t1)
{
    long i;

    *t0 = rdns();
    for (i = 0; i < ITERS; i++) {
        sys_getpid();
        (*count)++;
    }
    *t1 = rdns();
}

static long worker(void *arg)
{
    (void)arg;
    spin((unsigned long *)&worker_iters, (u64 *)&worker_t0, (u64 *)&worker_t1);
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0;
    int overlap;

    tid_word = 0;
    clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word, worker, 0);
    spin((unsigned long *)&main_iters, (u64 *)&main_t0, (u64 *)&main_t1);
    join_thread(&tid_word);

    overlap = (main_t0 < worker_t1) && (worker_t0 < main_t1);
    print("main=[");  print_num((long)main_t0); print(",");
    print_num((long)main_t1); print("] worker=[");
    print_num((long)worker_t0); print(","); print_num((long)worker_t1);
    print("] overlap="); print_num(overlap); print("\n");
    CHECK_EQ(main_iters, ITERS, "the creator finished its loop");
    CHECK_EQ(worker_iters, ITERS, "the worker finished its loop");
#ifdef SMP_EXPECT_PREEMPT
    CHECK(overlap, "the budget interleaved the two loops");
#else
    CHECK(!overlap, "without the budget the loops cannot overlap (documented)");
#endif
    print(fails ? "FAIL t_preempt\n" : "PASS t_preempt\n");
    sys_exit(fails ? 1 : 0);
}
