/*
 * c6os-linux-abi v0 -- fixed byte contract.
 *
 * This header is the single source of truth for the c6os-linux-abi syscall
 * number table, the errno return convention, the fixed-width ABI types and
 * the fixed x86_64 syscall-buffer layouts.  See docs/c6os-linux-abi.md.
 *
 * Rules:
 *   - the basis is the **x86_64 Linux** syscall ABI, not wasm32's asm-generic
 *     table: read=0, write=1, openat=257, socket=41, mmap=9, gettid=186, ...
 *     `enum c6os_syscall_nr` below is the complete x86_64 table (Linux 6.12
 *     arch/x86/entry/syscalls/syscall_64.tbl, "common" + "64" rows).  The x32
 *     ABI (numbers 512+, ABI bit 0x40000000) is a different ABI and is absent;
 *   - little-endian only;
 *   - every syscall argument and the result are 64-bit words (the wasm32
 *     profile carries them as i64, never as two 32-bit halves).  A syscall
 *     returns >= 0 (value, fd, handle or guest pointer) or -errno;
 *   - the entry point is `linux.syscall(nr, a1..a6)`, seven 64-bit words; see
 *     c6os_linux_abi_call.h for the import declaration;
 *   - argument 1..6 are the x86_64 arguments 1..6 in the same order; nothing
 *     is reordered and no `_llseek` high/low convention exists;
 *   - all structs below are fixed-width and explicitly padded to the x64
 *     *kernel syscall buffer* layout (the bytes the kernel itself reads and
 *     writes), with `_Static_assert` on size and key offsets.  They are never
 *     the host libc's user-space structs (x64 libc `termios` is 60 bytes and
 *     `sigaction` 152 bytes; those are libc-side conversions);
 *   - pointers/offsets inside those structs occupy 8-byte slots.  In the wasm
 *     profile the value must be a zero-extended wasm linear-memory offset.
 *
 * `include/c6os/linux_abi.h` (the native x86_64 dispatcher) only aliases
 * `LX_SYS_*` to `C6OS_NR_*`; `tools/c6os-linux-abi/check-tables.mjs` verifies
 * this header, that alias file and the docs tables agree.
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

/* The only guest-visible syscall entry point. */
#define C6OS_LINUX_ABI_ENTRY_NAME "linux.syscall"
/* Loader/TLS extension, NOT a Linux syscall and NOT part of this ABI; kept
 * here only so the loader and the import-surface check share one spelling. */
#define C6OS_LINUX_ABI_THREAD_AREA_ENTRY_NAME "linux.get_thread_area"

/* ---------------------------------------------------------------------- */
/* Profile                                                                 */
/* ---------------------------------------------------------------------- */

#define C6OS_LINUX_ABI_PROFILE_WASM32 1
/* A native build is only a semantic reference for the probe; it is NOT a
 * c6os-linux-abi profile and no binary-compatibility promise attaches to it.
 */
#define C6OS_LINUX_ABI_PROFILE_HOST_REFERENCE 255

/* The ABI itself (numbers, word width, struct layouts) is identical in every
 * profile.  Only the call layer differs: wasm32 imports the function, the
 * host reference issues the native syscall instruction.
 */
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

/* x64 scalar widths: int=4, long=8, size_t=8, ssize_t=8, off_t=8, time_t=8. */
typedef uint64_t c6os_size_t;
typedef int64_t c6os_ssize_t;
typedef int64_t c6os_off_t;
typedef int64_t c6os_loff_t;
typedef int64_t c6os_time_t;

typedef int32_t c6os_pid_t;
typedef int32_t c6os_fd_t;
typedef int32_t c6os_clockid_t;

/* One syscall word: 64-bit everywhere.  The wasm32 import carries it as i64;
 * two 32-bit halves are never a valid way to pass or return a word.
 */
typedef uint64_t c6os_word_t;
typedef int64_t c6os_ret_t;
/* Syscall number slot: 64-bit, low 32 bits significant, high 32 bits zero. */
typedef uint64_t c6os_nr_t;

/* Guest linear-memory offset in an 8-byte ABI slot.  In the wasm32 profile
 * the value must be a zero-extended 32-bit offset (C6OS_GUEST_PTR_MAX);
 * anything wider or out of range is -EFAULT.
 */
typedef uint64_t c6os_guest_ptr_t;

#define C6OS_GUEST_PTR_MAX 0xffffffffull

_Static_assert(sizeof(c6os_u32) == 4, "c6os_u32 must be 32-bit");
_Static_assert(sizeof(c6os_i32) == 4, "c6os_i32 must be 32-bit");
_Static_assert(sizeof(c6os_u64) == 8, "c6os_u64 must be 64-bit");
_Static_assert(sizeof(c6os_size_t) == 8, "the ABI size_t is the x64 64-bit size_t");
_Static_assert(sizeof(c6os_ssize_t) == 8, "the ABI ssize_t is the x64 64-bit ssize_t");
_Static_assert(sizeof(c6os_off_t) == 8, "the ABI off_t is 64-bit");
_Static_assert(sizeof(c6os_time_t) == 8, "the ABI time_t is 64-bit");
_Static_assert(sizeof(c6os_word_t) == 8, "an ABI word slot is always 64-bit");
_Static_assert(sizeof(c6os_ret_t) == 8, "a syscall result is always 64-bit");
_Static_assert(sizeof(c6os_nr_t) == 8, "a syscall number slot is always 64-bit");
_Static_assert(sizeof(c6os_guest_ptr_t) == 8, "a guest pointer slot is always 64-bit");
_Static_assert(sizeof(long long) == 8, "the wasm import uses long long as the i64 slot");

/* ---------------------------------------------------------------------- */
/* Error convention                                                        */
/* ---------------------------------------------------------------------- */

/* Linux reserves errno values 1..4095; a word in [-4095, -1] is an error.  A
 * wasm guest pointer is a zero-extended 32-bit offset, so it is either small
 * and positive or >= 2^31: it is never mistaken for -errno.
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

/* ---------------------------------------------------------------------- */
/* Syscall numbers: the complete x86_64 Linux table                        */
/* ---------------------------------------------------------------------- */

/*
 * `syscall_64.tbl` name -> number, all of the "common" and "64" rows.  Names
 * are the kernel's own (`newfstatat`, not `fstatat64`; `umount2`, not
 * `umount`), so `C6OS_NR_openat == 257` and `C6OS_NR_read == 0` are readable
 * straight from the kernel table.
 *
 * The machine-readable twin is tools/c6os-linux-abi/linux-x64-table.mjs.
 * check-tables.mjs compares the two in BOTH directions: adding, removing or
 * renumbering an entry here without the same change there (and vice versa)
 * fails the gate.  `LX_SYS_*` in include/c6os/linux_abi.h is generated from
 * this enum and carries no numbers of its own.
 */
