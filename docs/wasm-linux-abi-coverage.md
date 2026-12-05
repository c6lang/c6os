# wasm-linux ABI coverage

> 本文件由 `node tools/wasm-abi/coverage.mjs` 生成。**不要手改表格**；重跑方法、输入 pin 与许可见 `tools/wasm-abi/README.md`。

## 输入

- c6os ABI：`abi/wasm-linux/wasm_syscall.c6` + `abi/wasm-linux/wasm_abi.h`（以实际分支名判定 implemented，内部号仍是 x86-64 风格）。
- guest ABI：`tombl/musl` @ `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f` 的 `arch/wasm32/bits/syscall.h.in`（asm-generic 号）。
- 本次使用：`tools/wasm-abi/vendor/musl/arch/wasm32/bits/syscall.h.in`（sha256 `295ad2317cacd61a…`，来源 local）。
- x86-64 号：Linux 6.x `arch/x86/entry/syscalls/syscall_64.tbl`；只转录 name/number，见脚本顶部注释。

## 判定

- `implemented`：`wasm_syscall.c6` 有该名字的分支。**不代表号/结构布局已经正确**。
- `stub`：分支存在，但固定返回 0（当前是 `rt_sigaction`/`rt_sigprocmask`）。
- `missing`：未实现，走到分发末尾的 `-ENOSYS`。
- `x86_64 nr` 的 `—`：asm-generic 独有的号（`wasm_get_args`、`wasm_sem_*`）、arch-specific 号，或 x86-64 用同一个基础 syscall 承载的 `*_time64` 变体。
- `L0`-`L4`：`docs/wasm-linux-generic-design.md` 的交付级别；`L4` 同时兜底“之后再做/不承诺”。名字以 musl/asm-generic 为准；`fstatat` 在 x86-64 叫 `newfstatat`。

## 统计

- **implemented 30 / stub 2 / missing 302 / total 334**

| 级别 | implemented | stub | missing | total |
|---|---:|---:|---:|---:|
| L0 | 3 | 0 | 4 | 7 |
| L1 | 16 | 2 | 2 | 20 |
| L2 | 2 | 0 | 53 | 55 |
| L3 | 7 | 0 | 18 | 25 |
| L4 | 2 | 0 | 225 | 227 |
| all | 30 | 2 | 302 | 334 |

## 号表漂移警告

以下 c6os 宏的数值与 Linux x86-64 不一致。脚本仍按**名字**判定 implemented（分支确实存在），但 L1 翻译层必须按本表的 asm-generic 号重新映射，不能把 c6os 的 `WASM_LX_SYS_*` 数值当 Linux 号：

- `recvfrom`: c6os=47, Linux x86-64=45
- `sendto`: c6os=46, Linux x86-64=44

## 不在 musl 号表里的 c6os 分支

这些分支在 musl wasm32 上会被别的入口绕过（`poll`→`ppoll`、`send`/`recv`→`sendto`/`recvfrom`），只作为现有 ABI 存量列出：

- `brk`
- `dup2`
- `poll`
- `recv`
- `send`
- `pipe`

## 清单

