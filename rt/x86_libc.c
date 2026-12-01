/* x86-64 裸机最小 mem*：c6 IR / kprintf 会引用。 */
#include "c6os/types.h"

void *memcpy(void *dst, const void *src, unsigned long n)
{
    u8 *d = (u8 *)dst;
    const u8 *s = (const u8 *)src;

    while (n-- > 0u) {
        *d++ = *s++;
    }
    return dst;
}

void *memmove(void *dst, const void *src, unsigned long n)
{
    u8 *d = (u8 *)dst;
    const u8 *s = (const u8 *)src;

    if (d < s) {
        while (n-- > 0u) {
            *d++ = *s++;
        }
    } else {
        d += n;
        s += n;
        while (n-- > 0u) {
            *--d = *--s;
        }
    }
    return dst;
}

void *memset(void *dst, int c, unsigned long n)
{
    u8 *d = (u8 *)dst;

    while (n-- > 0u) {
        *d++ = (u8)c;
    }
    return dst;
}

/* 32 位目标没有 __udivdi3/__umoddi3，内核 tick 换算会引用。 */
unsigned long long __udivdi3(unsigned long long a, unsigned long long b)
{
    unsigned long long q = 0;
    unsigned long long r = 0;
    int i;

    if (b == 0ull) {
        return 0ull;
    }
    for (i = 63; i >= 0; i--) {
        r = (r << 1) | ((a >> i) & 1ull);
        if (r >= b) {
            r -= b;
            q |= (1ull << i);
        }
    }
    return q;
}

unsigned long long __umoddi3(unsigned long long a, unsigned long long b)
{
    unsigned long long r = 0;
    int i;

    if (b == 0ull) {
        return 0ull;
    }
    for (i = 63; i >= 0; i--) {
        r = (r << 1) | ((a >> i) & 1ull);
        if (r >= b) {
            r -= b;
        }
    }
    return r;
}

/* ---- 字符串（标准库，全内核共用一份实现）--------------------------------
 * 之前只补了 memcpy/memmove/memset，VFS/协议栈这些"按名字找东西"的模块一
 * 上来就要 strlen/strcmp/strncpy。与其每个模块手搓，不如在这里补齐——
 * 和 rt/c6rt.c（freestanding 目标）保持同一组符号。 */

unsigned long strlen(const char *s)
{
    unsigned long n = 0;

    while (s[n] != '\0') {
        n++;
    }
    return n;
}

unsigned long strnlen(const char *s, unsigned long max)
{
    unsigned long n = 0;

    while (n < max && s[n] != '\0') {
        n++;
    }
    return n;
}

int strcmp(const char *a, const char *b)
{
    unsigned long i = 0;

    while (a[i] != '\0' && b[i] != '\0') {
        if (a[i] != b[i]) {
            return (int)(unsigned char)a[i] - (int)(unsigned char)b[i];
        }
        i++;
    }
    return (int)(unsigned char)a[i] - (int)(unsigned char)b[i];
}

/* clang -O1 会把按字节比较的循环折成 memcmp 调用（fatfs 的目录项比较
 * 就是），而原先内核里没有 memcmp 实现，链接会缺符号。 */
int memcmp(const void *a, const void *b, unsigned long n)
{
    const unsigned char *p = (const unsigned char *)a;
    const unsigned char *q = (const unsigned char *)b;
    unsigned long i;

    for (i = 0; i < n; i++) {
        if (p[i] != q[i]) {
            return (int)p[i] - (int)q[i];
        }
    }
    return 0;
}

int strncmp(const char *a, const char *b, unsigned long n)
{
    unsigned long i = 0;

    while (i < n && a[i] != '\0' && b[i] != '\0') {
        if (a[i] != b[i]) {
            return (int)(unsigned char)a[i] - (int)(unsigned char)b[i];
        }
        i++;
    }
    if (i == n) {
        return 0;
    }
    return (int)(unsigned char)a[i] - (int)(unsigned char)b[i];
}

char *strcpy(char *dst, const char *src)
{
    unsigned long i = 0;

    while (src[i] != '\0') {
        dst[i] = src[i];
        i++;
    }
    dst[i] = '\0';
    return dst;
}

char *strncpy(char *dst, const char *src, unsigned long n)
{
    unsigned long i = 0;

    while (i < n && src[i] != '\0') {
        dst[i] = src[i];
        i++;
    }
    while (i < n) {
        dst[i] = '\0';
        i++;
    }
    return dst;
}

/* ---- c6 编译器运行时的 interface helper（
 * tcc/lib/libtcc1.c 里是同一份实现）---------------------------------------
 * `interface` 的转换会生成 `__tcc_iface_init(&struct, &vtable, &tmp)`：
 * 把 {self, vt} 两个机器字写进目标。freestanding 链接没有 libtcc1，
 * 所以这里补上（与"复用编译器标准库"同一原则：缺的是库，不是模块）。 */
void __tcc_iface_init(void *self, const void *vt, void *dst)
{
    void **d = (void **)dst;

    d[0] = self;
    d[1] = (void *)vt;
}
