/*
 * c6os-linux-abi v0 -- fixed byte contract.
 *
 * This header is the single source of truth for the c6os-linux-abi syscall
 * number table, the errno return convention, the fixed-width ABI types and
 * the fixed struct layouts used by the runtime.  See docs/c6os-linux-abi.md.
 *
 * Rules:
 *   - little-endian only;
 *   - a syscall returns >= 0 (value, handle or guest pointer) or -errno;
 *   - the entry point is `linux.syscall(nr, a1..a6)`, one signed 32-bit word
 *     per argument and result on the wasm32 profile (see
 *     c6os_linux_abi_call.h for the import declaration);
 *   - all struct fields below are fixed-width and explicitly padded, so a
 *     layout assert can never silently drift with the host's `long`/pointer
 *     width.  Fields that are pointers/offsets in a profile are named as
 *     guest linear-memory offsets and are 32-bit in the wasm32 profile;
 *   - the number table is asm-generic (read=63, write=64, openat=56, ...),
 *     NOT the x86_64 number table.  It is a source-level contract: the same
 *     program is recompiled for another profile, it is not a binary format.
 *
 * C11 is required (`_Static_assert`).
 */
#ifndef C6OS_LINUX_ABI_H
#define C6OS_LINUX_ABI_H

#include <stddef.h>
#include <stdint.h>

/* ---------------------------------------------------------------------- */
/* Version and identity                                                    */
/* ---------------------------------------------------------------------- */

#define C6OS_LINUX_ABI_MAJOR 0
#define C6OS_LINUX_ABI_MINOR 1
#define C6OS_LINUX_ABI_VERSION_STRING "c6os-linux-abi/0.1"

/* The wasm32 profile entry point. */
#define C6OS_LINUX_ABI_ENTRY_NAME "linux.syscall"
#define C6OS_LINUX_ABI_THREAD_AREA_ENTRY_NAME "linux.get_thread_area"

/* ---------------------------------------------------------------------- */
/* Word-size profile                                                       */
/* ---------------------------------------------------------------------- */

#define C6OS_LINUX_ABI_PROFILE_WASM32 1
/* A native build is only a semantic reference for the probe; it is NOT a
 * c6os-linux-abi profile and no binary-compatibility promise attaches to it.
 */
#define C6OS_LINUX_ABI_PROFILE_HOST_REFERENCE 255

#if defined(__wasm32__)
#define C6OS_LINUX_ABI_PROFILE C6OS_LINUX_ABI_PROFILE_WASM32
#define C6OS_LINUX_ABI_PROFILE_IS_WASM32 1
#define C6OS_LINUX_ABI_PROFILE_NAME "wasm32"
#else
#define C6OS_LINUX_ABI_PROFILE C6OS_LINUX_ABI_PROFILE_HOST_REFERENCE
#define C6OS_LINUX_ABI_PROFILE_IS_WASM32 0
#define C6OS_LINUX_ABI_PROFILE_NAME "host-reference"
#endif

#if defined(__BYTE_ORDER__) && defined(__ORDER_LITTLE_ENDIAN__) && \
    (__BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__)
#error "c6os-linux-abi v0 is little-endian; big-endian hosts are not a profile"
#endif

/* ---------------------------------------------------------------------- */
/* Fixed-width ABI types                                                   */
/* ---------------------------------------------------------------------- */

typedef int8_t c6os_i8;
typedef uint8_t c6os_u8;
typedef int16_t c6os_i16;
typedef uint16_t c6os_u16;
typedef int32_t c6os_i32;
typedef uint32_t c6os_u32;
typedef int64_t c6os_i64;
typedef uint64_t c6os_u64;

/* v0 fixes size_t/ssize_t at 32 bits in every profile. */
typedef uint32_t c6os_size_t;
typedef int32_t c6os_ssize_t;

/* File offsets and time_t are 64-bit in v0 (time64 semantics). */
typedef int64_t c6os_off_t;
typedef int64_t c6os_loff_t;
typedef int64_t c6os_time_t;

typedef int32_t c6os_pid_t;
typedef int32_t c6os_fd_t;

/* One syscall argument word: 32-bit in the wasm32 profile, pointer-sized in
 * a native reference build.  Data structures never use this type.
 */
typedef uintptr_t c6os_word_t;

