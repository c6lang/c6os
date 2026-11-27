/* tests/tthr.c —— 最小 pthread 冒烟：create 1 个线程、join、看是否挂死。 */
#include <stdio.h>
#include <pthread.h>
#include <unistd.h>
#include <signal.h>
#include <string.h>
#include <time.h>

#define CANARY_SZ 64
#define CANARY 0x5a5a5a5a5a5a5a5aULL

static void *worker(void *arg)
{
    volatile unsigned long canary[CANARY_SZ];
    int i;

    for (i = 0; i < CANARY_SZ; i++) {
        canary[i] = CANARY;
    }
    printf("tthr: worker running arg=%ld canary0=%lx\n", (long)arg, canary[0]);
    for (i = 0; i < CANARY_SZ; i++) {
        if (canary[i] != CANARY) {
            printf("tthr: canary[%d] corrupted\n", i);
        }
    }
    return (void *)42;
}

int main(void)
{
    pthread_t t;
    void *ret = NULL;
    int rc;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    {
        struct sigaction sa;

        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = worker;   /* 随便一个不产生影响的 handler */
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = SA_RESTART;
        {
        struct timespec t0;
        struct timespec t1;
        long ms;

        clock_gettime(CLOCK_MONOTONIC, &t0);
        usleep(100000);
        clock_gettime(CLOCK_MONOTONIC, &t1);
        ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
        printf("tthr: usleep(100ms) took %ld ms\n", ms);
    }
    printf("tthr: before sigaction\n");
        printf("tthr: sigaction rc=%d\n", sigaction(SIGUSR1, &sa, NULL));
    }
    printf("tthr: before create\n");
    rc = pthread_create(&t, NULL, worker, (void *)7);
    printf("tthr: create rc=%d\n", rc);
    rc = pthread_join(t, &ret);
    printf("tthr: join rc=%d ret=%ld\n", rc, (long)ret);
    return 0;
}
