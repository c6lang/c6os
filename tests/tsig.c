/* tests/tsig.c —— 信号帧压测：多线程反复被信号打断，检查栈上 canary 与
 * 计数是否完好。用于排查“信号投递/返回帧写坏用户栈”这类内核竞态。
 *
 * 另外分两段对照线程级信号的两条路径：
 *   1) raw tkill 直接打到一个**确认活着**的 worker（主线程先等 50ms）；
 *   2) musl 的 pthread_kill()。
 * 两段的 hits 增量能分开看，内核侧投递和用户态封装谁的问题一目了然。 */
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <pthread.h>
#include <unistd.h>
#include <string.h>
#include <sys/syscall.h>

#define NTH 2
#define NSIG 100
#define CANARY_SZ 64
#define CANARY 0x5a5a5a5a5a5a5a5aULL

static volatile int g_stop_flag;
static volatile unsigned long g_hits[NTH];
static pthread_t g_th[NTH];
static volatile long g_bad;
static volatile int g_tids[NTH];

static void handler(int sig)
{
    (void)sig;
    __sync_fetch_and_add(&g_hits[0], 1);
}

static void *worker(void *arg)
{
    long id = (long)arg;
    volatile unsigned long canary[CANARY_SZ];

    g_tids[id] = (int)syscall(SYS_gettid);
    for (int i = 0; i < CANARY_SZ; i++) {
        canary[i] = CANARY;
    }
    {
        int iter = 0;

        while (iter < 2000 && g_stop_flag == 0) {
            __sync_synchronize();
            for (int i = 0; i < CANARY_SZ; i++) {
                if (canary[i] != CANARY) {
                    __sync_fetch_and_add(&g_bad, 1);
                }
            }
            usleep(1000);
            iter++;
        }
    }
    return NULL;
}

int main(void)
{
    struct sigaction sa;
    long i;
    unsigned long hits_raw;
    unsigned long hits_pk;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART;
    if (sigaction(SIGUSR1, &sa, NULL) != 0) {
        printf("tsig: sigaction failed\n");
        return 1;
    }
    printf("tsig: start %d threads, %d signals\n", NTH, NSIG * NTH);
    for (i = 0; i < NTH; i++) {
        if (pthread_create(&g_th[i], NULL, worker, (void *)i) != 0) {
            printf("tsig: create %ld failed\n", i);
            return 1;
        }
    }
    usleep(50000);                              /* 让 worker 先跑起来 */
    printf("tsig: worker tids %d %d\n", g_tids[0], g_tids[1]);

    /* 1) raw tkill 打到一个活着的工作线程 */
    hits_raw = g_hits[0];
    printf("tsig: raw tkill(%d) rc=%ld\n", g_tids[0],
           (long)syscall(SYS_tkill, (long)g_tids[0], SIGUSR1));
    usleep(50000);
    printf("tsig: raw tkill delivered=%lu\n", g_hits[0] - hits_raw);

    /* 2) musl 的 pthread_kill */
    hits_pk = g_hits[0];
    for (i = 0; i < NSIG; i++) {
        int k;
        for (k = 0; k < NTH; k++) {
            pthread_kill(g_th[k], SIGUSR1);
        }
        if ((i & 7) == 0) {
            usleep(1000);
        }
    }
    usleep(50000);
    printf("tsig: pthread_kill delivered=%lu\n", g_hits[0] - hits_pk);

    g_stop_flag = 1;
    for (i = 0; i < NTH; i++) {
        pthread_join(g_th[i], NULL);
    }
    printf("tsig: done hits=%lu bad=%ld\n", g_hits[0], g_bad);
    return (g_bad == 0) ? 0 : 2;
}
