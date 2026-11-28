/* c6mmtest：mmap(PROT_READ, MAP_PRIVATE) 与 pread() 的内容一致性探针。
 *
 * 背景：G5 里 Chrome 的 zygote 子进程在 0x8663a91 收到 #BP（int3），按 ELF
 * 段偏移换算那条指令在文件里是 `call *%r15` 的末字节 0xd7，不可能是 int3。
 * 怀疑内核把文件页映射到了错误位置（页缓存 key 丢 offset、COW 写回源页、
 * 共享页跨进程串页等），于是同一条指令在不同进程里内容不同。这个程序用
 * 两条独立路径逐页比对同一文件：
 *   - mmap 只读映射（内核缺页 + 页缓存）
 *   - pread()（VFS 读）
 * 一致打印 OK，不一致打印 mismatch 细节并返回 2。
 *
 * 用法：c6mmtest [/path/to/file]（默认 /usr/lib/chromium/chromium） */
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define PAGE 4096ul
/* 采样步长（页）。220MB/16 ≈ 13.7k 页，guest 里几十秒内能跑完。 */
#define STEP 16ull

int main(int argc, char **argv)
{
    const char *path = (argc > 1) ? argv[1] : "/usr/lib/chromium/chromium";
    unsigned char buf[PAGE];
    struct stat st;
    unsigned long long n;
    unsigned long long pages;
    unsigned long long bad = 0ull;
    unsigned long long checked = 0ull;
    unsigned long long i;
    int fd;
    unsigned char *m;

    /* guest 的 stdout 不是 tty 时是全缓冲，崩溃/abort 会把最后几行全丢掉，
     * 诊断程序必须逐行可见。 */
    setvbuf(stdout, (char *)0, _IONBF, 0u);

    fd = open(path, O_RDONLY);
    if (fd < 0) {
        printf("mmtest: 打不开 %s\n", path);
        return 1;
    }
    if (fstat(fd, &st) != 0 || st.st_size <= 0) {
        printf("mmtest: stat 失败\n");
        close(fd);
        return 1;
    }
    n = (unsigned long long)st.st_size;
    pages = (n + PAGE - 1ull) / PAGE;
    m = mmap((void *)0, (size_t)n, PROT_READ, MAP_PRIVATE, fd, 0);
    if (m == MAP_FAILED) {
        printf("mmtest: mmap 失败 n=%llu\n", n);
        close(fd);
        return 1;
    }
    printf("mmtest: path=%s size=%llu pages=%llu\n", path, n, pages);
    fflush(stdout);

    /* 1) 采样逐页比对（步长 STEP 页）。 */
    for (i = 0ull; i < pages; i += STEP) {
        unsigned long long off = i * PAGE;
        size_t len = (size_t)((n - off > PAGE) ? PAGE : (n - off));
        size_t k;
        ssize_t got = pread(fd, buf, len, (off_t)off);

        if (got != (ssize_t)len) {
            printf("mmtest: pread 短读 off=%llu got=%ld want=%zu\n",
                   off, (long)got, len);
            close(fd);
            return 1;
        }
        checked++;
        if (memcmp(buf, m + off, len) != 0) {
            for (k = 0u; k < len; k++) {
                if (buf[k] != m[off + k]) {
                    printf("mmtest: MISMATCH off=%llu(0x%llx) file=%02x map=%02x\n",
                           off + (unsigned long long)k,
                           off + (unsigned long long)k,
                           (unsigned)buf[k], (unsigned)m[off + k]);
                    break;
                }
            }
            bad++;
            if (bad >= 8ull) {
                break;
            }
        }
    }

    /* 2) 关键页：Chrome 崩溃点 guest 地址 0x8663a91。这个 PIE 的装载基址是
     *    0x400000（日志里的 ripvma=0x13c9000 与 ELF p_vaddr=0xfc9000 反推得
     *    到），LOAD#3 的文件偏移 = ELF 虚拟地址 - 0x1000，所以
     *    文件偏移 = 0x8663a91 - 0x400000 - 0x1000 = 0x8262a91。
     *    （早先漏掉 0x400000 时这里算成了 0x8662a91，是错的。）
     *    按文件顺序取整页比对，并打印那个字节本身（应为 0xcc，即 int3）。 */
    {
        unsigned long long page = 0x8262000ull;
        unsigned long long keyoff = 0x8262a90ull;
        size_t len = PAGE;

        if (page + PAGE <= n) {
            if (pread(fd, buf, len, (off_t)page) != (ssize_t)len) {
                printf("mmtest: 关键页 pread 失败\n");
                close(fd);
                return 1;
            }
            checked++;
            if (memcmp(buf, m + page, len) != 0) {
                size_t k;

                for (k = 0u; k < len; k++) {
                    if (buf[k] != m[page + k]) {
                        printf("mmtest: KEY-MISMATCH off=0x%llx file=%02x map=%02x\n",
                               page + (unsigned long long)k,
                               (unsigned)buf[k], (unsigned)m[page + k]);
                        break;
                    }
                }
                bad++;
            }
            printf("mmtest: keybyte[0x%llx] file=%02x map=%02x\n", keyoff,
                   (unsigned)buf[keyoff - page],
                   (unsigned)m[keyoff]);
        }
    }

    /* 3) 野写探测：往 /tmp 连续写若干兆，然后回看刚才那页。
     *    如果内核某条写入路径绕过 PTE 直接写物理内存（ramfs 越界、
     *    DMAP 算错物理地址等），页缓存里的这页就会变。Chrome 的崩溃已经
     *    确认是它自己的 IMMEDIATE_CRASH 蹦床，不是文本页被改写，所以这条
     *    探针只作为内核内存完整性回归，不再对应任何已知崩溃。 */
    {
        const char *sp = "/tmp/mmtest-spray.bin";
        unsigned long long mb = 256ull;
        int sfd = open(sp, O_WRONLY | O_CREAT | O_TRUNC, 0600);

        if (sfd >= 0) {
            static char chunk[65536];
            unsigned long long k;
            unsigned long long page = 0x8262000ull;

            memset(chunk, 0x5a, sizeof(chunk));
            for (k = 0ull; k < (mb << 20) / (unsigned long long)sizeof(chunk); k++) {
                if (write(sfd, chunk, sizeof(chunk)) != (ssize_t)sizeof(chunk)) {
                    printf("mmtest: spray 写失败 k=%llu\n", k);
                    break;
                }
            }
            close(sfd);
            if (pread(fd, buf, PAGE, (off_t)page) == (ssize_t)PAGE) {
                if (memcmp(buf, m + page, PAGE) != 0) {
                    size_t k2;

                    for (k2 = 0u; k2 < PAGE; k2++) {
                        if (buf[k2] != m[page + k2]) {
                            printf("mmtest: SPRAY-CORRUPT off=0x%llx file=%02x map=%02x\n",
                                   page + (unsigned long long)k2,
                                   (unsigned)buf[k2], (unsigned)m[page + k2]);
                            break;
                        }
                    }
                    printf("mmtest: FAIL 野写把页缓存改坏了\n");
                    bad++;
                } else {
                    printf("mmtest: spray OK（%lluMB 写入后页缓存未变）\n", mb);
                }
            }
            unlink(sp);
        } else {
            printf("mmtest: spray 打不开 /tmp\n");
        }
    }

    munmap(m, (size_t)n);
    close(fd);
    if (bad != 0ull) {
        printf("mmtest: FAIL 不一致页=%llu 已检查=%llu\n", bad, checked);
        return 2;
    }
    printf("mmtest: OK 已检查=%llu 页\n", checked);
    return 0;
}