/* Guest linear-memory offset in the wasm32 profile (32-bit by contract). */
typedef uint32_t c6os_guest_ptr_t;

/* Result of c6os_linux_syscall(): the profile word sign-extended to 64 bits.
 * It is >= 0 on success and -errno on failure; use c6os_is_error().
 */
typedef int64_t c6os_ret_t;

_Static_assert(sizeof(c6os_u32) == 4, "c6os_u32 must be 32-bit");
_Static_assert(sizeof(c6os_i32) == 4, "c6os_i32 must be 32-bit");
_Static_assert(sizeof(c6os_u64) == 8, "c6os_u64 must be 64-bit");
_Static_assert(sizeof(c6os_size_t) == 4, "v0 size_t is fixed at 32-bit");
_Static_assert(sizeof(c6os_ssize_t) == 4, "v0 ssize_t is fixed at 32-bit");
_Static_assert(sizeof(c6os_off_t) == 8, "v0 off_t is fixed at 64-bit");
_Static_assert(sizeof(c6os_time_t) == 8, "v0 time_t is fixed at 64-bit");
_Static_assert(sizeof(c6os_word_t) == sizeof(void *),
               "the call word is pointer-sized");

#if C6OS_LINUX_ABI_PROFILE_IS_WASM32
_Static_assert(sizeof(void *) == 4, "wasm32 profile pointer must be 32-bit");
_Static_assert(sizeof(c6os_word_t) == 4, "wasm32 profile word must be 32-bit");
_Static_assert(sizeof(c6os_guest_ptr_t) == 4,
               "wasm32 profile guest offsets must be 32-bit");
#endif

/* ---------------------------------------------------------------------- */
/* Error convention                                                        */
/* ---------------------------------------------------------------------- */

/* Linux reserves errno values 1..4095; a word in [-4095, -1] is an error.
 * A 32-bit guest pointer in the upper half of linear memory sign-extends to a
 * negative 64-bit value below -4095, so it is not misclassified as an error.
 */
#define C6OS_MAX_ERRNO 4095

static inline int c6os_is_error(c6os_ret_t r)
{
    return r < 0 && r >= -(c6os_ret_t)C6OS_MAX_ERRNO;
}

/* Positive errno for an error result, 0 for a successful one. */
static inline int c6os_error_code(c6os_ret_t r)
{
    return c6os_is_error(r) ? (int)-r : 0;
}

/* Encode the failure result for `err`. */
#define C6OS_ERROR(err) ((c6os_ret_t)(-(c6os_ret_t)(err)))

/* Linux asm-generic errno values used by the v0 runtime.  The generic values
 * are identical on every Linux architecture; they are listed here so guest
 * code never includes a host <errno.h> to interpret a c6os error.
 */
enum c6os_errno {
    C6OS_EPERM = 1,
    C6OS_ENOENT = 2,
    C6OS_ESRCH = 3,
    C6OS_EINTR = 4,
    C6OS_EIO = 5,
    C6OS_E2BIG = 7,
    C6OS_ENOEXEC = 8,
    C6OS_EBADF = 9,
    C6OS_ECHILD = 10,
    C6OS_EAGAIN = 11,
    C6OS_ENOMEM = 12,
    C6OS_EACCES = 13,
    C6OS_EFAULT = 14,
    C6OS_EBUSY = 16,
    C6OS_EEXIST = 17,
    C6OS_EXDEV = 18,
    C6OS_ENODEV = 19,
    C6OS_ENOTDIR = 20,
    C6OS_EISDIR = 21,
    C6OS_EINVAL = 22,
    C6OS_ENFILE = 23,
    C6OS_EMFILE = 24,
    C6OS_ENOTTY = 25,
    C6OS_EFBIG = 27,
    C6OS_ENOSPC = 28,
    C6OS_ESPIPE = 29,
    C6OS_EROFS = 30,
    C6OS_EMLINK = 31,
    C6OS_EPIPE = 32,
    C6OS_ERANGE = 34,
    C6OS_ENAMETOOLONG = 36,
    C6OS_ENOSYS = 38,
    C6OS_ENOTEMPTY = 39,
    C6OS_ELOOP = 40,
    C6OS_EOVERFLOW = 75,
    C6OS_ENOTSOCK = 88,
    C6OS_EMSGSIZE = 90,
    C6OS_EPROTONOSUPPORT = 93,
    C6OS_ESOCKTNOSUPPORT = 94,
    C6OS_EOPNOTSUPP = 95,
    C6OS_EAFNOSUPPORT = 97,
    C6OS_EADDRINUSE = 98,
    C6OS_EADDRNOTAVAIL = 99,
    C6OS_ENETUNREACH = 101,
    C6OS_ECONNABORTED = 103,
    C6OS_ECONNRESET = 104,
    C6OS_ENOBUFS = 105,
    C6OS_EISCONN = 106,
    C6OS_ENOTCONN = 107,
    C6OS_ETIMEDOUT = 110,
    C6OS_ECONNREFUSED = 111,
    C6OS_EHOSTUNREACH = 113,
    C6OS_EINPROGRESS = 115,
};

