/* tests/tgroup.c —— 多线程进程组被信号终止后的 wait4 语义
 *
 * 现场（chrome.iso 里 `timeout 90 chromium …` 这一段）：
 *   timeout 向 Chrome 发 SIGTERM，内核逐个线程打印"进程被信号终止 sig=15"
 *   （pid=35..73 一共 38 条，最后是组长 23），然后**父进程永远不再被唤醒**：
 *   `echo chrome-sp-rc=$?` 一行都没打出来，脚本停在那里，整机静默 300 秒。
 *   于是后面的多进程 headless 阶段根本没机会运行。
 *
 * Linux 语义：向线程组发一个致命信号，整组退出，最后退出的那个线程把
 * 进程变成僵尸并唤醒父进程（wait4 立刻返回，WIFSIGNALED 且 WTERMSIG==SIGTERM）。
 *
 * 本测试：
 *   case 1  子进程起 8 个线程（都阻塞在 pause()），父进程 kill(SIGTERM)，
 *           waitpid 必须在 10 秒内返回且 WTERMSIG==SIGTERM；
 *   case 2  同上但用 SIGKILL（再来一遍，排除 SIGTERM 特例）；
 *   case 3  子进程线程都从 futex 阻塞中醒来（Chrome 的线程池就是这种），
 *           同样要在 10 秒内等到。
 *
 * 输出 `tgroup: caseN=ok/FAIL ...`，最后 `tgroup: done bad=<n>`，退出码 = bad。
 * 用例里所有等待都用 alarm 兜底：真的挂住时由 SIGALRM 打断并判 FAIL，
 * 不会把整机上测试卡死。 */
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef SYS_futex
#define SYS_futex 202
#endif
#define FUTEX_WAIT 0

static volatile int g_bad;
static volatile int g_stop;
static volatile int g_futex_word;

static long long now_ms(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000ll + (long long)ts.tv_nsec / 1000000ll;
}

static void on_alarm(int sig)
{
    (void)sig;
    g_stop = 1;
}

static void *park_thread(void *arg)
{
    (void)arg;
    for (;;) {
        pause();
    }
    return (void *)0;
}

static void *futex_thread(void *arg)
{
    (void)arg;
    for (;;) {
        (void)syscall(SYS_futex, &g_futex_word, FUTEX_WAIT, 0, (void *)0,
                      (void *)0, 0);
    }
    return (void *)0;
}

/* 起一个带 8 个线程的子进程；mode=0 用 pause()，1 用 futex 阻塞。 */
static pid_t spawn_group(int mode)
{
    pid_t pid = fork();

    if (pid != 0) {
        return pid;
    }
    {
        pthread_t t[8];
        int i;

        for (i = 0; i < 8; i++) {
            if (pthread_create(&t[i], (pthread_attr_t *)0,
                               (mode == 0) ? park_thread : futex_thread,
                               (void *)0) != 0) {
                _exit(3);
            }
        }
        /* 等线程真的跑起来（父进程靠 sleep 也不可靠，这里让子进程自己等） */
        {
            struct timespec ts = {0, 200 * 1000 * 1000};

            nanosleep(&ts, (struct timespec *)0);
        }
        if (mode == 1) {
            g_futex_word = 1;          /* 让 futex 线程值不匹配也好，随便 */
        }
        for (;;) {
            pause();
        }
    }
}

static int check_group(int mode, int sig, const char *name)
{
    pid_t pid;
    int st = 0;
    pid_t r;
    long long t0;
    long long dt;

    pid = spawn_group(mode);
    if (pid < 0) {
        printf("tgroup: %s fork fail errno=%d\n", name, errno);
        g_bad++;
        return -1;
    }
    {
        struct timespec ts = {0, 400 * 1000 * 1000};

        nanosleep(&ts, (struct timespec *)0);   /* 子进程线程起来 */
    }
    if (kill(pid, sig) != 0) {
        printf("tgroup: %s kill fail errno=%d\n", name, errno);
        g_bad++;
        kill(pid, SIGKILL);
        (void)waitpid(pid, &st, 0);
        return -1;
    }
    t0 = now_ms();
    g_stop = 0;
    alarm(10);
    r = waitpid(pid, &st, 0);
    alarm(0);
    dt = now_ms() - t0;
    if (r != pid) {
        /* 卡住了：这里能走到说明 alarm 把 waitpid 打断了（EINTR） */
        printf("tgroup: %s=FAIL waitpid=%d errno=%d dt=%lldms\n",
               name, (int)r, errno, dt);
        g_bad++;
        /* 尽力收拾现场，避免后面用例全乱 */
        kill(pid, SIGKILL);
        (void)waitpid(pid, &st, WNOHANG);
        return -1;
    }
    if (!WIFSIGNALED(st) || WTERMSIG(st) != sig) {
        printf("tgroup: %s=FAIL status=0x%x dt=%lldms\n", name, st, dt);
        g_bad++;
        return -1;
    }
    printf("tgroup: %s=ok dt=%lldms\n", name, dt);
    return 0;
}

int main(void)
{
    struct sigaction sa;

    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_alarm;
    sa.sa_flags = 0;
    (void)sigaction(SIGALRM, &sa, (struct sigaction *)0);
    (void)signal(SIGCHLD, SIG_DFL);

    printf("tgroup: start\n");
    (void)check_group(0, SIGTERM, "case1-sigterm-pause");
    (void)check_group(1, SIGTERM, "case2-sigterm-futex");
    (void)check_group(0, SIGKILL, "case3-sigkill-pause");
    printf("tgroup: done bad=%d\n", g_bad);
    return g_bad;
}
