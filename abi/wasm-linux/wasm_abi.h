#ifndef C6OS_WASM_ABI_H
#define C6OS_WASM_ABI_H

/* wasm32 版 Linux ABI 常量（P2 最小集）。
 *
 * syscall 号与 include/c6os/linux_abi.h 的 LX_SYS_* 逐项一致（x86-64 Linux 号），
 * 但参数不再来自 LxRegs：wasm 下 nr/a0..a5 由 wasm_syscall() 显式传入，
 * 指针参数直接从线性内存取，返回值沿用 Linux 的 -errno 约定。
 *
 * 布局常量必须是 32 位值：include/c6os/config.h 里的
 * C6OS_LINUX_STACK_TOP=0x7fffffffe000ull 等 64 位 VA 在 wasm32 上不可用
 * （见 tools/wasm-probe/c6/FINDINGS.md 约束③）。
 */
#include "c6os/types.h"

/* ---- 系统调用号（等同 linux_abi.h 的 LX_SYS_*）------------------------ */
#ifndef LX_SYS_read
#define LX_SYS_read            0
#define LX_SYS_write           1
#define LX_SYS_close           3
#define LX_SYS_brk            12
#define LX_SYS_nanosleep      35
#define LX_SYS_exit           60
#define LX_SYS_clock_gettime 228
#define LX_SYS_getpid         39
#endif
#define WASM_LX_SYS_read          LX_SYS_read
#define WASM_LX_SYS_write         LX_SYS_write
#define WASM_LX_SYS_close         LX_SYS_close
#define WASM_LX_SYS_brk           LX_SYS_brk
#define WASM_LX_SYS_nanosleep     LX_SYS_nanosleep
#define WASM_LX_SYS_exit          LX_SYS_exit
#define WASM_LX_SYS_clock_gettime LX_SYS_clock_gettime
#define WASM_LX_SYS_getpid        LX_SYS_getpid

/* ---- errno（负值返回；号码同 Linux x86-64）---------------------------- */
#ifndef LX_EBADF
#define LX_EBADF   9
#define LX_EFAULT  14
#define LX_ENOMEM  12
#define LX_EINVAL  22
#define LX_ENOSYS  38
#endif
#define WASM_EBADF  LX_EBADF
#define WASM_EFAULT LX_EFAULT
#define WASM_ENOMEM LX_ENOMEM
#define WASM_EINVAL LX_EINVAL
#define WASM_ENOSYS LX_ENOSYS

/* ---- 结构布局（主机 harness 按同一布局读写线性内存）------------------ */
/* wasm32 的 i64 仍是 64 位；timespec 用 sec/nsec 两个 i64，共 16 字节。 */
typedef struct WasmTimespec {
    i64 tv_sec;
    i64 tv_nsec;
} WasmTimespec;

#define WASM_CLOCK_REALTIME  0
#define WASM_CLOCK_MONOTONIC 1

/* ---- 32 位线性内存布局 ------------------------------------------------
 * 与 wasm-ld 的 --initial-memory 一致；栈由 lld 自己放在高位，
 * 这里的 WASM_STACK_TOP 只是给上层使用的 wasm 专用 32 位常量，
 * 不做 inttoptr / 不拿它当 x86 的栈基址。brk 从 1 MiB 起向上 bump。
 */
#define WASM_MEM_LIMIT  0x200000u   /* 2 MiB 初始线性内存 */
#define WASM_BRK_BASE   0x100000u
#define WASM_BRK_LIMIT  0x140000u
#define WASM_STACK_TOP  0x1F0000u

#endif /* C6OS_WASM_ABI_H */