/* ---------------------------------------------------------------------- */
/* Syscall numbers: asm-generic, used by tools/wasm-linux                  */
/* ---------------------------------------------------------------------- */

/*
 * The table below is the v0 number contract.  It is asm-generic, so these are
 * NOT the x86_64 Linux numbers.  On a 32-bit-time profile the `*_time64`
 * entries are the v0 entries; the legacy 32-bit-time forms are listed only so
 * the runtime alignment is explicit and must not be used by new code.
 */
enum c6os_syscall_nr {
    /* --- file descriptors and I/O ------------------------------------- */
    C6OS_NR_getcwd = 17,
    C6OS_NR_dup = 23,
    C6OS_NR_dup3 = 24,
    C6OS_NR_fcntl = 25,
    C6OS_NR_ioctl = 29,
    C6OS_NR_mkdirat = 34,
    C6OS_NR_unlinkat = 35,
    C6OS_NR_symlinkat = 36,
    C6OS_NR_renameat = 38,
    C6OS_NR_truncate = 45,
    C6OS_NR_ftruncate = 46,
    C6OS_NR_faccessat = 48,
    C6OS_NR_chdir = 49,
    C6OS_NR_fchdir = 50,
    C6OS_NR_openat = 56,
    C6OS_NR_close = 57,
    C6OS_NR_pipe2 = 59,
    C6OS_NR_getdents64 = 61,
    /* asm-generic number 62; the wasm32 profile uses musl's 5-argument
     * _llseek convention here (fd, high, low, result_ptr, whence). */
    C6OS_NR__llseek = 62,
    C6OS_NR_read = 63,
    C6OS_NR_write = 64,
    C6OS_NR_readv = 65,
    C6OS_NR_writev = 66,
    C6OS_NR_ppoll = 73,
    C6OS_NR_readlinkat = 78,
    C6OS_NR_newfstatat = 79,
    C6OS_NR_fstat = 80,
    C6OS_NR_fsync = 82,
    C6OS_NR_fdatasync = 83,
    C6OS_NR_utimensat = 88,
    C6OS_NR_faccessat2 = 439,

    /* --- process ------------------------------------------------------- */
    C6OS_NR_exit = 93,
    C6OS_NR_exit_group = 94,
    C6OS_NR_set_tid_address = 96,
    C6OS_NR_clone = 220,
    C6OS_NR_execve = 221,
    C6OS_NR_wait4 = 260,
    C6OS_NR_sched_yield = 124,
    C6OS_NR_getpid = 172,
    C6OS_NR_getppid = 173,
    C6OS_NR_getuid = 174,
    C6OS_NR_geteuid = 175,
    C6OS_NR_getgid = 176,
    C6OS_NR_getegid = 177,
    C6OS_NR_gettid = 178,
    C6OS_NR_prlimit64 = 261,

    /* --- time ---------------------------------------------------------- */
    /* Legacy 32-bit tv_sec form; not the v0 entry. */
    C6OS_NR_clock_gettime = 113,
    C6OS_NR_gettimeofday = 169,
    /* v0 time entries: 64-bit tv_sec. */
    C6OS_NR_clock_gettime64 = 403,
    C6OS_NR_utimensat_time64 = 412,
    C6OS_NR_ppoll_time64 = 414,

