/*
 * c6os-linux-abi v0 -- syscall entry layer.
 *
 * wasm32 profile
 *   Declares the `linux.syscall` wasm import and returns its raw, sign-
 *   extended result (-errno on failure).  The import signature is one signed
 *   32-bit word per argument and result, matching musl's wasm32 port and the
 *   host bridge in tools/wasm-linux/linux-host.mjs.
 *
 * native reference build
 *   The probe is also compiled for native x86_64 Linux so the same source can
 *   be compared against a real kernel.  That build is a TEST HARNESS, not a
 *   c6os-linux-abi profile: it translates the asm-generic number table above
 *   to the host's x86_64 numbers and issues the native syscall instruction.
 *   No x86_64 binary-compatibility promise attaches to it, and it must never
 *   be used as a production entry point.  Only the syscalls exercised by
 *   tools/c6os-linux-abi/probe.c are translated; everything else honestly
 *   returns -C6OS_ENOSYS.
 */
#ifndef C6OS_LINUX_ABI_CALL_H
#define C6OS_LINUX_ABI_CALL_H

#include "c6os_linux_abi.h"

#if C6OS_LINUX_ABI_PROFILE_IS_WASM32

/*
 * The import is declared with `long` (32-bit on wasm32) so it has exactly the
 * same wasm function type as musl's own `linux.syscall` reference: seven i32
 * arguments and one i32 result.  A different declaration would make wasm-ld
 * reject two incompatible imports with the same module/name.
 */
extern long __c6os_linux_raw_syscall(long nr, long a1, long a2, long a3,
                                     long a4, long a5, long a6)
    __attribute__((import_module("linux"), import_name("syscall")));

static inline c6os_ret_t c6os_linux_syscall(c6os_u32 nr, c6os_word_t a1,
                                            c6os_word_t a2, c6os_word_t a3,
                                            c6os_word_t a4, c6os_word_t a5,
                                            c6os_word_t a6)
{
    long r = __c6os_linux_raw_syscall((long)nr, (long)a1, (long)a2, (long)a3,
                                      (long)a4, (long)a5, (long)a6);

    /* The profile word is signed 32-bit; sign-extend it to c6os_ret_t. */
    return (c6os_ret_t)(c6os_i32)r;
}

#define C6OS_LINUX_ABI_IMPORTS_USED C6OS_LINUX_ABI_ENTRY_NAME

#else /* native reference harness */

#if !defined(__x86_64__) || !defined(__linux__)
#error "the c6os-linux-abi native reference harness supports x86_64 Linux only"
#endif

/* x86_64 host syscall numbers.  These are NOT c6os-linux-abi numbers; they
 * are the translation target used only by the probe's native reference run.
 */
#define C6OS_X86_64_NR_read 0L
#define C6OS_X86_64_NR_write 1L
#define C6OS_X86_64_NR_close 3L
#define C6OS_X86_64_NR_lseek 8L
#define C6OS_X86_64_NR_getpid 39L
#define C6OS_X86_64_NR_socketpair 53L
#define C6OS_X86_64_NR_exit 60L
#define C6OS_X86_64_NR_gettimeofday 96L
#define C6OS_X86_64_NR_clock_gettime 228L
#define C6OS_X86_64_NR_exit_group 231L
#define C6OS_X86_64_NR_openat 257L
#define C6OS_X86_64_NR_unlinkat 263L

/* Raw x86_64 syscall instruction: returns the kernel result unchanged, i.e.
 * -errno on failure, so the reference side has the same error convention as
 * the wasm32 import (no libc errno translation).
 */
static inline long __c6os_linux_host_syscall(long nr, long a1, long a2, long a3,
                                              long a4, long a5, long a6)
{
    long ret;
    register long r10 __asm__("r10") = a4;
    register long r8 __asm__("r8") = a5;
    register long r9 __asm__("r9") = a6;

    __asm__ volatile("syscall"
                     : "=a"(ret)
                     : "a"(nr), "D"(a1), "S"(a2), "d"(a3), "r"(r10),
                       "r"(r8), "r"(r9)
                     : "rcx", "r11", "memory");
    return ret;
}

