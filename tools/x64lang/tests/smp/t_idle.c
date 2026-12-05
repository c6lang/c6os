/* SPDX-License-Identifier: MIT */
/* t_idle.c -- one task, one nanosleep, nothing else runnable: the host must
 * sleep instead of spinning.  The harness reads idle_ns/cpu time from
 * --stats; the guest checks the sleep lasted.
 */
#include "smp.h"

static long ts[2];

ENTRY void _start(void)
{
    int fails = 0;
    u64 t0, t1;

    ts[0] = 0;
    ts[1] = 400000000; /* 400 ms */
    t0 = rdns();
    CHECK_EQ(sys_nanosleep(ts), 0, "nanosleep(35) with nothing else runnable");
    t1 = rdns();
    print("slept_ns=");
    print_num((long)(t1 - t0));
    print("\n");
    CHECK(t1 - t0 >= 400000000UL, "slept at least the requested time");
    CHECK(t1 - t0 < 4000000000UL, "and not much longer");
    print(fails ? "FAIL t_idle\n" : "PASS t_idle\n");
    sys_exit(fails ? 1 : 0);
}