    /* --- memory -------------------------------------------------------- */
    C6OS_NR_brk = 214,
    C6OS_NR_munmap = 215,
    C6OS_NR_mmap = 222,
    C6OS_NR_mprotect = 226,

    /* --- signals ------------------------------------------------------- */
    C6OS_NR_kill = 129,
    C6OS_NR_tkill = 130,
    C6OS_NR_tgkill = 131,
    C6OS_NR_rt_sigaction = 134,
    C6OS_NR_rt_sigprocmask = 135,

    /* --- network ------------------------------------------------------- */
    C6OS_NR_socket = 198,
    C6OS_NR_socketpair = 199,
    C6OS_NR_bind = 200,
    C6OS_NR_listen = 201,
    C6OS_NR_accept = 202,
    C6OS_NR_connect = 203,
    C6OS_NR_getsockname = 204,
    C6OS_NR_getpeername = 205,
    C6OS_NR_sendto = 206,
    C6OS_NR_recvfrom = 207,
    C6OS_NR_setsockopt = 208,
    C6OS_NR_getsockopt = 209,
    C6OS_NR_shutdown = 210,
    C6OS_NR_sendmsg = 211,
    C6OS_NR_recvmsg = 212,

    /* --- misc ---------------------------------------------------------- */
    C6OS_NR_uname = 160,
    C6OS_NR_umask = 166,
    C6OS_NR_getrandom = 278,
    C6OS_NR_statx = 291, /* reserved: the current runtime answers -ENOSYS */

    /* --- wasm32 arch-specific (asm-generic 244 + n) -------------------- */
    C6OS_NR_arch_specific_syscall = 244,
    C6OS_NR_set_thread_area = 244,
    C6OS_NR_wasm_get_args = 245,
};

/* ---------------------------------------------------------------------- */
/* Fixed layout constants used by the probe and the runtime                */
/* ---------------------------------------------------------------------- */

/* openat flags (asm-generic / identical on Linux targets). */
enum c6os_open_flags {
    C6OS_O_RDONLY = 0,
    C6OS_O_WRONLY = 1,
    C6OS_O_RDWR = 2,
    C6OS_O_CREAT = 0100,
    C6OS_O_EXCL = 0200,
    C6OS_O_TRUNC = 01000,
    C6OS_O_APPEND = 02000,
    C6OS_O_NONBLOCK = 04000,
    C6OS_O_CLOEXEC = 02000000,
};

#define C6OS_AT_FDCWD (-100)

/* lseek whence values. */
enum c6os_seek_whence {
    C6OS_SEEK_SET = 0,
    C6OS_SEEK_CUR = 1,
    C6OS_SEEK_END = 2,
};

/* clockid_t values. */
enum c6os_clock_id {
    C6OS_CLOCK_REALTIME = 0,
    C6OS_CLOCK_MONOTONIC = 1,
};

/* Socket domain/type values used by socketpair. */
enum c6os_socket_const {
    C6OS_AF_UNIX = 1,
    C6OS_AF_INET = 2,
    C6OS_SOCK_STREAM = 1,
    C6OS_SOCK_DGRAM = 2,
};

/* auxv type values referenced by the startup contract. */
enum c6os_auxv_type {
    C6OS_AT_NULL = 0,
    C6OS_AT_PAGESZ = 6,
    C6OS_AT_RANDOM = 25,
};

/* ---------------------------------------------------------------------- */
/* Fixed structs                                                           */
/* ---------------------------------------------------------------------- */

/*
 * clock_gettime64(403) / gettimeofday(169) output.
 * 64-bit seconds, 32-bit sub-second field, explicit zeroed padding.  This is
 * exactly what musl's wasm32 `struct timespec`/`struct timeval` occupies and
 * what the runtime writes; the reserved word keeps the size and offsets
 * independent of the host's `long` width.
 */
struct c6os_timespec {
    c6os_time_t tv_sec;   /* offset 0  */
    c6os_i32 tv_nsec;     /* offset 8  */
    c6os_u32 reserved;    /* offset 12; must be zero on return */
};

struct c6os_timeval {
    c6os_time_t tv_sec;   /* offset 0  */
    c6os_i32 tv_usec;     /* offset 8  */
    c6os_u32 reserved;    /* offset 12; must be zero on return */
};