enum c6os_syscall_nr {
    C6OS_NR_read                    = 0,
    C6OS_NR_write                   = 1,
    C6OS_NR_open                    = 2,
    C6OS_NR_close                   = 3,
    C6OS_NR_stat                    = 4,
    C6OS_NR_fstat                   = 5,
    C6OS_NR_lstat                   = 6,
    C6OS_NR_poll                    = 7,
    C6OS_NR_lseek                   = 8,
    C6OS_NR_mmap                    = 9,
    C6OS_NR_mprotect                = 10,
    C6OS_NR_munmap                  = 11,
    C6OS_NR_brk                     = 12,
    C6OS_NR_rt_sigaction            = 13,
    C6OS_NR_rt_sigprocmask          = 14,
    C6OS_NR_rt_sigreturn            = 15,
    C6OS_NR_ioctl                   = 16,
    C6OS_NR_pread64                 = 17,
    C6OS_NR_pwrite64                = 18,
    C6OS_NR_readv                   = 19,
    C6OS_NR_writev                  = 20,
    C6OS_NR_access                  = 21,
    C6OS_NR_pipe                    = 22,
    C6OS_NR_select                  = 23,
    C6OS_NR_sched_yield             = 24,
    C6OS_NR_mremap                  = 25,
    C6OS_NR_msync                   = 26,
    C6OS_NR_mincore                 = 27,
    C6OS_NR_madvise                 = 28,
    C6OS_NR_shmget                  = 29,
    C6OS_NR_shmat                   = 30,
    C6OS_NR_shmctl                  = 31,
    C6OS_NR_dup                     = 32,
    C6OS_NR_dup2                    = 33,
    C6OS_NR_pause                   = 34,
    C6OS_NR_nanosleep               = 35,
    C6OS_NR_getitimer               = 36,
    C6OS_NR_alarm                   = 37,
    C6OS_NR_setitimer               = 38,
    C6OS_NR_getpid                  = 39,
    C6OS_NR_sendfile                = 40,
    C6OS_NR_socket                  = 41,
    C6OS_NR_connect                 = 42,
    C6OS_NR_accept                  = 43,
    C6OS_NR_sendto                  = 44,
    C6OS_NR_recvfrom                = 45,
    C6OS_NR_sendmsg                 = 46,
    C6OS_NR_recvmsg                 = 47,
    C6OS_NR_shutdown                = 48,
    C6OS_NR_bind                    = 49,
    C6OS_NR_listen                  = 50,
    C6OS_NR_getsockname             = 51,
    C6OS_NR_getpeername             = 52,
    C6OS_NR_socketpair              = 53,
    C6OS_NR_setsockopt              = 54,
    C6OS_NR_getsockopt              = 55,
    C6OS_NR_clone                   = 56,
    C6OS_NR_fork                    = 57,
    C6OS_NR_vfork                   = 58,
    C6OS_NR_execve                  = 59,
    C6OS_NR_exit                    = 60,
    C6OS_NR_wait4                   = 61,
    C6OS_NR_kill                    = 62,
    C6OS_NR_uname                   = 63,
    C6OS_NR_semget                  = 64,
    C6OS_NR_semop                   = 65,
    C6OS_NR_semctl                  = 66,
    C6OS_NR_shmdt                   = 67,
    C6OS_NR_msgget                  = 68,
    C6OS_NR_msgsnd                  = 69,
    C6OS_NR_msgrcv                  = 70,
    C6OS_NR_msgctl                  = 71,
    C6OS_NR_fcntl                   = 72,
    C6OS_NR_flock                   = 73,
    C6OS_NR_fsync                   = 74,
    C6OS_NR_fdatasync               = 75,
    C6OS_NR_truncate                = 76,
    C6OS_NR_ftruncate               = 77,
    C6OS_NR_getdents                = 78,
    C6OS_NR_getcwd                  = 79,
    C6OS_NR_chdir                   = 80,
    C6OS_NR_fchdir                  = 81,
    C6OS_NR_rename                  = 82,
    C6OS_NR_mkdir                   = 83,
    C6OS_NR_rmdir                   = 84,
    C6OS_NR_creat                   = 85,
    C6OS_NR_link                    = 86,
    C6OS_NR_unlink                  = 87,
    C6OS_NR_symlink                 = 88,
    C6OS_NR_readlink                = 89,
    C6OS_NR_chmod                   = 90,
    C6OS_NR_fchmod                  = 91,
    C6OS_NR_chown                   = 92,
    C6OS_NR_fchown                  = 93,
    C6OS_NR_lchown                  = 94,
    C6OS_NR_umask                   = 95,
    C6OS_NR_gettimeofday            = 96,
    C6OS_NR_getrlimit               = 97,
    C6OS_NR_getrusage               = 98,
    C6OS_NR_sysinfo                 = 99,
    C6OS_NR_times                   = 100,
    C6OS_NR_ptrace                  = 101,
    C6OS_NR_getuid                  = 102,
    C6OS_NR_syslog                  = 103,
    C6OS_NR_getgid                  = 104,
    C6OS_NR_setuid                  = 105,
    C6OS_NR_setgid                  = 106,
    C6OS_NR_geteuid                 = 107,
    C6OS_NR_getegid                 = 108,
    C6OS_NR_setpgid                 = 109,
    C6OS_NR_getppid                 = 110,
    C6OS_NR_getpgrp                 = 111,
    C6OS_NR_setsid                  = 112,
    C6OS_NR_setreuid                = 113,
    C6OS_NR_setregid                = 114,
    C6OS_NR_getgroups               = 115,
    C6OS_NR_setgroups               = 116,
    C6OS_NR_setresuid               = 117,
    C6OS_NR_getresuid               = 118,
    C6OS_NR_setresgid               = 119,
    C6OS_NR_getresgid               = 120,
    C6OS_NR_getpgid                 = 121,
    C6OS_NR_setfsuid                = 122,
    C6OS_NR_setfsgid                = 123,
    C6OS_NR_getsid                  = 124,
    C6OS_NR_capget                  = 125,
    C6OS_NR_capset                  = 126,
    C6OS_NR_rt_sigpending           = 127,
    C6OS_NR_rt_sigtimedwait         = 128,
    C6OS_NR_rt_sigqueueinfo         = 129,
    C6OS_NR_rt_sigsuspend           = 130,
    C6OS_NR_sigaltstack             = 131,
    C6OS_NR_utime                   = 132,
    C6OS_NR_mknod                   = 133,
    C6OS_NR_uselib                  = 134,
    C6OS_NR_personality             = 135,
    C6OS_NR_ustat                   = 136,
    C6OS_NR_statfs                  = 137,
    C6OS_NR_fstatfs                 = 138,
    C6OS_NR_sysfs                   = 139,
    C6OS_NR_getpriority             = 140,
    C6OS_NR_setpriority             = 141,
    C6OS_NR_sched_setparam          = 142,
    C6OS_NR_sched_getparam          = 143,
    C6OS_NR_sched_setscheduler      = 144,
    C6OS_NR_sched_getscheduler      = 145,
    C6OS_NR_sched_get_priority_max  = 146,
    C6OS_NR_sched_get_priority_min  = 147,
    C6OS_NR_sched_rr_get_interval   = 148,
    C6OS_NR_mlock                   = 149,
    C6OS_NR_munlock                 = 150,
    C6OS_NR_mlockall                = 151,
    C6OS_NR_munlockall              = 152,
    C6OS_NR_vhangup                 = 153,
    C6OS_NR_modify_ldt              = 154,
    C6OS_NR_pivot_root              = 155,
    C6OS_NR__sysctl                 = 156,
    C6OS_NR_prctl                   = 157,
    C6OS_NR_arch_prctl              = 158,
    C6OS_NR_adjtimex                = 159,
    C6OS_NR_setrlimit               = 160,
    C6OS_NR_chroot                  = 161,
    C6OS_NR_sync                    = 162,
    C6OS_NR_acct                    = 163,
    C6OS_NR_settimeofday            = 164,
    C6OS_NR_mount                   = 165,
    C6OS_NR_umount2                 = 166,
    C6OS_NR_swapon                  = 167,
    C6OS_NR_swapoff                 = 168,
    C6OS_NR_reboot                  = 169,
    C6OS_NR_sethostname             = 170,
    C6OS_NR_setdomainname           = 171,
    C6OS_NR_iopl                    = 172,
    C6OS_NR_ioperm                  = 173,
    C6OS_NR_create_module           = 174,
    C6OS_NR_init_module             = 175,
    C6OS_NR_delete_module           = 176,
    C6OS_NR_get_kernel_syms         = 177,
    C6OS_NR_query_module            = 178,
    C6OS_NR_quotactl                = 179,
    C6OS_NR_nfsservctl              = 180,
    C6OS_NR_getpmsg                 = 181,
    C6OS_NR_putpmsg                 = 182,
    C6OS_NR_afs_syscall             = 183,
    C6OS_NR_tuxcall                 = 184,
    C6OS_NR_security                = 185,
    C6OS_NR_gettid                  = 186,
    C6OS_NR_readahead               = 187,
    C6OS_NR_setxattr                = 188,
    C6OS_NR_lsetxattr               = 189,
    C6OS_NR_fsetxattr               = 190,
    C6OS_NR_getxattr                = 191,
    C6OS_NR_lgetxattr               = 192,
    C6OS_NR_fgetxattr               = 193,
    C6OS_NR_listxattr               = 194,
    C6OS_NR_llistxattr              = 195,
    C6OS_NR_flistxattr              = 196,
    C6OS_NR_removexattr             = 197,
    C6OS_NR_lremovexattr            = 198,
    C6OS_NR_fremovexattr            = 199,
    C6OS_NR_tkill                   = 200,
    C6OS_NR_time                    = 201,
    C6OS_NR_futex                   = 202,
    C6OS_NR_sched_setaffinity       = 203,
    C6OS_NR_sched_getaffinity       = 204,
    C6OS_NR_set_thread_area         = 205,
    C6OS_NR_io_setup                = 206,
    C6OS_NR_io_destroy              = 207,
    C6OS_NR_io_getevents            = 208,
    C6OS_NR_io_submit               = 209,
    C6OS_NR_io_cancel               = 210,
    C6OS_NR_get_thread_area         = 211,
    C6OS_NR_lookup_dcookie          = 212,
    C6OS_NR_epoll_create            = 213,
    C6OS_NR_epoll_ctl_old           = 214,
    C6OS_NR_epoll_wait_old          = 215,
    C6OS_NR_remap_file_pages        = 216,
    C6OS_NR_getdents64              = 217,
    C6OS_NR_set_tid_address         = 218,
    C6OS_NR_restart_syscall         = 219,
    C6OS_NR_semtimedop              = 220,
    C6OS_NR_fadvise64               = 221,
    C6OS_NR_timer_create            = 222,
    C6OS_NR_timer_settime           = 223,
    C6OS_NR_timer_gettime           = 224,
    C6OS_NR_timer_getoverrun        = 225,
    C6OS_NR_timer_delete            = 226,
    C6OS_NR_clock_settime           = 227,
    C6OS_NR_clock_gettime           = 228,
    C6OS_NR_clock_getres            = 229,
    C6OS_NR_clock_nanosleep         = 230,
    C6OS_NR_exit_group              = 231,
    C6OS_NR_epoll_wait              = 232,
    C6OS_NR_epoll_ctl               = 233,
    C6OS_NR_tgkill                  = 234,
    C6OS_NR_utimes                  = 235,
    C6OS_NR_vserver                 = 236,
    C6OS_NR_mbind                   = 237,
    C6OS_NR_set_mempolicy           = 238,
    C6OS_NR_get_mempolicy           = 239,
    C6OS_NR_mq_open                 = 240,
    C6OS_NR_mq_unlink               = 241,
    C6OS_NR_mq_timedsend            = 242,
    C6OS_NR_mq_timedreceive         = 243,
    C6OS_NR_mq_notify               = 244,
    C6OS_NR_mq_getsetattr           = 245,
    C6OS_NR_kexec_load              = 246,
    C6OS_NR_waitid                  = 247,
    C6OS_NR_add_key                 = 248,
    C6OS_NR_request_key             = 249,
    C6OS_NR_keyctl                  = 250,
    C6OS_NR_ioprio_set              = 251,
    C6OS_NR_ioprio_get              = 252,
    C6OS_NR_inotify_init            = 253,
    C6OS_NR_inotify_add_watch       = 254,
    C6OS_NR_inotify_rm_watch        = 255,
    C6OS_NR_migrate_pages           = 256,
    C6OS_NR_openat                  = 257,
    C6OS_NR_mkdirat                 = 258,
    C6OS_NR_mknodat                 = 259,
    C6OS_NR_fchownat                = 260,
    C6OS_NR_futimesat               = 261,
    C6OS_NR_newfstatat              = 262,
    C6OS_NR_unlinkat                = 263,
    C6OS_NR_renameat                = 264,
    C6OS_NR_linkat                  = 265,
    C6OS_NR_symlinkat               = 266,
    C6OS_NR_readlinkat              = 267,
    C6OS_NR_fchmodat                = 268,
    C6OS_NR_faccessat               = 269,
    C6OS_NR_pselect6                = 270,
    C6OS_NR_ppoll                   = 271,
    C6OS_NR_unshare                 = 272,
    C6OS_NR_set_robust_list         = 273,
    C6OS_NR_get_robust_list         = 274,
    C6OS_NR_splice                  = 275,
    C6OS_NR_tee                     = 276,
    C6OS_NR_sync_file_range         = 277,
    C6OS_NR_vmsplice                = 278,
    C6OS_NR_move_pages              = 279,
    C6OS_NR_utimensat               = 280,
    C6OS_NR_epoll_pwait             = 281,
    C6OS_NR_signalfd                = 282,
    C6OS_NR_timerfd_create          = 283,
    C6OS_NR_eventfd                 = 284,
    C6OS_NR_fallocate               = 285,
    C6OS_NR_timerfd_settime         = 286,
    C6OS_NR_timerfd_gettime         = 287,
    C6OS_NR_accept4                 = 288,
    C6OS_NR_signalfd4               = 289,
    C6OS_NR_eventfd2                = 290,
    C6OS_NR_epoll_create1           = 291,
    C6OS_NR_dup3                    = 292,
    C6OS_NR_pipe2                   = 293,
    C6OS_NR_inotify_init1           = 294,
    C6OS_NR_preadv                  = 295,
    C6OS_NR_pwritev                 = 296,
    C6OS_NR_rt_tgsigqueueinfo       = 297,
    C6OS_NR_perf_event_open         = 298,
    C6OS_NR_recvmmsg                = 299,
    C6OS_NR_fanotify_init           = 300,
    C6OS_NR_fanotify_mark           = 301,
    C6OS_NR_prlimit64               = 302,
    C6OS_NR_name_to_handle_at       = 303,
    C6OS_NR_open_by_handle_at       = 304,
    C6OS_NR_clock_adjtime           = 305,
    C6OS_NR_syncfs                  = 306,
    C6OS_NR_sendmmsg                = 307,
    C6OS_NR_setns                   = 308,
    C6OS_NR_getcpu                  = 309,
    C6OS_NR_process_vm_readv        = 310,
    C6OS_NR_process_vm_writev       = 311,
    C6OS_NR_kcmp                    = 312,
    C6OS_NR_finit_module            = 313,
    C6OS_NR_sched_setattr           = 314,
    C6OS_NR_sched_getattr           = 315,
    C6OS_NR_renameat2               = 316,
    C6OS_NR_seccomp                 = 317,
    C6OS_NR_getrandom               = 318,
    C6OS_NR_memfd_create            = 319,
    C6OS_NR_kexec_file_load         = 320,
    C6OS_NR_bpf                     = 321,
    C6OS_NR_execveat                = 322,
    C6OS_NR_userfaultfd             = 323,
    C6OS_NR_membarrier              = 324,
    C6OS_NR_mlock2                  = 325,
    C6OS_NR_copy_file_range         = 326,
    C6OS_NR_preadv2                 = 327,
    C6OS_NR_pwritev2                = 328,
    C6OS_NR_pkey_mprotect           = 329,
    C6OS_NR_pkey_alloc              = 330,
    C6OS_NR_pkey_free               = 331,
    C6OS_NR_statx                   = 332,
    C6OS_NR_io_pgetevents           = 333,
    C6OS_NR_rseq                    = 334,
    C6OS_NR_uretprobe               = 335,
    C6OS_NR_pidfd_send_signal       = 424,
    C6OS_NR_io_uring_setup          = 425,
    C6OS_NR_io_uring_enter          = 426,
    C6OS_NR_io_uring_register       = 427,
    C6OS_NR_open_tree               = 428,
    C6OS_NR_move_mount              = 429,
    C6OS_NR_fsopen                  = 430,
    C6OS_NR_fsconfig                = 431,
    C6OS_NR_fsmount                 = 432,
    C6OS_NR_fspick                  = 433,
    C6OS_NR_pidfd_open              = 434,
    C6OS_NR_clone3                  = 435,
    C6OS_NR_close_range             = 436,
    C6OS_NR_openat2                 = 437,
    C6OS_NR_pidfd_getfd             = 438,
    C6OS_NR_faccessat2              = 439,
    C6OS_NR_process_madvise         = 440,
    C6OS_NR_epoll_pwait2            = 441,
    C6OS_NR_mount_setattr           = 442,
    C6OS_NR_quotactl_fd             = 443,
    C6OS_NR_landlock_create_ruleset = 444,
    C6OS_NR_landlock_add_rule       = 445,
    C6OS_NR_landlock_restrict_self  = 446,
    C6OS_NR_memfd_secret            = 447,
    C6OS_NR_process_mrelease        = 448,
    C6OS_NR_futex_waitv             = 449,
    C6OS_NR_set_mempolicy_home_node = 450,
    C6OS_NR_cachestat               = 451,
    C6OS_NR_fchmodat2               = 452,
    C6OS_NR_map_shadow_stack        = 453,
    C6OS_NR_futex_wake              = 454,
    C6OS_NR_futex_wait              = 455,
    C6OS_NR_futex_requeue           = 456,
    C6OS_NR_statmount               = 457,
    C6OS_NR_listmount               = 458,
    C6OS_NR_lsm_get_self_attr       = 459,
    C6OS_NR_lsm_set_self_attr       = 460,
    C6OS_NR_lsm_list_modules        = 461,
    C6OS_NR_mseal                   = 462,
};

