/* SPDX-License-Identifier: MIT */
/* t_clone_basic.c -- clone(CLONE_VM|CLONE_THREAD) creates a task, not a
 * process: shared memory, own stack, own tid, and an exit that does not take
 * the group with it.
 *
 * The interleaving is asserted exactly, not statistically: this guest is
 * cooperative, so the sequence of task switches is a function of the run
 * queues alone (documented in docs/x64lang-smp.md 3).
 */
#include "smp.h"

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int counter;
static volatile int child_tid_word;
static volatile int child_set_word;
static volatile long child_seen_settid;
static volatile long child_own_tid;
static char ev[32];
static volatile int nev;

static void rec(char c)
{
    if (nev < 31)
        ev[nev++] = c;
}

static long child(void *arg)
{
    (void)arg;
    child_own_tid = sys_gettid();
    child_seen_settid = child_set_word; /* CLONE_CHILD_SETTID, filled before this run */
    rec('C');
    counter++;
    sys_sched_yield();
    rec('c');
    counter++;
    sys_sched_yield();
    rec('x');
    counter++;
    return 3; /* the exit status the thread dies with */
}

ENTRY void _start(void)
{
    int fails = 0;
    long pid = sys_getpid();
    long tid = sys_gettid();
    long t;

    CHECK_EQ(pid, 1, "getpid(39) is the thread-group leader");
    CHECK_EQ(tid, pid, "the first task's tid is the group leader's pid");
    CHECK_EQ(sys_set_tid_address(&child_tid_word), 1,
             "set_tid_address(218) returns this task's tid");

    child_tid_word = 0;
    child_set_word = 0;
    t = clone_thread2(0, stacks[0] + sizeof(stacks[0]),
                      (int *)&child_tid_word, (int *)&child_set_word, child, 0);
    CHECK(t > 1, "clone(56) returns the new tid");
    CHECK_EQ(child_tid_word, t,
             "CLONE_PARENT_SETTID wrote the tid before clone returned");
    CHECK_EQ(sys_gettid(), tid, "the parent's tid is unchanged");
    CHECK_EQ(sys_getpid(), pid, "a thread shares the thread group's pid");

    rec('P');
    counter++;
    sys_sched_yield();
    rec('p');
    counter++;
    join_thread(&child_set_word);
    CHECK_EQ(child_set_word, 0, "CLONE_CHILD_CLEARTID cleared the child's word");
    CHECK_EQ(child_tid_word, t, "the parent's word is not the one the child clears");
    CHECK_EQ(counter, 5, "the counter lives in the one shared address space");
    CHECK_EQ(child_own_tid, t, "the child's gettid is the tid clone returned");
    /* checked after the join: with --ncpu 1 the creator keeps running for a
     * while, so the child's first schedule (and with it the store) may only
     * happen later -- which is exactly Linux' contract for this flag. */
    CHECK_EQ(child_seen_settid, t,
             "CLONE_CHILD_SETTID was visible to the child on its first run");
    CHECK_EQ(nev, 5, "five recorded events");
    ev[nev] = 0;
    print("events=");
    print(ev);
    print("\n");
    /* The order is the run queues', not a race: run.sh asserts the exact
     * string -- "C P c p x" with two or more vCPUs (the child is the only
     * runnable task on the other vCPU, so it goes first) and "P C p c x" with
     * --ncpu 1 (the child joins the creator's queue behind it).  That
     * difference is the vCPU count being real, so it is checked outside. */
    CHECK(nev == 5, "five events, in a deterministic order recorded above");

    /* A thread is not a process child: wait4 on a tid is -ECHILD. */
    CHECK_EQ(sys6(61 /* wait4 */, t, 0, 0, 0, 0, 0), -10,
             "wait4(61) on a thread tid is -ECHILD");

    print(fails ? "FAIL t_clone_basic\n" : "PASS t_clone_basic\n");
    sys_exit(fails ? 1 : 0);
}