/* readv(65)/writev(66) element in the wasm32 profile. */
struct c6os_iovec32 {
    c6os_guest_ptr_t base; /* guest linear-memory offset */
    c6os_size_t len;
};

/* pipe2(59), socketpair(199) and the pty-pair host extension. */
struct c6os_fd_pair {
    c6os_fd_t fd[2];
};

/* struct sockaddr_in as accepted by bind/connect/sendto/recvfrom.
 * sin_family is host order, sin_port and sin_addr are network order.
 */
struct c6os_sockaddr_in {
    c6os_u16 sin_family;      /* offset 0  */
    c6os_u16 sin_port;        /* offset 2  */
    c6os_u32 sin_addr;        /* offset 4  */
    c6os_u8 sin_zero[8];      /* offset 8  */
};

/*
 * Startup handoff for the wasm32 profile: wasm_get_args(245, ptr, cap) fills
 * this header followed by argv[]/envp[] guest-offset arrays and the NUL
 * terminated strings, all inside the caller's buffer.
 *
 * Fields are 32-bit guest offsets even on a native reference build, so the
 * header layout is identical everywhere and can be asserted unconditionally.
 */
struct c6os_wasm_args {
    c6os_i32 len;             /* offset 0: total bytes used */
    c6os_i32 envc;            /* offset 4 */
    c6os_i32 argc;            /* offset 8 */
    c6os_guest_ptr_t argv;    /* offset 12: guest offset of char *argv[] */
    c6os_guest_ptr_t envp;    /* offset 16: guest offset of char *envp[] */
};

_Static_assert(sizeof(struct c6os_timespec) == 16,
               "c6os_timespec must stay 16 bytes");
_Static_assert(offsetof(struct c6os_timespec, tv_sec) == 0,
               "c6os_timespec.tv_sec must be at offset 0");
_Static_assert(offsetof(struct c6os_timespec, tv_nsec) == 8,
               "c6os_timespec.tv_nsec must be at offset 8");
_Static_assert(offsetof(struct c6os_timespec, reserved) == 12,
               "c6os_timespec.reserved must be at offset 12");

_Static_assert(sizeof(struct c6os_timeval) == 16,
               "c6os_timeval must stay 16 bytes");
_Static_assert(offsetof(struct c6os_timeval, tv_sec) == 0,
               "c6os_timeval.tv_sec must be at offset 0");
_Static_assert(offsetof(struct c6os_timeval, tv_usec) == 8,
               "c6os_timeval.tv_usec must be at offset 8");
_Static_assert(offsetof(struct c6os_timeval, reserved) == 12,
               "c6os_timeval.reserved must be at offset 12");

_Static_assert(sizeof(struct c6os_iovec32) == 8,
               "c6os_iovec32 must stay 8 bytes");
_Static_assert(offsetof(struct c6os_iovec32, base) == 0,
               "c6os_iovec32.base must be at offset 0");
_Static_assert(offsetof(struct c6os_iovec32, len) == 4,
               "c6os_iovec32.len must be at offset 4");

_Static_assert(sizeof(struct c6os_fd_pair) == 8,
               "c6os_fd_pair must stay 8 bytes");

_Static_assert(sizeof(struct c6os_sockaddr_in) == 16,
               "c6os_sockaddr_in must stay 16 bytes");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_family) == 0,
               "sin_family must be at offset 0");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_port) == 2,
               "sin_port must be at offset 2");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_addr) == 4,
               "sin_addr must be at offset 4");

_Static_assert(sizeof(struct c6os_wasm_args) == 20,
               "c6os_wasm_args header must stay 20 bytes");
_Static_assert(offsetof(struct c6os_wasm_args, len) == 0,
               "c6os_wasm_args.len must be at offset 0");
_Static_assert(offsetof(struct c6os_wasm_args, envc) == 4,
               "c6os_wasm_args.envc must be at offset 4");
_Static_assert(offsetof(struct c6os_wasm_args, argc) == 8,
               "c6os_wasm_args.argc must be at offset 8");
_Static_assert(offsetof(struct c6os_wasm_args, argv) == 12,
               "c6os_wasm_args.argv must be at offset 12");
_Static_assert(offsetof(struct c6os_wasm_args, envp) == 16,
               "c6os_wasm_args.envp must be at offset 16");

#endif /* C6OS_LINUX_ABI_H */