/* ---------------------------------------------------------------------- */
/* errno values (x86_64 Linux numbers)                                     */
/* ---------------------------------------------------------------------- */

/* Values 1..133 as defined by x86_64 Linux; there is no 41 and no 58.  A
 * syscall failure returns -C6OS_E*, so guest code never includes a host
 * <errno.h> to interpret a c6os result.
 */
enum c6os_errno {
    C6OS_EPERM            = 1,
    C6OS_ENOENT           = 2,
    C6OS_ESRCH            = 3,
    C6OS_EINTR            = 4,
    C6OS_EIO              = 5,
    C6OS_ENXIO            = 6,
    C6OS_E2BIG            = 7,
    C6OS_ENOEXEC          = 8,
    C6OS_EBADF            = 9,
    C6OS_ECHILD           = 10,
    C6OS_EAGAIN           = 11,
    C6OS_ENOMEM           = 12,
    C6OS_EACCES           = 13,
    C6OS_EFAULT           = 14,
    C6OS_ENOTBLK          = 15,
    C6OS_EBUSY            = 16,
    C6OS_EEXIST           = 17,
    C6OS_EXDEV            = 18,
    C6OS_ENODEV           = 19,
    C6OS_ENOTDIR          = 20,
    C6OS_EISDIR           = 21,
    C6OS_EINVAL           = 22,
    C6OS_ENFILE           = 23,
    C6OS_EMFILE           = 24,
    C6OS_ENOTTY           = 25,
    C6OS_ETXTBSY          = 26,
    C6OS_EFBIG            = 27,
    C6OS_ENOSPC           = 28,
    C6OS_ESPIPE           = 29,
    C6OS_EROFS            = 30,
    C6OS_EMLINK           = 31,
    C6OS_EPIPE            = 32,
    C6OS_EDOM             = 33,
    C6OS_ERANGE           = 34,
    C6OS_EDEADLK          = 35,
    C6OS_ENAMETOOLONG     = 36,
    C6OS_ENOLCK           = 37,
    C6OS_ENOSYS           = 38,
    C6OS_ENOTEMPTY        = 39,
    C6OS_ELOOP            = 40,
    C6OS_ENOMSG           = 42,
    C6OS_EIDRM            = 43,
    C6OS_ECHRNG           = 44,
    C6OS_EL2NSYNC         = 45,
    C6OS_EL3HLT           = 46,
    C6OS_EL3RST           = 47,
    C6OS_ELNRNG           = 48,
    C6OS_EUNATCH          = 49,
    C6OS_ENOCSI           = 50,
    C6OS_EL2HLT           = 51,
    C6OS_EBADE            = 52,
    C6OS_EBADR            = 53,
    C6OS_EXFULL           = 54,
    C6OS_ENOANO           = 55,
    C6OS_EBADRQC          = 56,
    C6OS_EBADSLT          = 57,
    C6OS_EBFONT           = 59,
    C6OS_ENOSTR           = 60,
    C6OS_ENODATA          = 61,
    C6OS_ETIME            = 62,
    C6OS_ENOSR            = 63,
    C6OS_ENONET           = 64,
    C6OS_ENOPKG           = 65,
    C6OS_EREMOTE          = 66,
    C6OS_ENOLINK          = 67,
    C6OS_EADV             = 68,
    C6OS_ESRMNT           = 69,
    C6OS_ECOMM            = 70,
    C6OS_EPROTO           = 71,
    C6OS_EMULTIHOP        = 72,
    C6OS_EDOTDOT          = 73,
    C6OS_EBADMSG          = 74,
    C6OS_EOVERFLOW        = 75,
    C6OS_ENOTUNIQ         = 76,
    C6OS_EBADFD           = 77,
    C6OS_EREMCHG          = 78,
    C6OS_ELIBACC          = 79,
    C6OS_ELIBBAD          = 80,
    C6OS_ELIBSCN          = 81,
    C6OS_ELIBMAX          = 82,
    C6OS_ELIBEXEC         = 83,
    C6OS_EILSEQ           = 84,
    C6OS_ERESTART         = 85,
    C6OS_ESTRPIPE         = 86,
    C6OS_EUSERS           = 87,
    C6OS_ENOTSOCK         = 88,
    C6OS_EDESTADDRREQ     = 89,
    C6OS_EMSGSIZE         = 90,
    C6OS_EPROTOTYPE       = 91,
    C6OS_ENOPROTOOPT      = 92,
    C6OS_EPROTONOSUPPORT  = 93,
    C6OS_ESOCKTNOSUPPORT  = 94,
    C6OS_EOPNOTSUPP       = 95,
    C6OS_EPFNOSUPPORT     = 96,
    C6OS_EAFNOSUPPORT     = 97,
    C6OS_EADDRINUSE       = 98,
    C6OS_EADDRNOTAVAIL    = 99,
    C6OS_ENETDOWN         = 100,
    C6OS_ENETUNREACH      = 101,
    C6OS_ENETRESET        = 102,
    C6OS_ECONNABORTED     = 103,
    C6OS_ECONNRESET       = 104,
    C6OS_ENOBUFS          = 105,
    C6OS_EISCONN          = 106,
    C6OS_ENOTCONN         = 107,
    C6OS_ESHUTDOWN        = 108,
    C6OS_ETOOMANYREFS     = 109,
    C6OS_ETIMEDOUT        = 110,
    C6OS_ECONNREFUSED     = 111,
    C6OS_EHOSTDOWN        = 112,
    C6OS_EHOSTUNREACH     = 113,
    C6OS_EALREADY         = 114,
    C6OS_EINPROGRESS      = 115,
    C6OS_ESTALE           = 116,
    C6OS_EUCLEAN          = 117,
    C6OS_ENOTNAM          = 118,
    C6OS_ENAVAIL          = 119,
    C6OS_EISNAM           = 120,
    C6OS_EREMOTEIO        = 121,
    C6OS_EDQUOT           = 122,
    C6OS_ENOMEDIUM        = 123,
    C6OS_EMEDIUMTYPE      = 124,
    C6OS_ECANCELED        = 125,
    C6OS_ENOKEY           = 126,
    C6OS_EKEYEXPIRED      = 127,
    C6OS_EKEYREVOKED      = 128,
    C6OS_EKEYREJECTED     = 129,
    C6OS_EOWNERDEAD       = 130,
    C6OS_ENOTRECOVERABLE  = 131,
    C6OS_ERFKILL          = 132,
    C6OS_EHWPOISON        = 133,
};

