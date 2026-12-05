/* SPDX-License-Identifier: MIT */
/* t_bench.c -- the M1 numbers, measured in the guest with RDTSC (the runtime
 * backs rdtsc with its monotonic nanosecond counter, docs/semantics.md 2.14):
 *
 *   create_join_ns   clone(CLONE_VM) + the child's exit + the join futex
 *   futex_rtt_ns     one futex wake -> the waiter running -> wake back
 *   switch_ns        one task switch (two yields per round trip)
 *   counter_per_us   shared-counter increments per microsecond, two tasks
 *
 * Every section prints a BENCH line the harness records.
 */
#include "smp.h"

#define N_CREATE 100
#define N_RTT 2000
#define N_YIELD 20000
#define N_COUNT 200000

static char stacks[4][65536] __attribute__((aligned(64)));
static volatile int tid_word[4];
static volatile int ping, pong, pp_n;
static volatile unsigned long counter;

static long nop(void *arg)
{
    (void)arg;
    return 0;
}

static long ponger(void *arg)
{
    int i;
    (void)arg;
    for (i = 1; i <= pp_n; i++) {
        int cur;
        while ((cur = ping) != i)
            sys_futex((int *)&ping, FUTEX_WAIT, cur, 0, 0, 0);
        pong = i;
        sys_futex((int *)&pong, FUTEX_WAKE, 1, 0, 0, 0);
    }
    return 0;
}

static long yielder(void *arg)
{
    int i;
    (void)arg;
    for (i = 0; i < N_YIELD; i++)
        sys_sched_yield();
    return 0;
}

static long counter_worker(void *arg)
{
    int i;
    (void)arg;
    for (i = 0; i < N_COUNT; i++)
        counter++;
    return 0;
}

static void bench(const char *name, unsigned long ns, unsigned long per)
{
    unsigned long v = per ? ns / per : 0;
    print("BENCH ");
    print(name);
    print(" ");
    print_num((long)v);
    print("\n");
}

ENTRY void _start(void)
{
    u64 t0, t1;
    int i, fails = 0;

    /* 1. clone + join */
    t0 = rdns();
    for (i = 0; i < N_CREATE; i++) {
        tid_word[0] = 0;
        clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word[0],
                     nop, 0);
        join_thread(&tid_word[0]);
    }
    t1 = rdns();
    bench("create_join_ns", (unsigned long)(t1 - t0), N_CREATE);

    /* 2. futex round trip */
    pp_n = N_RTT;
    ping = pong = 0;
    tid_word[1] = 0;
    clone_thread(stacks[1] + sizeof(stacks[1]), (int *)&tid_word[1],
                 ponger, 0);
    t0 = rdns();
    for (i = 1; i <= N_RTT; i++) {
        int cur;
        ping = i;
        sys_futex((int *)&ping, FUTEX_WAKE, 1, 0, 0, 0);
        while ((cur = pong) != i)
            sys_futex((int *)&pong, FUTEX_WAIT, cur, 0, 0, 0);
    }
    t1 = rdns();
    bench("futex_rtt_ns", (unsigned long)(t1 - t0), N_RTT);
    join_thread(&tid_word[1]);

    /* 3. switch cost: two tasks ping-ponging through sched_yield */
    tid_word[2] = 0;
    clone_thread(stacks[2] + sizeof(stacks[2]), (int *)&tid_word[2],
                 yielder, 0);
    t0 = rdns();
    for (i = 0; i < N_YIELD; i++)
        sys_sched_yield();
    t1 = rdns();
    bench("switch_ns", (unsigned long)(t1 - t0), 2UL * N_YIELD);
    join_thread(&tid_word[2]);

    /* 4. two tasks hammering one shared counter */
    counter = 0;
    tid_word[3] = 0;
    clone_thread(stacks[3] + sizeof(stacks[3]), (int *)&tid_word[3],
                 counter_worker, 0);
    t0 = rdns();
    counter_worker(0);
    join_thread(&tid_word[3]);
    t1 = rdns();
    bench("counter_per_us", (unsigned long)(2UL * N_COUNT) * 1000UL,
          (unsigned long)(t1 - t0));
    print("counter_total=");
    print_num((long)counter);
    print("\n");
    CHECK_EQ(counter, 2 * N_COUNT, "no increments lost between the tasks");
    print(fails ? "FAIL t_bench\n" : "PASS t_bench\n");
    sys_exit(fails ? 1 : 0);
}
