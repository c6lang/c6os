/* path-syscalls: synthetic x86-64 fixture for the X4e path-syscall
 * forwarding cases in wasm/x64_runtime.c.
 *
 * The fixture issues one raw syscall for every number the X4e patch adds.
 * Each pointer it passes is a normal guest virtual address (a static array in
 * the lifted image): the Node harness behind `linux.syscall` asserts that the
 * runtime translated it to a wasm linear-memory offset and that the bytes at
 * that offset are the expected path string / buffer contents.  Output buffers
 * are filled by the harness and read back here, so the output-pointer
 * translation is proven as well.
 *
 * No libc, no crt, static non-PIE.  Build from the x64lang tree:
 *
 *   gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
 *       -fno-stack-protector -fcf-protection=none -fno-pic \
 *       tests/x4d/fixtures/path-syscalls.c -o build/path-syscalls
 *   ./build/x64lang --lift-all build/path-syscalls -o build/path-syscalls.ll
 *   clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
 *       -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
 *       -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
 *       build/path-syscalls.ll wasm/x64_runtime.c -o build/path-syscalls.wasm
 */

#define SYS_write    1
#define SYS_pread64  17
#define SYS_chdir    80
#define SYS_fchdir   81
#define SYS_rename   82
#define SYS_unlink   87
#define SYS_symlink  88
#define SYS_chmod    90
#define SYS_fchmod   91
#define SYS_umask    95
#define SYS_statfs   137
#define SYS_fstatfs  138
#define SYS_unlinkat 263
#define SYS_renameat 264
#define SYS_symlinkat 266
#define SYS_fchmodat 268
#define SYS_renameat2 316
#define SYS_statx    332
#define SYS_exit     60

static char path_tmp[] = "/tmp/x4d-path";
static char path_a[] = "/tmp/x4d-a";
static char path_b[] = "/tmp/x4d-b";
static char path_target[] = "/tmp/x4d-target";
static char path_link[] = "/tmp/x4d-link";
static char path_root[] = "/";
static unsigned char pread_buf[64];
static unsigned char statfs_buf[120];
static unsigned char statx_buf[256];
static const char ok_msg[] = "PATH-FIXTURE-OK\n";

/* Raw x86-64 syscall: nr in RAX, a1..a6 in RDI/RSI/RDX/R10/R8/R9. */
static long syscall6(long nr, long a1, long a2, long a3, long a4, long a5,
                     long a6)
{
    long ret;
    register long r10 __asm__("r10") = a4;
    register long r8 __asm__("r8") = a5;
    register long r9 __asm__("r9") = a6;

    __asm__ volatile ("syscall"
                      : "=a"(ret)
                      : "a"(nr), "D"(a1), "S"(a2), "d"(a3),
                        "r"(r10), "r"(r8), "r"(r9)
                      : "rcx", "r11", "memory");
    return ret;
}

static void fail(int code)
{
    (void)syscall6(SYS_exit, code, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}

void _start(void)
{
    long r;
    int i;

    for (i = 0; i < 64; i++)
        pread_buf[i] = 0xA5;

    /* pread64: the host writes "DATA" into the translated output buffer. */
    r = syscall6(SYS_pread64, 3, (long)pread_buf, 64, 4096, 0, 0);
    if (r != 4 || pread_buf[0] != 'D' || pread_buf[1] != 'A' ||
        pread_buf[2] != 'T' || pread_buf[3] != 'A')
        fail(1);

    if (syscall6(SYS_chdir, (long)path_tmp, 0, 0, 0, 0, 0) != 0)
        fail(2);
    if (syscall6(SYS_fchdir, 4, 0, 0, 0, 0, 0) != 0)
        fail(3);
    if (syscall6(SYS_rename, (long)path_a, (long)path_b, 0, 0, 0, 0) != 0)
        fail(4);
    if (syscall6(SYS_unlink, (long)path_tmp, 0, 0, 0, 0, 0) != 0)
        fail(5);
    if (syscall6(SYS_symlink, (long)path_target, (long)path_link, 0, 0, 0,
                 0) != 0)
        fail(6);
    if (syscall6(SYS_chmod, (long)path_tmp, 0644, 0, 0, 0, 0) != 0)
        fail(7);
    if (syscall6(SYS_fchmod, 5, 0600, 0, 0, 0, 0) != 0)
        fail(8);
    if (syscall6(SYS_umask, 0022, 0, 0, 0, 0, 0) != 0022)
        fail(9);

    /* statfs/fstatfs: the host writes 0x51 into the translated output buffer. */
    statfs_buf[0] = 0;
    if (syscall6(SYS_statfs, (long)path_root, (long)statfs_buf, 0, 0, 0,
                 0) != 0)
        fail(10);
    if (statfs_buf[0] != 0x51)
        fail(11);
    statfs_buf[0] = 0;
    if (syscall6(SYS_fstatfs, 6, (long)statfs_buf, 0, 0, 0, 0) != 0)
        fail(12);
    if (statfs_buf[0] != 0x51)
        fail(13);

    if (syscall6(SYS_unlinkat, -100, (long)path_tmp, 0, 0, 0, 0) != 0)
        fail(14);
    if (syscall6(SYS_renameat, -100, (long)path_a, -100, (long)path_b, 0,
                 0) != 0)
        fail(15);
    if (syscall6(SYS_symlinkat, (long)path_target, -100, (long)path_link, 0,
                 0, 0) != 0)
        fail(16);
    if (syscall6(SYS_fchmodat, -100, (long)path_tmp, 0644, 0, 0, 0) != 0)
        fail(17);
    if (syscall6(SYS_renameat2, -100, (long)path_a, -100, (long)path_b, 0,
                 0) != 0)
        fail(18);

    /* statx: the host writes 0x42 into the translated 256-byte output. */
    statx_buf[0] = 0;
    if (syscall6(SYS_statx, -100, (long)path_root, 0, 0x7ff, (long)statx_buf,
                 0) != 0)
        fail(19);
    if (statx_buf[0] != 0x42)
        fail(20);

    r = syscall6(SYS_write, 1, (long)ok_msg, (long)(sizeof(ok_msg) - 1), 0,
                 0, 0);
    if (r != (long)(sizeof(ok_msg) - 1))
        fail(21);
    (void)syscall6(SYS_exit, 0, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}