/* ---------------------------------------------------------------------- */
/* open(2)/openat(2) flags                                                 */
/* ---------------------------------------------------------------------- */

/* x86_64 values.  O_LARGEFILE is 0 on x64 (there is no 32-bit off_t form). */
#define C6OS_O_ACCMODE 00000003
#define C6OS_O_RDONLY 00000000
#define C6OS_O_WRONLY 00000001
#define C6OS_O_RDWR 00000002
#define C6OS_O_CREAT 00000100
#define C6OS_O_EXCL 00000200
#define C6OS_O_NOCTTY 00000400
#define C6OS_O_TRUNC 00001000
#define C6OS_O_APPEND 00002000
#define C6OS_O_NONBLOCK 00004000
#define C6OS_O_DSYNC 00010000
#define C6OS_O_ASYNC 00020000
#define C6OS_O_DIRECT 00040000
#define C6OS_O_LARGEFILE 0
#define C6OS_O_DIRECTORY 00200000
#define C6OS_O_NOFOLLOW 00400000
#define C6OS_O_NOATIME 01000000
#define C6OS_O_CLOEXEC 02000000
#define C6OS_O_SYNC 04010000
#define C6OS_O_PATH 010000000
#define C6OS_O_TMPFILE 020200000

/* ---------------------------------------------------------------------- */
/* *at(2) flags and AT_FDCWD                                               */
/* ---------------------------------------------------------------------- */