static inline c6os_ret_t c6os_linux_syscall(c6os_u32 nr, c6os_word_t a1,
                                            c6os_word_t a2, c6os_word_t a3,
                                            c6os_word_t a4, c6os_word_t a5,
                                            c6os_word_t a6)
{
    (void)a6; /* the translated reference calls use at most five arguments */

    switch (nr) {
    case C6OS_NR_read:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_read, (long)a1, (long)a2, (long)a3, 0, 0, 0);
    case C6OS_NR_write:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_write, (long)a1, (long)a2, (long)a3, 0, 0, 0);
    case C6OS_NR_openat:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_openat, (long)a1, (long)a2, (long)a3, (long)a4, 0,
            0);
    case C6OS_NR_close:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_close, (long)a1, 0, 0, 0, 0, 0);
    case C6OS_NR_unlinkat:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_unlinkat, (long)a1, (long)a2, (long)a3, 0, 0, 0);
    case C6OS_NR_getpid:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_getpid, 0, 0, 0, 0, 0, 0);
    case C6OS_NR_socketpair:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_socketpair, (long)a1, (long)a2, (long)a3, (long)a4,
            0, 0);
    case C6OS_NR_exit:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_exit, (long)a1, 0, 0, 0, 0, 0);
    case C6OS_NR_exit_group:
        return (c6os_ret_t)__c6os_linux_host_syscall(
            C6OS_X86_64_NR_exit_group, (long)a1, 0, 0, 0, 0, 0);

    /*
     * The wasm32 profile's lseek entry is the 5-argument _llseek form at
     * asm-generic number 62.  x86_64 has no separate _llseek in its own
     * table, so combine high/low into the 64-bit offset and use lseek(2),
     * then publish the result through the same result pointer.
     */
    case C6OS_NR__llseek: {
        c6os_i64 high = (c6os_i64)(c6os_i32)(c6os_u32)a2;
        c6os_i64 low = (c6os_i64)(c6os_u32)a3;
        c6os_i64 offset = high * 4294967296LL + low;
        long r = __c6os_linux_host_syscall(C6OS_X86_64_NR_lseek, (long)a1,
                                           (long)offset, (long)a5, 0, 0, 0);

        if (r < 0) return (c6os_ret_t)r;
        *((c6os_loff_t *)(uintptr_t)a4) = (c6os_loff_t)r;
        return 0;
    }

    /*
     * v0 time uses 64-bit seconds.  The native kernel's struct timespec has
     * a 64-bit tv_nsec as well, so copy it into the fixed c6os layout rather
     * than relying on the two structs sharing bytes.
     */
    case C6OS_NR_clock_gettime64: {
        struct {
            c6os_i64 tv_sec;
            c6os_i64 tv_nsec;
        } ts;
        long r = __c6os_linux_host_syscall(C6OS_X86_64_NR_clock_gettime,
                                           (long)a1, (long)&ts, 0, 0, 0, 0);

        if (r < 0) return (c6os_ret_t)r;
        ((struct c6os_timespec *)(uintptr_t)a2)->tv_sec = ts.tv_sec;
        ((struct c6os_timespec *)(uintptr_t)a2)->tv_nsec =
            (c6os_i32)ts.tv_nsec;
        ((struct c6os_timespec *)(uintptr_t)a2)->reserved = 0;
        return 0;
    }

    case C6OS_NR_gettimeofday: {
        struct {
            c6os_i64 tv_sec;
            c6os_i64 tv_usec;
        } tv;
        long r = __c6os_linux_host_syscall(C6OS_X86_64_NR_gettimeofday,
                                           (long)&tv, 0, 0, 0, 0, 0);

        if (r < 0) return (c6os_ret_t)r;
        ((struct c6os_timeval *)(uintptr_t)a1)->tv_sec = tv.tv_sec;
        ((struct c6os_timeval *)(uintptr_t)a1)->tv_usec =
            (c6os_i32)tv.tv_usec;
        ((struct c6os_timeval *)(uintptr_t)a1)->reserved = 0;
        return 0;
    }

    default:
        /* Honest answer: this number is part of the ABI, but the native
         * reference harness does not translate it. */
        return C6OS_ERROR(C6OS_ENOSYS);
    }
}

#define C6OS_LINUX_ABI_IMPORTS_USED "native-syscall-reference"

#endif /* C6OS_LINUX_ABI_PROFILE_IS_WASM32 */

#endif /* C6OS_LINUX_ABI_CALL_H */
