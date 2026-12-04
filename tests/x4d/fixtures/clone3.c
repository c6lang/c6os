/* clone3: synthetic x86-64 fixture for the fork-like clone3 forwarding in
 * wasm/x64_runtime.c.
 *
 * The fixture issues raw clone3(435) calls and checks the runtime's answer:
 *
 *   - a fork-like argument block (flags empty or SIGCHLD, exit_signal 0 or
 *     SIGCHLD, no child stack) must reach env.__x64_host_fork and propagate
 *     the host bridge's return value; the Node harness answers with sentinel
 *     values because this fixture has no Asyncify pass and therefore cannot
 *     resume a real fork;
 *   - CLONE_VM, a non-null child stack / stack_size and other thread-like
 *     inputs must be refused with the documented -ENOSYS and must never
 *     reach the host fork import;
 *   - a NULL or out-of-window clone_args pointer must be -EFAULT, and a
 *     non-88-byte size must be -EINVAL.
 *
 * No libc, no crt, static non-PIE.  Build from the x64lang tree:
 *
 *   gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
 *       -fno-stack-protector -fcf-protection=none -fno-pic \
 *       tests/x4d/fixtures/clone3.c -o build/clone3
 *   ./build/x64lang --lift-all build/clone3 -o build/clone3.ll
 *   clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
 *       -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
 *       -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
 *       -DX64_ENABLE_FORK=1 \
 *       build/clone3.ll wasm/x64_runtime.c -o build/clone3.wasm
 */

#define SYS_write   1
#define SYS_exit    60
#define SYS_clone3  435

#define CLONE_VM    0x00000100UL
#define CLONE_THREAD 0x00010000UL
#define SIGCHLD     0x11UL
#define EFAULT      14
#define EINVAL      22
#define ENOSYS      38

/* x86-64 `struct clone_args` (Linux 5.x, eleven u64 fields = 88 bytes). */
struct clone_args {
    unsigned long long flags;
    unsigned long long pidfd;
    unsigned long long child_tid;
    unsigned long long parent_tid;
    unsigned long long exit_signal;
    unsigned long long stack;
    unsigned long long stack_size;
    unsigned long long tls;
    unsigned long long set_tid;
    unsigned long long set_tid_size;
    unsigned long long cgroup;
};

_Static_assert(sizeof(struct clone_args) == 88, "clone_args must be 88 bytes");

static struct clone_args args;
static unsigned long long stack_word;
static const char ok_msg[] = "CLONE3-FIXTURE-OK\n";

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

static void clear_args(void)
{
    unsigned long long *p = (unsigned long long *)&args;
    int i;

    for (i = 0; i < 11; i++)
        p[i] = 0;
}

static long clone3_call(long ptr, long size)
{
    return syscall6(SYS_clone3, ptr, size, 0, 0, 0, 0);
}

static void fail(int code)
{
    (void)syscall6(SYS_exit, code, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}

void _start(void)
{
    long r;

    /* Fork-like: empty flags and zero exit_signal.  The host bridge answers
     * 1234 for its first __x64_host_fork call. */
    clear_args();
    r = clone3_call((long)&args, 88);
    if (r != 1234)
        fail(1);

    /* Fork-like with the clone(2)-style SIGCHLD in flags and exit_signal. */
    clear_args();
    args.flags = SIGCHLD;
    args.exit_signal = SIGCHLD;
    r = clone3_call((long)&args, 88);
    if (r != 1235)
        fail(2);

    /* The same host bridge returns 0 in the child after its rewind; the
     * syscall result must pass that through unchanged. */
    clear_args();
    r = clone3_call((long)&args, 88);
    if (r != 0)
        fail(3);

    /* CLONE_VM is a thread request: honest -ENOSYS, no host fork call. */
    clear_args();
    args.flags = CLONE_VM;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(4);

    clear_args();
    args.flags = CLONE_VM | SIGCHLD;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(5);

    /* A non-null child stack is the thread entry stack. */
    clear_args();
    args.stack = (unsigned long long)&stack_word;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(6);

    /* ... and so is a non-zero stack_size with a null stack. */
    clear_args();
    args.stack_size = 4096;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(7);

    /* CLONE_THREAD without CLONE_VM is still a thread-like flag word. */
    clear_args();
    args.flags = CLONE_THREAD;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(8);

    /* pidfd/child_tid/parent_tid/tls/set_tid/cgroup ask for unsupported
     * process features; ignoring them would fake success. */
    clear_args();
    args.pidfd = 5;
    r = clone3_call((long)&args, 88);
    if (r != -ENOSYS)
        fail(9);

    /* NULL clone_args pointer: -EFAULT without a fatal bad-address trap. */
    r = clone3_call(0, 88);
    if (r != -EFAULT)
        fail(10);

    /* Outside every guest window: -EFAULT as well. */
    r = clone3_call(0xdead0000L, 88);
    if (r != -EFAULT)
        fail(11);

    /* clone3 requires the 88-byte Linux 5.x block. */
    clear_args();
    r = clone3_call((long)&args, 64);
    if (r != -EINVAL)
        fail(12);

    r = syscall6(SYS_write, 1, (long)ok_msg, (long)(sizeof(ok_msg) - 1), 0,
                 0, 0);
    if (r != (long)(sizeof(ok_msg) - 1))
        fail(13);
    (void)syscall6(SYS_exit, 0, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}