/* AT_FDCWD is a signed 64-bit -100, sign-extended into the word slot. */
#define C6OS_AT_FDCWD (-100)
#define C6OS_AT_SYMLINK_NOFOLLOW 0x100
/* fchownat(260)/faccessat2(439) access check: same value, different call. */
#define C6OS_AT_EACCESS 0x200
/* unlinkat(263): remove a directory instead of a file. */
#define C6OS_AT_REMOVEDIR 0x200
#define C6OS_AT_SYMLINK_FOLLOW 0x400
#define C6OS_AT_NO_AUTOMOUNT 0x800
#define C6OS_AT_EMPTY_PATH 0x1000

/* ---------------------------------------------------------------------- */
/* lseek(8) whence values                                                  */
/* ---------------------------------------------------------------------- */

enum c6os_seek_whence {
    C6OS_SEEK_SET = 0,
    C6OS_SEEK_CUR = 1,
    C6OS_SEEK_END = 2,
    C6OS_SEEK_DATA = 3,
    C6OS_SEEK_HOLE = 4,
};

/* ---------------------------------------------------------------------- */
/* clockid_t values (clock_gettime(228))                                   */
/* ---------------------------------------------------------------------- */

enum c6os_clock_id {
    C6OS_CLOCK_REALTIME = 0,
    C6OS_CLOCK_MONOTONIC = 1,
    C6OS_CLOCK_PROCESS_CPUTIME_ID = 2,
    C6OS_CLOCK_THREAD_CPUTIME_ID = 3,
    C6OS_CLOCK_MONOTONIC_RAW = 4,
    C6OS_CLOCK_REALTIME_COARSE = 5,
    C6OS_CLOCK_MONOTONIC_COARSE = 6,
    C6OS_CLOCK_BOOTTIME = 7,
    C6OS_CLOCK_REALTIME_ALARM = 8,
    C6OS_CLOCK_BOOTTIME_ALARM = 9,
};

/* ---------------------------------------------------------------------- */
/* Socket constants used by the AF_INET/AF_UNIX subset                     */
/* ---------------------------------------------------------------------- */

enum c6os_address_family {
    C6OS_AF_UNSPEC = 0,
    C6OS_AF_UNIX = 1,
    C6OS_AF_INET = 2,
    C6OS_AF_INET6 = 10,
    C6OS_AF_NETLINK = 16,
};

enum c6os_socket_type {
    C6OS_SOCK_STREAM = 1,
    C6OS_SOCK_DGRAM = 2,
    C6OS_SOCK_RAW = 3,
};

#define C6OS_SOCK_CLOEXEC 02000000
#define C6OS_SOCK_NONBLOCK 00004000

#define C6OS_SOL_SOCKET 1
#define C6OS_SO_REUSEADDR 2
#define C6OS_SO_TYPE 3
#define C6OS_SO_ERROR 4
#define C6OS_SO_SNDBUF 7
#define C6OS_SO_RCVBUF 8
#define C6OS_SO_KEEPALIVE 9
#define C6OS_SO_LINGER 13
#define C6OS_SO_REUSEPORT 15
#define C6OS_SO_RCVTIMEO 20
#define C6OS_SO_SNDTIMEO 21

#define C6OS_IPPROTO_TCP 6
#define C6OS_TCP_NODELAY 1

#define C6OS_SHUT_RD 0
#define C6OS_SHUT_WR 1
#define C6OS_SHUT_RDWR 2

/* send/recv flags (x86_64 values). */
#define C6OS_MSG_OOB 0x01
#define C6OS_MSG_PEEK 0x02
#define C6OS_MSG_DONTROUTE 0x04
#define C6OS_MSG_CTRUNC 0x08
#define C6OS_MSG_TRUNC 0x20
#define C6OS_MSG_DONTWAIT 0x40
#define C6OS_MSG_EOR 0x80
#define C6OS_MSG_WAITALL 0x100
#define C6OS_MSG_ERRQUEUE 0x2000
#define C6OS_MSG_NOSIGNAL 0x4000
#define C6OS_MSG_MORE 0x8000
#define C6OS_MSG_CMSG_CLOEXEC 0x40000000

/* ---------------------------------------------------------------------- */
/* poll(2)/ppoll(271) events (struct c6os_pollfd.revents)                  */
/* ---------------------------------------------------------------------- */

