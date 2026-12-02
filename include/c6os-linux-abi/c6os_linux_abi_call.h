/*
 * c6os-linux-abi v0 -- syscall entry layer.
 *
 * One signature in every profile: seven 64-bit words in, one 64-bit word out,
 * with the numbers, the argument order and the return convention of x86_64
 * Linux.  A syscall returns >= 0 on success and -errno on failure; there is no
 * second return value and no 32-bit variant.
 *
 * wasm32 profile
 *   Imports `linux.syscall` as (i64, i64, i64, i64, i64, i64, i64) -> i64.
 *   `long long` is the only integer type that is always 64-bit and maps to a
 *   wasm i64, so it is used for the import declaration; the argument order and
 *   widths must never change, or the host's import and the guest's disagree.
 *   The result is passed through unchanged (the host must answer -EINVAL when
 *   nr's high 32 bits are not zero).
 *
 * native reference build
 *   The probe is also compiled for native x86_64 Linux so the same source can
 *   be compared against a real kernel.  That build is a TEST HARNESS, not a
 *   c6os-linux-abi profile: no binary-compatibility promise attaches to it and
 *   it must never be used as a production entry point.  Because the ABI number
 *   table IS the x86_64 table now, the translation is the identity -- there is
 *   deliberately no private number-mapping table in this header.  Only the
 *   "nr high bits must be zero" rule is enforced here, exactly as the wasm
 *   host must enforce it.
 */
#ifndef C6OS_LINUX_ABI_CALL_H
#define C6OS_LINUX_ABI_CALL_H

#include "c6os_linux_abi.h"

#if C6OS_LINUX_ABI_PROFILE_IS_WASM32

/*
 * Seven i64 arguments, one i64 result: the wasm function type of the ABI
 * entry.  A mismatch here makes wasm-ld reject the module (or silently binds a
 * different signature), so the declaration is the contract.
 */
extern long long __c6os_linux_raw_syscall(long long nr, long long a1, long long a2,
                                          long long a3, long long a4, long long a5,
                                          long long a6)
    __attribute__((import_module("linux"), import_name("syscall")));

static inline c6os_ret_t c6os_linux_syscall(c6os_nr_t nr, c6os_word_t a1,
                                            c6os_word_t a2, c6os_word_t a3,
                                            c6os_word_t a4, c6os_word_t a5,
                                            c6os_word_t a6)
{
    return (c6os_ret_t)__c6os_linux_raw_syscall(
        (long long)(c6os_i64)nr, (long long)(c6os_i64)a1, (long long)(c6os_i64)a2,
        (long long)(c6os_i64)a3, (long long)(c6os_i64)a4, (long long)(c6os_i64)a5,
        (long long)(c6os_i64)a6);
}

#define C6OS_LINUX_ABI_IMPORTS_USED C6OS_LINUX_ABI_ENTRY_NAME

#else /* native reference harness */

#if !defined(__x86_64__) || !defined(__linux__)
#error "the c6os-linux-abi native reference harness supports x86_64 Linux only"
#endif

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

static inline c6os_ret_t c6os_linux_syscall(c6os_nr_t nr, c6os_word_t a1,
                                            c6os_word_t a2, c6os_word_t a3,
                                            c6os_word_t a4, c6os_word_t a5,
                                            c6os_word_t a6)
{
    /* The ABI number is 32-bit and zero-extended into the word slot (section
     * 3.1 of docs/c6os-linux-abi.md): high bits are not an encoding.
     */
    if (nr > 0xffffffffull) return C6OS_ERROR(C6OS_EINVAL);

    /* Identity: the ABI numbers are the x86_64 numbers. */
    return (c6os_ret_t)__c6os_linux_host_syscall(
        (long)nr, (long)(c6os_i64)a1, (long)(c6os_i64)a2, (long)(c6os_i64)a3,
        (long)(c6os_i64)a4, (long)(c6os_i64)a5, (long)(c6os_i64)a6);
}

#define C6OS_LINUX_ABI_IMPORTS_USED "native-syscall-reference"

#endif /* C6OS_LINUX_ABI_PROFILE_IS_WASM32 */

#endif /* C6OS_LINUX_ABI_CALL_H */