| name | x86_64 nr | asm-generic nr | c6os | priority |
|---|---|---|---|---|
| `write` | 1 | 64 | implemented | L0 |
| `exit` | 60 | 93 | implemented | L0 |
| `exit_group` | 231 | 94 | missing | L0 |
| `set_tid_address` | 218 | 96 | missing | L0 |
| `set_thread_area` | 205 | 244 | missing | L0 |
| `wasm_get_args` | — | 245 | missing | L0 |
| `brk` | 12 | — | implemented | L0 |
| `getcwd` | 79 | 17 | implemented | L1 |
| `dup` | 32 | 23 | implemented | L1 |
| `dup3` | 292 | 24 | implemented | L1 |
| `fcntl` | 72 | 25 | implemented | L1 |
| `ioctl` | 16 | 29 | implemented | L1 |
| `openat` | 257 | 56 | implemented | L1 |
| `close` | 3 | 57 | implemented | L1 |
| `lseek` | 8 | 62 | implemented | L1 |
| `read` | 0 | 63 | implemented | L1 |
| `fstat` | 5 | 80 | implemented | L1 |
| `nanosleep` | 35 | 101 | implemented | L1 |
| `clock_gettime` | 228 | 113 | implemented | L1 |
| `rt_sigaction` | 13 | 134 | stub | L1 |
| `rt_sigprocmask` | 14 | 135 | stub | L1 |
| `gettimeofday` | 96 | 169 | implemented | L1 |
| `getpid` | 39 | 172 | implemented | L1 |
| `gettid` | 186 | 178 | implemented | L1 |
| `clock_gettime64` | — | 403 | missing | L1 |
| `clock_nanosleep_time64` | — | 407 | missing | L1 |
| `dup2` | 33 | — | implemented | L1 |
| `flock` | 73 | 32 | missing | L2 |
| `mknodat` | 259 | 33 | missing | L2 |
| `mkdirat` | 258 | 34 | missing | L2 |
| `unlinkat` | 263 | 35 | missing | L2 |
| `symlinkat` | 266 | 36 | missing | L2 |
| `linkat` | 265 | 37 | missing | L2 |
| `renameat` | 264 | 38 | missing | L2 |
| `statfs` | 137 | 43 | missing | L2 |
| `fstatfs` | 138 | 44 | missing | L2 |
| `truncate` | 76 | 45 | missing | L2 |
| `ftruncate` | 77 | 46 | missing | L2 |
| `fallocate` | 285 | 47 | missing | L2 |
| `faccessat` | 269 | 48 | missing | L2 |
| `chdir` | 80 | 49 | missing | L2 |
| `fchdir` | 81 | 50 | missing | L2 |
| `fchmod` | 91 | 52 | missing | L2 |
| `fchmodat` | 268 | 53 | missing | L2 |
| `fchownat` | 260 | 54 | missing | L2 |
| `getdents64` | 217 | 61 | missing | L2 |
| `readv` | 19 | 65 | missing | L2 |
| `writev` | 20 | 66 | missing | L2 |
| `pread64` | 17 | 67 | implemented | L2 |
| `pwrite64` | 18 | 68 | missing | L2 |
| `sendfile` | 40 | 71 | missing | L2 |
| `pselect6` | 270 | 72 | missing | L2 |
| `ppoll` | 271 | 73 | missing | L2 |
| `readlinkat` | 267 | 78 | missing | L2 |
| `fstatat` | 262 | 79 | missing | L2 |
| `sync` | 162 | 81 | missing | L2 |
| `fsync` | 74 | 82 | missing | L2 |
| `fdatasync` | 75 | 83 | missing | L2 |
| `utimensat` | 280 | 88 | missing | L2 |
| `getitimer` | 36 | 102 | missing | L2 |
| `setitimer` | 38 | 103 | missing | L2 |
| `clock_getres` | 229 | 114 | missing | L2 |
| `times` | 100 | 153 | missing | L2 |
| `getgroups` | 115 | 158 | missing | L2 |
| `uname` | 63 | 160 | missing | L2 |
| `getrlimit` | 97 | 163 | missing | L2 |
| `getrusage` | 98 | 165 | missing | L2 |
| `umask` | 95 | 166 | missing | L2 |
| `getuid` | 102 | 174 | missing | L2 |
| `geteuid` | 107 | 175 | missing | L2 |
| `getgid` | 104 | 176 | missing | L2 |
| `getegid` | 108 | 177 | missing | L2 |
| `sysinfo` | 99 | 179 | missing | L2 |
| `fadvise64` | 221 | 223 | missing | L2 |
| `prlimit64` | 302 | 261 | missing | L2 |
| `syncfs` | 306 | 267 | missing | L2 |
| `renameat2` | 316 | 276 | missing | L2 |
| `getrandom` | 318 | 278 | missing | L2 |
| `copy_file_range` | 326 | 285 | missing | L2 |
| `statx` | 332 | 291 | missing | L2 |
| `faccessat2` | 439 | 439 | missing | L2 |
| `poll` | 7 | — | implemented | L2 |
| `eventfd2` | 290 | 19 | missing | L3 |
| `epoll_create1` | 291 | 20 | missing | L3 |
| `epoll_ctl` | 233 | 21 | missing | L3 |
| `epoll_pwait` | 281 | 22 | missing | L3 |
| `socket` | 41 | 198 | implemented | L3 |
| `socketpair` | 53 | 199 | missing | L3 |
| `bind` | 49 | 200 | missing | L3 |
| `listen` | 50 | 201 | missing | L3 |
| `accept` | 43 | 202 | missing | L3 |
| `connect` | 42 | 203 | implemented | L3 |
| `getsockname` | 51 | 204 | missing | L3 |
| `getpeername` | 52 | 205 | missing | L3 |
| `sendto` | 44 | 206 | implemented | L3 |
| `recvfrom` | 45 | 207 | implemented | L3 |
| `setsockopt` | 54 | 208 | missing | L3 |
| `getsockopt` | 55 | 209 | implemented | L3 |
| `shutdown` | 48 | 210 | missing | L3 |
| `sendmsg` | 46 | 211 | missing | L3 |
| `recvmsg` | 47 | 212 | missing | L3 |
| `accept4` | 288 | 242 | missing | L3 |
| `recvmmsg` | 299 | 243 | missing | L3 |
| `sendmmsg` | 307 | 269 | missing | L3 |
| `epoll_pwait2` | 441 | 441 | missing | L3 |
| `recv` | — | — | implemented | L3 |
| `send` | — | — | implemented | L3 |
| `io_setup` | 206 | 0 | missing | L4 |
| `io_destroy` | 207 | 1 | missing | L4 |
| `io_submit` | 209 | 2 | missing | L4 |
| `io_cancel` | 210 | 3 | missing | L4 |
| `io_getevents` | 208 | 4 | missing | L4 |
| `setxattr` | 188 | 5 | missing | L4 |
| `lsetxattr` | 189 | 6 | missing | L4 |
| `fsetxattr` | 190 | 7 | missing | L4 |
| `getxattr` | 191 | 8 | missing | L4 |
| `lgetxattr` | 192 | 9 | missing | L4 |
| `fgetxattr` | 193 | 10 | missing | L4 |
| `listxattr` | 194 | 11 | missing | L4 |
| `llistxattr` | 195 | 12 | missing | L4 |
| `flistxattr` | 196 | 13 | missing | L4 |
| `removexattr` | 197 | 14 | missing | L4 |
| `lremovexattr` | 198 | 15 | missing | L4 |
| `fremovexattr` | 199 | 16 | missing | L4 |
| `lookup_dcookie` | 212 | 18 | missing | L4 |
| `inotify_init1` | 294 | 26 | missing | L4 |
| `inotify_add_watch` | 254 | 27 | missing | L4 |
| `inotify_rm_watch` | 255 | 28 | missing | L4 |
| `ioprio_set` | 251 | 30 | missing | L4 |
| `ioprio_get` | 252 | 31 | missing | L4 |
| `umount2` | 166 | 39 | missing | L4 |
| `mount` | 165 | 40 | missing | L4 |
| `pivot_root` | 155 | 41 | missing | L4 |
| `nfsservctl` | 180 | 42 | missing | L4 |
| `chroot` | 161 | 51 | missing | L4 |
| `fchown` | 93 | 55 | missing | L4 |
| `vhangup` | 153 | 58 | missing | L4 |
| `pipe2` | 293 | 59 | implemented | L4 |
| `quotactl` | 179 | 60 | missing | L4 |
| `preadv` | 295 | 69 | missing | L4 |
| `pwritev` | 296 | 70 | missing | L4 |
| `signalfd4` | 289 | 74 | missing | L4 |
| `vmsplice` | 278 | 75 | missing | L4 |
| `splice` | 275 | 76 | missing | L4 |
| `tee` | 276 | 77 | missing | L4 |
| `sync_file_range2` | — | 84 | missing | L4 |
| `timerfd_create` | 283 | 85 | missing | L4 |
| `timerfd_settime` | 286 | 86 | missing | L4 |
| `timerfd_gettime` | 287 | 87 | missing | L4 |
| `acct` | 163 | 89 | missing | L4 |
| `capget` | 125 | 90 | missing | L4 |
| `capset` | 126 | 91 | missing | L4 |
| `personality` | 135 | 92 | missing | L4 |
| `waitid` | 247 | 95 | missing | L4 |
| `unshare` | 272 | 97 | missing | L4 |
| `futex` | 202 | 98 | missing | L4 |
| `set_robust_list` | 273 | 99 | missing | L4 |
| `get_robust_list` | 274 | 100 | missing | L4 |
| `kexec_load` | 246 | 104 | missing | L4 |
| `init_module` | 175 | 105 | missing | L4 |
| `delete_module` | 176 | 106 | missing | L4 |
| `timer_create` | 222 | 107 | missing | L4 |
| `timer_gettime` | 224 | 108 | missing | L4 |
| `timer_getoverrun` | 225 | 109 | missing | L4 |
| `timer_settime` | 223 | 110 | missing | L4 |
| `timer_delete` | 226 | 111 | missing | L4 |
| `clock_settime` | 227 | 112 | missing | L4 |
| `clock_nanosleep` | 230 | 115 | missing | L4 |
| `syslog` | 103 | 116 | missing | L4 |
| `ptrace` | 101 | 117 | missing | L4 |
| `sched_setparam` | 142 | 118 | missing | L4 |
| `sched_setscheduler` | 144 | 119 | missing | L4 |
| `sched_getscheduler` | 145 | 120 | missing | L4 |
| `sched_getparam` | 143 | 121 | missing | L4 |
| `sched_setaffinity` | 203 | 122 | missing | L4 |
| `sched_getaffinity` | 204 | 123 | missing | L4 |
| `sched_yield` | 24 | 124 | missing | L4 |
| `sched_get_priority_max` | 146 | 125 | missing | L4 |
| `sched_get_priority_min` | 147 | 126 | missing | L4 |
| `sched_rr_get_interval` | 148 | 127 | missing | L4 |
| `restart_syscall` | 219 | 128 | missing | L4 |
| `kill` | 62 | 129 | missing | L4 |
| `tkill` | 200 | 130 | missing | L4 |
| `tgkill` | 234 | 131 | missing | L4 |
| `sigaltstack` | 131 | 132 | missing | L4 |
| `rt_sigsuspend` | 130 | 133 | missing | L4 |
| `rt_sigpending` | 127 | 136 | missing | L4 |
| `rt_sigtimedwait` | 128 | 137 | missing | L4 |
| `rt_sigqueueinfo` | 129 | 138 | missing | L4 |
| `setpriority` | 141 | 140 | missing | L4 |
| `getpriority` | 140 | 141 | missing | L4 |
| `reboot` | 169 | 142 | missing | L4 |
| `setregid` | 114 | 143 | missing | L4 |
| `setgid` | 106 | 144 | missing | L4 |
| `setreuid` | 113 | 145 | missing | L4 |
| `setuid` | 105 | 146 | missing | L4 |
| `setresuid` | 117 | 147 | missing | L4 |
| `getresuid` | 118 | 148 | missing | L4 |
| `setresgid` | 119 | 149 | missing | L4 |
| `getresgid` | 120 | 150 | missing | L4 |
| `setfsuid` | 122 | 151 | missing | L4 |
| `setfsgid` | 123 | 152 | missing | L4 |
| `setpgid` | 109 | 154 | missing | L4 |
| `getpgid` | 121 | 155 | missing | L4 |
| `getsid` | 124 | 156 | missing | L4 |
| `setsid` | 112 | 157 | missing | L4 |
| `setgroups` | 116 | 159 | missing | L4 |
| `sethostname` | 170 | 161 | missing | L4 |
| `setdomainname` | 171 | 162 | missing | L4 |
| `setrlimit` | 160 | 164 | missing | L4 |
| `prctl` | 157 | 167 | missing | L4 |
| `getcpu` | 309 | 168 | missing | L4 |
| `settimeofday` | 164 | 170 | missing | L4 |
| `adjtimex` | 159 | 171 | missing | L4 |
| `getppid` | 110 | 173 | missing | L4 |
| `mq_open` | 240 | 180 | missing | L4 |
| `mq_unlink` | 241 | 181 | missing | L4 |
| `mq_timedsend` | 242 | 182 | missing | L4 |
| `mq_timedreceive` | 243 | 183 | missing | L4 |
| `mq_notify` | 244 | 184 | missing | L4 |
| `mq_getsetattr` | 245 | 185 | missing | L4 |
| `msgget` | 68 | 186 | missing | L4 |
| `msgctl` | 71 | 187 | missing | L4 |
| `msgrcv` | 70 | 188 | missing | L4 |
| `msgsnd` | 69 | 189 | missing | L4 |
| `semget` | 64 | 190 | missing | L4 |
| `semctl` | 66 | 191 | missing | L4 |
| `semtimedop` | 220 | 192 | missing | L4 |
| `semop` | 65 | 193 | missing | L4 |
| `shmget` | 29 | 194 | missing | L4 |
| `shmctl` | 31 | 195 | missing | L4 |
| `shmat` | 30 | 196 | missing | L4 |
| `shmdt` | 67 | 197 | missing | L4 |
| `readahead` | 187 | 213 | missing | L4 |
| `add_key` | 248 | 217 | missing | L4 |
| `request_key` | 249 | 218 | missing | L4 |
| `keyctl` | 250 | 219 | missing | L4 |
| `clone` | 56 | 220 | missing | L4 |
| `execve` | 59 | 221 | missing | L4 |
| `swapon` | 167 | 224 | missing | L4 |
| `swapoff` | 168 | 225 | missing | L4 |
| `mprotect` | 10 | 226 | missing | L4 |
| `msync` | 26 | 227 | missing | L4 |
| `mlock` | 149 | 228 | missing | L4 |
| `munlock` | 150 | 229 | missing | L4 |
| `mlockall` | 151 | 230 | missing | L4 |
| `munlockall` | 152 | 231 | missing | L4 |
| `mincore` | 27 | 232 | missing | L4 |
| `madvise` | 28 | 233 | missing | L4 |
| `remap_file_pages` | 216 | 234 | missing | L4 |
| `mbind` | 237 | 235 | missing | L4 |
| `get_mempolicy` | 239 | 236 | missing | L4 |
| `set_mempolicy` | 238 | 237 | missing | L4 |
| `migrate_pages` | 256 | 238 | missing | L4 |
| `move_pages` | 279 | 239 | missing | L4 |
| `rt_tgsigqueueinfo` | 297 | 240 | missing | L4 |
| `perf_event_open` | 298 | 241 | missing | L4 |
| `wasm_sem_open` | — | 246 | missing | L4 |
| `wasm_sem_unlink` | — | 247 | missing | L4 |
| `wasm_sem_wait` | — | 248 | missing | L4 |
| `wasm_sem_trywait` | — | 249 | missing | L4 |
| `wasm_sem_timedwait` | — | 250 | missing | L4 |
| `wasm_sem_post` | — | 251 | missing | L4 |
| `wasm_sem_getvalue` | — | 252 | missing | L4 |
| `wait4` | 61 | 260 | missing | L4 |
| `fanotify_init` | 300 | 262 | missing | L4 |
| `fanotify_mark` | 301 | 263 | missing | L4 |
| `name_to_handle_at` | 303 | 264 | missing | L4 |
| `open_by_handle_at` | 304 | 265 | missing | L4 |
| `clock_adjtime` | 305 | 266 | missing | L4 |
| `setns` | 308 | 268 | missing | L4 |
| `process_vm_readv` | 310 | 270 | missing | L4 |
| `process_vm_writev` | 311 | 271 | missing | L4 |
| `kcmp` | 312 | 272 | missing | L4 |
| `finit_module` | 313 | 273 | missing | L4 |
| `sched_setattr` | 314 | 274 | missing | L4 |
| `sched_getattr` | 315 | 275 | missing | L4 |
| `seccomp` | 317 | 277 | missing | L4 |
| `memfd_create` | 319 | 279 | missing | L4 |
| `bpf` | 321 | 280 | missing | L4 |
| `execveat` | 322 | 281 | missing | L4 |
| `userfaultfd` | 323 | 282 | missing | L4 |
| `membarrier` | 324 | 283 | missing | L4 |
| `mlock2` | 325 | 284 | missing | L4 |
| `preadv2` | 327 | 286 | missing | L4 |
| `pwritev2` | 328 | 287 | missing | L4 |
| `pkey_mprotect` | 329 | 288 | missing | L4 |
| `pkey_alloc` | 330 | 289 | missing | L4 |
| `pkey_free` | 331 | 290 | missing | L4 |
| `io_pgetevents` | 333 | 292 | missing | L4 |
| `rseq` | 334 | 293 | missing | L4 |
| `kexec_file_load` | 320 | 294 | missing | L4 |
| `clock_settime64` | — | 404 | missing | L4 |
| `clock_adjtime64` | — | 405 | missing | L4 |
| `clock_getres_time64` | — | 406 | missing | L4 |
| `timer_gettime64` | — | 408 | missing | L4 |
| `timer_settime64` | — | 409 | missing | L4 |
| `timerfd_gettime64` | — | 410 | missing | L4 |
| `timerfd_settime64` | — | 411 | missing | L4 |
| `utimensat_time64` | — | 412 | missing | L4 |
| `pselect6_time64` | — | 413 | missing | L4 |
| `ppoll_time64` | — | 414 | missing | L4 |
| `io_pgetevents_time64` | — | 416 | missing | L4 |
| `recvmmsg_time64` | — | 417 | missing | L4 |
| `mq_timedsend_time64` | — | 418 | missing | L4 |
| `mq_timedreceive_time64` | — | 419 | missing | L4 |
| `semtimedop_time64` | — | 420 | missing | L4 |
| `rt_sigtimedwait_time64` | — | 421 | missing | L4 |
| `futex_time64` | — | 422 | missing | L4 |
| `sched_rr_get_interval_time64` | — | 423 | missing | L4 |
| `pidfd_send_signal` | 424 | 424 | missing | L4 |
| `io_uring_setup` | 425 | 425 | missing | L4 |
| `io_uring_enter` | 426 | 426 | missing | L4 |
| `io_uring_register` | 427 | 427 | missing | L4 |
| `open_tree` | 428 | 428 | missing | L4 |
| `move_mount` | 429 | 429 | missing | L4 |
| `fsopen` | 430 | 430 | missing | L4 |
| `fsconfig` | 431 | 431 | missing | L4 |
| `fsmount` | 432 | 432 | missing | L4 |
| `fspick` | 433 | 433 | missing | L4 |
| `pidfd_open` | 434 | 434 | missing | L4 |
| `close_range` | 436 | 436 | missing | L4 |
| `openat2` | 437 | 437 | missing | L4 |
| `pidfd_getfd` | 438 | 438 | missing | L4 |
| `process_madvise` | 440 | 440 | missing | L4 |
| `mount_setattr` | 442 | 442 | missing | L4 |
| `quotactl_fd` | 443 | 443 | missing | L4 |
| `landlock_create_ruleset` | 444 | 444 | missing | L4 |
| `landlock_add_rule` | 445 | 445 | missing | L4 |
| `landlock_restrict_self` | 446 | 446 | missing | L4 |
| `process_mrelease` | 448 | 448 | missing | L4 |
| `futex_waitv` | 449 | 449 | missing | L4 |
| `set_mempolicy_home_node` | 450 | 450 | missing | L4 |
| `pipe` | 22 | — | implemented | L4 |

> 末行统计由脚本打印；完整口径以脚本输出为准：`coverage: implemented=30 stub=2 missing=302 total=334`。