#define C6OS_POLLIN 0x0001
#define C6OS_POLLPRI 0x0002
#define C6OS_POLLOUT 0x0004
#define C6OS_POLLERR 0x0008
#define C6OS_POLLHUP 0x0010
#define C6OS_POLLNVAL 0x0020
#define C6OS_POLLRDNORM 0x0040
#define C6OS_POLLRDBAND 0x0080
#define C6OS_POLLWRNORM 0x0100
#define C6OS_POLLWRBAND 0x0200

/* ---------------------------------------------------------------------- */
/* Signals (rt_sigaction(13)/rt_sigprocmask(14)/kill(62)/tkill(200))       */
/* ---------------------------------------------------------------------- */

enum c6os_signal {
    C6OS_SIGHUP = 1,
    C6OS_SIGINT = 2,
    C6OS_SIGQUIT = 3,
    C6OS_SIGILL = 4,
    C6OS_SIGTRAP = 5,
    C6OS_SIGABRT = 6,
    C6OS_SIGBUS = 7,
    C6OS_SIGFPE = 8,
    C6OS_SIGKILL = 9,
    C6OS_SIGUSR1 = 10,
    C6OS_SIGSEGV = 11,
    C6OS_SIGUSR2 = 12,
    C6OS_SIGPIPE = 13,
    C6OS_SIGALRM = 14,
    C6OS_SIGTERM = 15,
    C6OS_SIGSTKFLT = 16,
    C6OS_SIGCHLD = 17,
    C6OS_SIGCONT = 18,
    C6OS_SIGSTOP = 19,
    C6OS_SIGTSTP = 20,
    C6OS_SIGTTIN = 21,
    C6OS_SIGTTOU = 22,
    C6OS_SIGURG = 23,
    C6OS_SIGXCPU = 24,
    C6OS_SIGXFSZ = 25,
    C6OS_SIGVTALRM = 26,
    C6OS_SIGPROF = 27,
    C6OS_SIGWINCH = 28,
    C6OS_SIGIO = 29,
    C6OS_SIGPWR = 30,
    C6OS_SIGSYS = 31,
};

/* handler special values. */
#define C6OS_SIG_DFL 0ull
#define C6OS_SIG_IGN 1ull

/* rt_sigaction(13) flags.  C6OS_SA_RESTORER is x86_64-specific: the kernel
 * honours act->restorer only when this flag is set.
 */
#define C6OS_SA_NOCLDSTOP 0x00000001u
#define C6OS_SA_NOCLDWAIT 0x00000002u
#define C6OS_SA_SIGINFO 0x00000004u
#define C6OS_SA_RESTORER 0x04000000u
#define C6OS_SA_ONSTACK 0x08000000u
#define C6OS_SA_RESTART 0x10000000u
#define C6OS_SA_NODEFER 0x40000000u
#define C6OS_SA_RESETHAND 0x80000000u
#define C6OS_SA_NOMASK C6OS_SA_NODEFER
#define C6OS_SA_ONESHOT C6OS_SA_RESETHAND

/* rt_sigprocmask(14) `how` values. */
#define C6OS_SIG_BLOCK 0
#define C6OS_SIG_UNBLOCK 1
#define C6OS_SIG_SETMASK 2

/* rt_sigaction(13)/rt_sigprocmask(14) `sigsetsize`: the kernel sigset is 8
 * bytes on x86_64.  The 128-byte user-space sigset is a libc structure and is
 * converted by libc, never passed to c6os.
 */
#define C6OS_SIGSET_KERNEL_SIZE 8
#define C6OS_SIGSET_USER_SIZE 128

/* ---------------------------------------------------------------------- */
/* arch_prctl(158) codes                                                   */
/* ---------------------------------------------------------------------- */

#define C6OS_ARCH_SET_GS 0x1001
#define C6OS_ARCH_SET_FS 0x1002
#define C6OS_ARCH_GET_FS 0x1003
#define C6OS_ARCH_GET_GS 0x1004

/* ---------------------------------------------------------------------- */
/* Loader contract constants (NOT syscall arguments)                       */
/* ---------------------------------------------------------------------- */

/* auxv types the loader may publish with the initial image.  These are not
 * part of the syscall ABI (docs/c6os-linux-abi.md section 7).
 */
enum c6os_auxv_type {
    C6OS_AT_NULL = 0,
    C6OS_AT_PAGESZ = 6,
    C6OS_AT_RANDOM = 25,
};

/* ---------------------------------------------------------------------- */
/* Fixed structs: x86_64 kernel syscall buffers                            */
/* ---------------------------------------------------------------------- */

/*
 * struct stat as written by newfstatat(262) and fstat(5) on x86_64.
 * The x64 layout has 64-bit st_dev/st_ino/st_nlink and a 64-bit-time tail
 * (st_atime + st_atime_nsec as two 8-byte fields), so it is fully covered by
 * the fixed-width fields below.
 */
struct c6os_stat {
    c6os_u64 st_dev;         /* offset   0 */
    c6os_u64 st_ino;         /* offset   8 */
    c6os_u64 st_nlink;       /* offset  16 */
    c6os_u32 st_mode;        /* offset  24 */
    c6os_u32 st_uid;         /* offset  28 */
    c6os_u32 st_gid;         /* offset  32 */
    c6os_u32 st_pad0;        /* offset  36 */
    c6os_u64 st_rdev;        /* offset  40 */
    c6os_i64 st_size;        /* offset  48 */
    c6os_i64 st_blksize;     /* offset  56 */
    c6os_i64 st_blocks;      /* offset  64 */
    c6os_i64 st_atime;       /* offset  72 */
    c6os_u64 st_atime_nsec;  /* offset  80 */
    c6os_i64 st_mtime;       /* offset  88 */
    c6os_u64 st_mtime_nsec;  /* offset  96 */
    c6os_i64 st_ctime;       /* offset 104 */
    c6os_u64 st_ctime_nsec;  /* offset 112 */
    c6os_i64 st_unused[3];   /* offset 120 */
};

/* clock_gettime(228) output: 64-bit seconds AND 64-bit nanoseconds.  This is
 * the modern x64 layout (no *_time64 entry exists on x64: clock_gettime is
 * already 64-bit).
 */
struct c6os_timespec {
    c6os_i64 tv_sec;   /* offset 0 */
    c6os_i64 tv_nsec;  /* offset 8 */
};

/* gettimeofday(96) output. */
struct c6os_timeval {
    c6os_i64 tv_sec;   /* offset 0 */
    c6os_i64 tv_usec;  /* offset 8 */
};

/* readv(19)/writev(20)/sendmsg/recvmsg element: 8-byte pointer slot + 8-byte
 * length.  iov_base is a guest linear-memory offset in the wasm profile.
 */
struct c6os_iovec {
    c6os_guest_ptr_t iov_base; /* offset 0 */
    c6os_u64 iov_len;          /* offset 8 */
};

/* poll(7)/ppoll(271) element. */
struct c6os_pollfd {
    c6os_i32 fd;       /* offset 0 */
    c6os_i16 events;   /* offset 4 */
    c6os_i16 revents;  /* offset 6 */
};

/* uname(63) output: six fixed 65-byte NUL-terminated fields. */
struct c6os_utsname {
    char sysname[65];   /* offset   0 */
    char nodename[65];  /* offset  65 */
    char release[65];   /* offset 130 */
    char version[65];   /* offset 195 */
    char machine[65];   /* offset 260 */
    char domainname[65];/* offset 325 */
};

