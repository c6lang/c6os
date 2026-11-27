/* tests/mstress.c —— 并发压测：多线程 malloc/free + mutex + mmap/munmap，
 * 检查内存完整性（每块 malloc 里放 canary，free 前校验）。
 *
 * 背景：Chrome 131 在 c6os 上会以“refcount 指针指向只读文本段”的方式
 * 非确定性崩（同一镜像有时 exc=0/rc=0 跑完、有时 exc=1），怀疑是我们
 * 内核的并发原语（futex/COW 共享页/scheduler 抢占）有竞态。这个压测把
 * 最常用的组合单独拿出来放大。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <unistd.h>
#include <sys/mman.h>

#define NTHREADS  8
#define ITERS     2000
#define BLK       64

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static volatile int g_bad;
static volatile int g_stop;

static void *worker(void *arg)
{
    long id = (long)arg;
    int i;

    for (i = 0; i < ITERS; i++) {
        unsigned char *p = (unsigned char *)malloc((size_t)BLK);
        unsigned char tag = (unsigned char)((id * 31 + i) & 0xff);
        int k;

        if (p == NULL) {
            __sync_fetch_and_add(&g_bad, 1);
            continue;
        }
        for (k = 0; k < BLK; k++) {
            p[k] = tag;
        }
        pthread_mutex_lock(&g_mu);
        /* 锁内做一次短分配，放大 heap 并发 */
        {
            void *q = malloc(16);

            free(q);
        }
        pthread_mutex_unlock(&g_mu);
        for (k = 0; k < BLK; k++) {
            if (p[k] != tag) {
                __sync_fetch_and_add(&g_bad, 1);
                break;
            }
        }
        free(p);
    }
    return NULL;
}

static void *mapper(void *arg)
{
    (void)arg;
    while (g_stop == 0) {
        unsigned char *m = (unsigned char *)mmap(NULL, 1u << 20,
                                                 PROT_READ | PROT_WRITE,
                                                 MAP_PRIVATE | MAP_ANONYMOUS,
                                                 -1, 0);
        if (m == MAP_FAILED) {
            __sync_fetch_and_add(&g_bad, 1);
            usleep(1000);
            continue;
        }
        m[0] = 1u;
        m[(1u << 20) - 1u] = 2u;
        if (m[0] != 1u || m[(1u << 20) - 1u] != 2u) {
            __sync_fetch_and_add(&g_bad, 1);
        }
        munmap(m, 1u << 20);
    }
    return NULL;
}

int main(void)
{
    pthread_t th[NTHREADS];
    pthread_t mp;
    long i;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    printf("mstress: start %d threads x %d iters\n", NTHREADS, ITERS);

    for (i = 0; i < NTHREADS; i++) {
        if (pthread_create(&th[i], NULL, worker, (void *)i) != 0) {
            printf("mstress: pthread_create %ld failed\n", i);
            return 1;
        }
    }
    if (pthread_create(&mp, NULL, mapper, NULL) != 0) {
        printf("mstress: mapper create failed\n");
    }
    for (i = 0; i < NTHREADS; i++) {
        pthread_join(th[i], NULL);
    }
    g_stop = 1;
    pthread_join(mp, NULL);

    printf("mstress: done bad=%d\n", g_bad);
    return (g_bad == 0) ? 0 : 2;
}
