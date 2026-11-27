/* tests/mreuse.c —— 精确复现 mmap 地址空间复用问题：
 * 先 mmap 50 个 1MB，munmap 掉偶数号（留下 25 个空洞），
 * 再 mmap 25 个 1MB，看能不能填回那些空洞。 */
#include <stdio.h>
#include <sys/mman.h>

int main(void)
{
    void *p[50];
    int i;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    for (i = 0; i < 50; i++) {
        p[i] = mmap(NULL, 1u << 20, PROT_READ | PROT_WRITE,
                    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (p[i] == MAP_FAILED) {
            printf("mreuse: first mmap %d FAILED\n", i);
            return 1;
        }
    }
    printf("mreuse: first 50 ok, first=%p last=%p\n", p[0], p[49]);
    for (i = 0; i < 50; i += 2) {
        munmap(p[i], 1u << 20);
    }
    for (i = 0; i < 25; i++) {
        void *q = mmap(NULL, 1u << 20, PROT_READ | PROT_WRITE,
                       MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        printf("mreuse: reuse %d -> %p\n", i, q);
        if (q == MAP_FAILED) {
            printf("mreuse: FAIL at reuse %d\n", i);
            return 2;
        }
    }
    printf("mreuse: done (25 reused)\n");
    return 0;
}