/* prlimit64(302)/getrlimit/setrlimit: two 64-bit limits. */
struct c6os_rlimit {
    c6os_u64 rlim_cur;  /* offset 0 */
    c6os_u64 rlim_max;  /* offset 8 */
};

/* rlimit64 is the same two 64-bit fields; on x64 there is no 32-bit form. */
struct c6os_rlimit64 {
    c6os_u64 rlim_cur;  /* offset 0 */
    c6os_u64 rlim_max;  /* offset 8 */
};

/* sysinfo(99) output.  The tail is padding: the kernel's `char _f[0]` plus
 * the struct's 8-byte alignment make the buffer 112 bytes, which is what the
 * kernel copies out.  The padding fields are named so the layout is explicit
 * and no compiler extension (zero-length array) is needed.
 */
struct c6os_sysinfo {
    c6os_i64 uptime;      /* offset   0 */
    c6os_u64 loads[3];    /* offset   8 */
    c6os_u64 totalram;    /* offset  32 */
    c6os_u64 freeram;     /* offset  40 */
    c6os_u64 sharedram;   /* offset  48 */
    c6os_u64 bufferram;   /* offset  56 */
    c6os_u64 totalswap;   /* offset  64 */
    c6os_u64 freeswap;    /* offset  72 */
    c6os_u16 procs;       /* offset  80 */
    c6os_u16 pad;         /* offset  82 */
    c6os_u32 pad2;        /* offset  84 */
    c6os_u64 totalhigh;   /* offset  88 */
    c6os_u64 freehigh;    /* offset  96 */
    c6os_u32 mem_unit;    /* offset 104 */
    c6os_u8 pad3[4];      /* offset 108 */
};

/* The x64 kernel `struct termios` as used by the TCGETS/TCSETS ioctl
 * buffers: 4 x u32, c_line, c_cc[19].  NOT the 60-byte libc struct termios
 * (which adds c_ispeed/c_ospeed and a larger c_cc) - libc converts.
 */
struct c6os_termios {
    c6os_u32 c_iflag;   /* offset  0 */
    c6os_u32 c_oflag;   /* offset  4 */
    c6os_u32 c_cflag;   /* offset  8 */
    c6os_u32 c_lflag;   /* offset 12 */
    c6os_u8 c_line;     /* offset 16 */
    c6os_u8 c_cc[19];   /* offset 17 */
};

/* TIOCGWINSZ/TIOCSWINSZ buffer. */
struct c6os_winsize {
    c6os_u16 ws_row;    /* offset 0 */
    c6os_u16 ws_col;    /* offset 2 */
    c6os_u16 ws_xpixel; /* offset 4 */
    c6os_u16 ws_ypixel; /* offset 6 */
};

/* The x64 kernel `struct sigaction` buffer of rt_sigaction(13): handler,
 * flags, restorer and one 8-byte kernel sigset.  NOT the 152-byte libc
 * struct sigaction (128-byte sigset, no restorer slot) - libc converts.
 */
struct c6os_sigaction {
    c6os_u64 handler;   /* offset  0 */
    c6os_u64 flags;     /* offset  8 */
    c6os_u64 restorer;  /* offset 16 */
    c6os_u64 mask;      /* offset 24: kernel sigset, 8 bytes */
};

/* struct msghdr of sendmsg(46)/recvmsg(47).  msg_iov points at an array of
 * struct c6os_iovec; no ancillary data is supported.
 */
struct c6os_msghdr {
    c6os_guest_ptr_t msg_name;      /* offset  0 */
    c6os_u32 msg_namelen;           /* offset  8 */
    c6os_u32 msg_pad0;              /* offset 12 */
    c6os_guest_ptr_t msg_iov;       /* offset 16 */
    c6os_u64 msg_iovlen;            /* offset 24 */
    c6os_guest_ptr_t msg_control;   /* offset 32 */
    c6os_u64 msg_controllen;        /* offset 40 */
    c6os_u32 msg_flags;             /* offset 48 */
    c6os_u32 msg_pad1;              /* offset 52 */
};

/* struct sockaddr_in as accepted by bind(49)/connect(42)/sendto(44)/
 * recvfrom(45)/getsockname(51)/getpeername(52).  sin_family is host order,
 * sin_port and sin_addr are network (big-endian) order.
 */
struct c6os_sockaddr_in {
    c6os_u16 sin_family;  /* offset  0 */
    c6os_u16 sin_port;    /* offset  2 */
    c6os_u32 sin_addr;    /* offset  4 */
    c6os_u8 sin_zero[8];  /* offset  8 */
};

/*
 * getdents64(217) records are documented only, never a C struct: they are
 * variable length and the name is inline, so a C struct with u64 alignment
 * would pad the head to 24 bytes and misread every record.  Byte layout per
 * record:
 *
 *   u64 d_ino @0, i64 d_off @8, u16 d_reclen @16, u8 d_type @18,
 *   char d_name[] @19 (NUL-terminated; the next record starts at
 *   record_start + d_reclen, and d_reclen keeps records 8-byte aligned)
 *
 * Guest code reads the head with explicit little-endian 64/64/16/8 loads and
 * advances by d_reclen.
 */

/* pipe2(293)/socketpair(53) output: two guest fds, 4 bytes each. */
struct c6os_fd_pair {
    c6os_fd_t fd[2];  /* offsets 0 and 4 */
};

/*
 * Startup handoff of the loader contract: wasm_get_args(loader entry, not a
 * Linux syscall) fills this header followed by argv[]/envp[] guest-offset
 * arrays and the NUL-terminated strings, all inside the caller's buffer.
 * The fields stay 32-bit offsets so the header is 20 bytes in every profile.
 */
struct c6os_wasm_args {
    c6os_i32 len;             /* offset  0: total bytes used */
    c6os_i32 envc;            /* offset  4 */
    c6os_i32 argc;            /* offset  8 */
    c6os_u32 argv;            /* offset 12: guest offset of char *argv[] */
    c6os_u32 envp;            /* offset 16: guest offset of char *envp[] */
};

_Static_assert(sizeof(struct c6os_stat) == 144, "struct stat must stay 144 bytes");
_Static_assert(offsetof(struct c6os_stat, st_dev) == 0, "st_dev @0");
_Static_assert(offsetof(struct c6os_stat, st_ino) == 8, "st_ino @8");
_Static_assert(offsetof(struct c6os_stat, st_nlink) == 16, "st_nlink @16");
_Static_assert(offsetof(struct c6os_stat, st_mode) == 24, "st_mode @24");
_Static_assert(offsetof(struct c6os_stat, st_uid) == 28, "st_uid @28");
_Static_assert(offsetof(struct c6os_stat, st_gid) == 32, "st_gid @32");
_Static_assert(offsetof(struct c6os_stat, st_rdev) == 40, "st_rdev @40");
_Static_assert(offsetof(struct c6os_stat, st_size) == 48, "st_size @48");
_Static_assert(offsetof(struct c6os_stat, st_blksize) == 56, "st_blksize @56");
_Static_assert(offsetof(struct c6os_stat, st_blocks) == 64, "st_blocks @64");
_Static_assert(offsetof(struct c6os_stat, st_atime) == 72, "st_atime @72");
_Static_assert(offsetof(struct c6os_stat, st_atime_nsec) == 80, "st_atime_nsec @80");
_Static_assert(offsetof(struct c6os_stat, st_mtime) == 88, "st_mtime @88");
_Static_assert(offsetof(struct c6os_stat, st_mtime_nsec) == 96, "st_mtime_nsec @96");
_Static_assert(offsetof(struct c6os_stat, st_ctime) == 104, "st_ctime @104");
_Static_assert(offsetof(struct c6os_stat, st_ctime_nsec) == 112, "st_ctime_nsec @112");
_Static_assert(offsetof(struct c6os_stat, st_unused) == 120, "st_unused @120");

