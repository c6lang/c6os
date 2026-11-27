/* tests/tfutex.c —— futex 语义对照（Chrome 依赖它做线程池/消息管道同步）
 *
 * 内核里的 lx_futex 目前只有 WAIT/WAKE 两个命令，而且 **完全忽略超时参数**
 * （`(void)utime;`）。结果：
 *   1) 带超时的 FUTEX_WAIT 要么永远阻塞（等不到 wake 就死等），
 *   2) 要么立刻返回，调用方把它当成"被唤醒"从而变成 clock_gettime 忙轮询，
 *      单核上直接把该连接的工作线程饿死（Chrome single-process 的
 *      ChildThreadImpl::EnsureConnected() 15 秒超时就是这么来的）。
 *
 * 本测试用 Linux 的语义逐条断言：
 *   case 1  raw FUTEX_WAIT + 200ms 相对超时，值匹配 → 约 200ms 后 ETIMEDOUT
 *   case 2  raw FUTEX_WAIT 值不匹配（uaddr=1, val=0）→ 立刻 EAGAIN
 *   case 3  raw FUTEX_WAIT 2s 超时 + 另一线程 100ms 后 FUTEX_WAKE → 返回 0，耗时 ~100ms
 *   case 4  pthread_cond_timedwait 200ms（glibc 走 FUTEX_WAIT_BITSET|CLOCK_REALTIME）→ ETIMEDOUT
 *   case 5  pthread_cond_timedwait 被另一线程 signal → 0
 *
 * 输出 `tfutex: caseN=ok/FAIL ...`，最后 `tfutex: done bad=<n>`，退出码 = bad。 */
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifndef SYS_futex
#define SYS_futex 202
#endif
#define FUTEX_WAIT 0
#define FUTEX_WAKE 1

static volatile int g_bad;

static long long now_ms(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000ll + (long long)(ts.tv_nsec / 1000000L);
}

static int futex_wait_ts(int *uaddr, int val, int ms)
{
    struct timespec ts;

    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    return (int)syscall(SYS_futex, uaddr, FUTEX_WAIT, val, &ts, (void *)0, 0);
}

static void report(const char *name, int ok, const char *detail)
{
    if (ok == 0) {
        g_bad++;
    }
    printf("tfutex: %s=%s %s\n", name, (ok != 0) ? "ok" : "FAIL", detail);
    fflush(stdout);
}

/* ---- case 1：超时必须真的等 ~200ms 再 ETIMEDOUT ---- */
static void case1(void)
{
    int f = 0;
    long long t0;
    long long dt;
    int rc;
    int e;
    char buf[96];

    t0 = now_ms();
    rc = futex_wait_ts(&f, 0, 200);
    e = errno;
    dt = now_ms() - t0;
    snprintf(buf, sizeof(buf), "rc=%d errno=%d dt=%lldms", rc, e, dt);
    report("case1", (rc == -1 && e == ETIMEDOUT && dt >= 180ll && dt <= 400ll) ? 1 : 0, buf);
}

/* ---- case 2：值不匹配立刻 EAGAIN ---- */
static void case2(void)
{
    int f = 1;
    long long t0;
    long long dt;
    int rc;
    int e;
    char buf[96];

    t0 = now_ms();
    rc = futex_wait_ts(&f, 0, 200);
    e = errno;
    dt = now_ms() - t0;
    snprintf(buf, sizeof(buf), "rc=%d errno=%d dt=%lldms", rc, e, dt);
    report("case2", (rc == -1 && (e == EAGAIN || e == EWOULDBLOCK) && dt < 100ll) ? 1 : 0, buf);
}

/* ---- case 3：FUTEX_WAKE 必须及时唤醒 ---- */
static volatile int g_f3;
static volatile long long g_t3;

static void *waiter3(void *arg)
{
    (void)arg;
    g_t3 = now_ms();
    {
        int rc = futex_wait_ts((int *)&g_f3, 0, 2000);

        g_t3 = now_ms() - g_t3;
        if (rc != 0) {
            g_t3 = -g_t3;
        }
        if (rc != 0) {
            printf("tfutex: case3 waiter rc=%d errno=%d\n", rc, errno);
            fflush(stdout);
        }
    }
    return (void *)0;
}

static void case3(void)
{
    pthread_t th;
    char buf[96];
    int n;

    g_f3 = 0;
    g_t3 = 0;
    if (pthread_create(&th, (pthread_attr_t *)0, waiter3, (void *)0) != 0) {
        report("case3", 0, "pthread_create failed");
        return;
    }
    usleep(100000);
    g_f3 = 1;
    n = (int)syscall(SYS_futex, &g_f3, FUTEX_WAKE, 1, (void *)0, (void *)0, 0);
    pthread_join(th, (void **)0);
    snprintf(buf, sizeof(buf), "woken=%d dt=%lldms", n, g_t3);
    report("case3", (n == 1 && g_t3 >= 50ll && g_t3 <= 400ll) ? 1 : 0, buf);
}

/* ---- case 4/5：glibc condvar（FUTEX_WAIT_BITSET + CLOCK_REALTIME 绝对时刻） ---- */
static pthread_mutex_t g_m = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_c = PTHREAD_COND_INITIALIZER;

static void case4(void)
{
    struct timespec abs;
    long long t0;
    long long dt;
    int rc;
    char buf[96];

    clock_gettime(CLOCK_REALTIME, &abs);
    abs.tv_nsec += 200000000L;
    if (abs.tv_nsec >= 1000000000L) {
        abs.tv_nsec -= 1000000000L;
        abs.tv_sec += 1;
    }
    t0 = now_ms();
    pthread_mutex_lock(&g_m);
    rc = pthread_cond_timedwait(&g_c, &g_m, &abs);
    pthread_mutex_unlock(&g_m);
    dt = now_ms() - t0;
    snprintf(buf, sizeof(buf), "rc=%d dt=%lldms", rc, dt);
    report("case4", (rc == ETIMEDOUT && dt >= 180ll && dt <= 400ll) ? 1 : 0, buf);
}

static void *signaller5(void *arg)
{
    (void)arg;
    usleep(100000);
    pthread_mutex_lock(&g_m);
    pthread_cond_signal(&g_c);
    pthread_mutex_unlock(&g_m);
    return (void *)0;
}

static void case5(void)
{
    struct timespec abs;
    pthread_t th;
    long long t0;
    long long dt;
    int rc;
    char buf[96];

    clock_gettime(CLOCK_REALTIME, &abs);
    abs.tv_sec += 3;
    t0 = now_ms();
    pthread_mutex_lock(&g_m);
    if (pthread_create(&th, (pthread_attr_t *)0, signaller5, (void *)0) != 0) {
        pthread_mutex_unlock(&g_m);
        report("case5", 0, "pthread_create failed");
        return;
    }
    rc = pthread_cond_timedwait(&g_c, &g_m, &abs);
    pthread_mutex_unlock(&g_m);
    pthread_join(th, (void **)0);
    dt = now_ms() - t0;
    snprintf(buf, sizeof(buf), "rc=%d dt=%lldms", rc, dt);
    report("case5", (rc == 0 && dt >= 50ll && dt <= 400ll) ? 1 : 0, buf);
}

int main(void)
{
    setvbuf(stdout, (char *)0, _IONBF, 0);
    printf("tfutex: start\n");
    case1();
    case2();
    case3();
    case4();
    case5();
    printf("tfutex: done bad=%d\n", g_bad);
    return g_bad;
}
