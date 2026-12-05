/* SPDX-License-Identifier: MIT */
/* t_pipe.c -- a read on an empty pipe parks the task and the writer's wake
 * resumes it: the fd switch point of docs/x64lang-smp.md 2, with the data
 * arriving only after the reader is already blocked.
 */
#include "smp.h"

static char stacks[2][65536] __attribute__((aligned(64)));
static volatile int tid_word;
static int fds[2];
static volatile int got;
static char rbuf[16];
static volatile int started;

static long reader(void *arg)
{
    long n;

    (void)arg;
    started = 1;
    n = sys_read(fds[0], rbuf, 5);   /* empty pipe: this blocks */
    got = (int)n;
    return 0;
}

ENTRY void _start(void)
{
    int fails = 0;
    long w;

    CHECK_EQ(sys_pipe2(fds, 0), 0, "pipe2(293)");
    tid_word = 0;
    clone_thread(stacks[0] + sizeof(stacks[0]), (int *)&tid_word, reader, 0);
    /* the reader must be parked before the write, or the test proves nothing */
    while (!started)
        sys_sched_yield();
    sys_sched_yield();
    CHECK_EQ(sys_write(fds[1], "hello", 5), 5, "write(1) into the pipe");
    join_thread(&tid_word);
    CHECK_EQ(got, 5, "the parked read returned 5 bytes");
    CHECK(rbuf[0] == 'h' && rbuf[4] == 'o', "the parked read got the data");
    sys_close(fds[1]); /* or the empty pipe is a blocking read */
    w = sys_read(fds[0], rbuf, 4);
    CHECK_EQ(w, 0, "an empty pipe with no writer reads EOF");
    print(fails ? "FAIL t_pipe\n" : "PASS t_pipe\n");
    sys_exit(fails ? 1 : 0);
}
