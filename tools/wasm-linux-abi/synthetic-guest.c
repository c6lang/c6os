/* tools/wasm-linux-abi/synthetic-guest.c
 *
 * M3 第一刀的合成 guest：**x64lang 形状**的 wasm32 模块。
 *
 * 形状（x64lang lift 出来的 "cos-linux-app" 就是这样）：
 *   - 只导入一条函数：linux.syscall(nr:i64, a1..a6:i64) -> i64（共 7 个 i64
 *     参数：nr + 6 个系统调用参数，一个都不少）；
 *   - 号是 x86_64 Linux 号（write=1、getpid=39、getcwd=79、
 *     clock_gettime=228、exit_group=231），返回值是 -errno；
 *   - 指针参数是 guest 自己线性内存里的 32 位偏移（x64lang 的 x64_addr()
 *     之后的值），跨内存拷贝由宿主桥负责；
 *   - 导出 _start 和 memory，由宿主直接调用（没有 wasm 启动节）。
 *
 * 编译（runner 会自动做，见 run-x64lang-guest.mjs）：
 *   clang --target=wasm32-unknown-unknown -nostdlib -O1 \
 *         -Wl,--no-entry -Wl,--export=_start -Wl,--export=memory \
 *         -Wl,--allow-undefined -o build/wasm-linux-abi/synthetic-guest.wasm \
 *         tools/wasm-linux-abi/synthetic-guest.c
 *
 * 成功路径只往 fd 1 写一段固定文本，然后 exit_group(0)。所有检查失败时先
 * 往 fd 1 写一行诊断再以非 0 码退出——绝不静默成功。runner 断言 stdout
 * 字节**精确等于** k_text，所以成功路径上多写一个字节都会失败。
 */

typedef long long i64;
typedef unsigned long ulong;
typedef unsigned int u32;

#define SYS_write          1
#define SYS_getpid         39
#define SYS_getcwd         79
#define SYS_clock_gettime  228
#define SYS_getrandom      318
#define SYS_exit_group     231

#define CLOCK_REALTIME     0
#define GRND_NONBLOCK      1

/* 与 run-x64lang-guest.mjs 的 EXPECTED_STDOUT 逐字节一致。 */
static const char k_text[] =
    "c6os wasm-linux-abi: hello from x64lang-shaped guest\n";

static const char k_fail_write[] =
    "c6os wasm-linux-abi: guest write failed\n";
static const char k_fail_clock[] =
    "c6os wasm-linux-abi: guest clock_gettime failed\n";
static const char k_fail_cwd[] =
    "c6os wasm-linux-abi: guest getcwd failed\n";
static const char k_fail_pid[] =
    "c6os wasm-linux-abi: guest getpid failed\n";
static const char k_fail_random[] =
    "c6os wasm-linux-abi: guest getrandom failed\n";

/* x64lang guest 的指针就是 guest 线性内存偏移（wasm32 的 ulong 也是 32 位）。 */
__attribute__((import_module("linux"), import_name("syscall")))
extern i64 linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4,
                         i64 a5);

/* 出参缓冲：wasm32 的 i64 访问要求 8 字节对齐。 */
static volatile i64 g_ts[2] __attribute__((aligned(8)));
static volatile char g_cwd[64] __attribute__((aligned(8)));
static volatile unsigned char g_rand[32] __attribute__((aligned(8)));
static volatile unsigned char g_rand2[32] __attribute__((aligned(8)));

static i64 write_msg(const char *s, u32 n) {
    return linux_syscall(SYS_write, 1, (i64)(ulong)s, (i64)n, 0, 0, 0);
}

static void die(i64 code) {
    (void)linux_syscall(SYS_exit_group, code, 0, 0, 0, 0, 0);
    /* 宿主桥必须把 exit_group 变成 GuestExit sentinel。真回到这里说明桥没
     * 接住 exit，用 trap 让 harness 立即失败，而不是死循环/假装成功。 */
    __builtin_trap();
}

static void fail(const char *msg, u32 n, i64 code) {
    (void)write_msg(msg, n);
    die(code);
}

__attribute__((export_name("_start")))
void _start(void) {
    i64 r;

    /* 1) write(1, k_text, sizeof(k_text)-1)：测 buf 的跨内存拷入。 */
    r = write_msg(k_text, (u32)(sizeof(k_text) - 1));
    if (r != (i64)(sizeof(k_text) - 1)) {
        fail(k_fail_write, (u32)(sizeof(k_fail_write) - 1), 2);
    }

    /* 2) clock_gettime(CLOCK_REALTIME, &ts)：测 16 字节出参拷回。
     *    c6os 侧结构是 { i64 tv_sec, i64 tv_nsec }（x64 timespec 形状）。 */
    r = linux_syscall(SYS_clock_gettime, CLOCK_REALTIME, (i64)(ulong)g_ts, 0,
                      0, 0, 0);
    if (r != 0) {
        fail(k_fail_clock, (u32)(sizeof(k_fail_clock) - 1), 3);
    }
    if (g_ts[0] <= 0 || g_ts[1] < 0 || g_ts[1] >= 1000000000LL) {
        fail(k_fail_clock, (u32)(sizeof(k_fail_clock) - 1), 4);
    }

    /* 3) getcwd(buf, sizeof buf)：测 buf 的出参拷回与规范返回值。
     *    规范入口的 getcwd 返回**含结尾 NUL** 的长度（Linux 语义），并且
     *    buf[r-1] 必须是 NUL；宿主 mock 的 cwd 是 "/"，所以 r == 2。 */
    r = linux_syscall(SYS_getcwd, (i64)(ulong)g_cwd, (i64)sizeof(g_cwd), 0, 0,
                      0, 0);
    if (r < 2 || r >= (i64)sizeof(g_cwd) || g_cwd[0] != '/' ||
        g_cwd[r - 1] != 0) {
        fail(k_fail_cwd, (u32)(sizeof(k_fail_cwd) - 1), 5);
    }

    /* 4) getpid()：无指针参数，纯转发（独立内核没有 task，c6os 回 1）。 */
    r = linux_syscall(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (r != 1) {
        fail(k_fail_pid, (u32)(sizeof(k_fail_pid) - 1), 6);
    }

    /* 5) getrandom(buf, 32, GRND_NONBLOCK)：测真实宿主熵的跨内存拷回。
     *    两次调用必须都是 32 字节、非全零且互不相同；生产宿主用
     *    crypto.randomFillSync（Node），绝不能用确定性伪随机通过这里。 */
    r = linux_syscall(SYS_getrandom, (i64)(ulong)g_rand, 32,
                      GRND_NONBLOCK, 0, 0, 0);
    if (r != 32) {
        fail(k_fail_random, (u32)(sizeof(k_fail_random) - 1), 7);
    }
    r = linux_syscall(SYS_getrandom, (i64)(ulong)g_rand2, 32, 0, 0, 0, 0);
    if (r != 32) {
        fail(k_fail_random, (u32)(sizeof(k_fail_random) - 1), 8);
    }
    {
        u32 i;
        u32 nonzero = 0;
        u32 diff = 0;
        for (i = 0; i < 32; i++) {
            if (g_rand[i] != 0 || g_rand2[i] != 0) nonzero = 1;
            if (g_rand[i] != g_rand2[i]) diff = 1;
        }
        if (nonzero == 0 || diff == 0) {
            fail(k_fail_random, (u32)(sizeof(k_fail_random) - 1), 9);
        }
    }

    die(0);
}