_Static_assert(sizeof(struct c6os_timespec) == 16, "timespec must stay 16 bytes");
_Static_assert(offsetof(struct c6os_timespec, tv_sec) == 0, "tv_sec @0");
_Static_assert(offsetof(struct c6os_timespec, tv_nsec) == 8, "tv_nsec @8");

_Static_assert(sizeof(struct c6os_timeval) == 16, "timeval must stay 16 bytes");
_Static_assert(offsetof(struct c6os_timeval, tv_sec) == 0, "tv_sec @0");
_Static_assert(offsetof(struct c6os_timeval, tv_usec) == 8, "tv_usec @8");

_Static_assert(sizeof(struct c6os_iovec) == 16, "iovec must stay 16 bytes");
_Static_assert(offsetof(struct c6os_iovec, iov_base) == 0, "iov_base @0");
_Static_assert(offsetof(struct c6os_iovec, iov_len) == 8, "iov_len @8");

_Static_assert(sizeof(struct c6os_pollfd) == 8, "pollfd must stay 8 bytes");
_Static_assert(offsetof(struct c6os_pollfd, fd) == 0, "pollfd.fd @0");
_Static_assert(offsetof(struct c6os_pollfd, events) == 4, "pollfd.events @4");
_Static_assert(offsetof(struct c6os_pollfd, revents) == 6, "pollfd.revents @6");

_Static_assert(sizeof(struct c6os_utsname) == 390, "utsname must stay 390 bytes");
_Static_assert(offsetof(struct c6os_utsname, sysname) == 0, "sysname @0");
_Static_assert(offsetof(struct c6os_utsname, nodename) == 65, "nodename @65");
_Static_assert(offsetof(struct c6os_utsname, release) == 130, "release @130");
_Static_assert(offsetof(struct c6os_utsname, version) == 195, "version @195");
_Static_assert(offsetof(struct c6os_utsname, machine) == 260, "machine @260");
_Static_assert(offsetof(struct c6os_utsname, domainname) == 325, "domainname @325");

_Static_assert(sizeof(struct c6os_rlimit) == 16, "rlimit must stay 16 bytes");
_Static_assert(offsetof(struct c6os_rlimit, rlim_max) == 8, "rlim_max @8");
_Static_assert(sizeof(struct c6os_rlimit64) == 16, "rlimit64 must stay 16 bytes");

_Static_assert(sizeof(struct c6os_sysinfo) == 112, "sysinfo must stay 112 bytes");
_Static_assert(offsetof(struct c6os_sysinfo, uptime) == 0, "uptime @0");
_Static_assert(offsetof(struct c6os_sysinfo, loads) == 8, "loads @8");
_Static_assert(offsetof(struct c6os_sysinfo, totalram) == 32, "totalram @32");
_Static_assert(offsetof(struct c6os_sysinfo, freeram) == 40, "freeram @40");
_Static_assert(offsetof(struct c6os_sysinfo, totalswap) == 64, "totalswap @64");
_Static_assert(offsetof(struct c6os_sysinfo, procs) == 80, "procs @80");
_Static_assert(offsetof(struct c6os_sysinfo, totalhigh) == 88, "totalhigh @88");
_Static_assert(offsetof(struct c6os_sysinfo, mem_unit) == 104, "mem_unit @104");

_Static_assert(sizeof(struct c6os_termios) == 36, "termios must stay 36 bytes");
_Static_assert(offsetof(struct c6os_termios, c_iflag) == 0, "c_iflag @0");
_Static_assert(offsetof(struct c6os_termios, c_oflag) == 4, "c_oflag @4");
_Static_assert(offsetof(struct c6os_termios, c_cflag) == 8, "c_cflag @8");
_Static_assert(offsetof(struct c6os_termios, c_lflag) == 12, "c_lflag @12");
_Static_assert(offsetof(struct c6os_termios, c_line) == 16, "c_line @16");
_Static_assert(offsetof(struct c6os_termios, c_cc) == 17, "c_cc @17");

_Static_assert(sizeof(struct c6os_winsize) == 8, "winsize must stay 8 bytes");
_Static_assert(offsetof(struct c6os_winsize, ws_row) == 0, "ws_row @0");
_Static_assert(offsetof(struct c6os_winsize, ws_col) == 2, "ws_col @2");
_Static_assert(offsetof(struct c6os_winsize, ws_xpixel) == 4, "ws_xpixel @4");
_Static_assert(offsetof(struct c6os_winsize, ws_ypixel) == 6, "ws_ypixel @6");

_Static_assert(sizeof(struct c6os_sigaction) == 32, "sigaction must stay 32 bytes");
_Static_assert(offsetof(struct c6os_sigaction, handler) == 0, "handler @0");
_Static_assert(offsetof(struct c6os_sigaction, flags) == 8, "flags @8");
_Static_assert(offsetof(struct c6os_sigaction, restorer) == 16, "restorer @16");
_Static_assert(offsetof(struct c6os_sigaction, mask) == 24, "mask @24");

_Static_assert(sizeof(struct c6os_msghdr) == 56, "msghdr must stay 56 bytes");
_Static_assert(offsetof(struct c6os_msghdr, msg_name) == 0, "msg_name @0");
_Static_assert(offsetof(struct c6os_msghdr, msg_namelen) == 8, "msg_namelen @8");
_Static_assert(offsetof(struct c6os_msghdr, msg_iov) == 16, "msg_iov @16");
_Static_assert(offsetof(struct c6os_msghdr, msg_iovlen) == 24, "msg_iovlen @24");
_Static_assert(offsetof(struct c6os_msghdr, msg_control) == 32, "msg_control @32");
_Static_assert(offsetof(struct c6os_msghdr, msg_controllen) == 40, "msg_controllen @40");
_Static_assert(offsetof(struct c6os_msghdr, msg_flags) == 48, "msg_flags @48");

_Static_assert(sizeof(struct c6os_sockaddr_in) == 16, "sockaddr_in must stay 16 bytes");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_family) == 0, "sin_family @0");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_port) == 2, "sin_port @2");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_addr) == 4, "sin_addr @4");
_Static_assert(offsetof(struct c6os_sockaddr_in, sin_zero) == 8, "sin_zero @8");

_Static_assert(sizeof(struct c6os_fd_pair) == 8, "fd_pair must stay 8 bytes");
_Static_assert(offsetof(struct c6os_fd_pair, fd) == 0, "fd[0] @0");
_Static_assert(offsetof(struct c6os_fd_pair, fd[1]) == 4, "fd[1] @4");

_Static_assert(sizeof(struct c6os_wasm_args) == 20, "wasm_args header must stay 20 bytes");
_Static_assert(offsetof(struct c6os_wasm_args, len) == 0, "len @0");
_Static_assert(offsetof(struct c6os_wasm_args, envc) == 4, "envc @4");
_Static_assert(offsetof(struct c6os_wasm_args, argc) == 8, "argc @8");
_Static_assert(offsetof(struct c6os_wasm_args, argv) == 12, "argv @12");
_Static_assert(offsetof(struct c6os_wasm_args, envp) == 16, "envp @16");

#endif /* C6OS_LINUX_ABI_H */
