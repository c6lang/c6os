# L2-1 施工记录：wasm32-linux VFS 宿主

本文件记录 `tools/wasm-linux/linux-host.mjs` 从「只能 write/exit 的最小宿主」
扩成 **单进程 BusyBox/coreutils applet 可用的 VFS 宿主** 的落地细节。README 由
集成者统一更新，这里只写实现口径、ABI 证据与已知边界。

新增/改动的文件（都不涉及 `Makefile` / `web/` / c6os 内核侧）：

| 文件 | 角色 |
|---|---|
| `tools/wasm-linux/vfs.mjs` | 宿主侧 VFS：fd 表、路径沙箱、open/read/write/stat/dirent/rename/... |
| `tools/wasm-linux/linux-host.mjs` | `linux.syscall` 调度：asm-generic 号表 → VFS，负责 guest 内存与结构体打包 |
| `tools/wasm-linux/fs-test.c` | L2 验收程序（只用 `write(1,...)`，不依赖 printf） |
| `tools/wasm-linux/check-fs.mjs` | 编译 + 临时 root 运行 + 断言，末行 `PASS: wasm-linux fs` |

## 运行

```sh
# 全量验收（临时 root，跑完删除）
node tools/wasm-linux/check-fs.mjs

# 手工复现：root 是临时目录，/work 在 root 里
R=$(mktemp -d); mkdir -p "$R/work"
node tools/wasm-linux/linux-host.mjs --root "$R" \
  build/wasm-linux/fs-test.wasm /work
```

宿主 CLI 形式：`linux-host.mjs [--root DIR] <module.wasm> [args...]`；
`WASM_LINUX_ROOT` / `WASM_LINUX_CWD` 可分别覆盖导出根与 guest 初始 cwd
（默认分别是宿主 cwd 和 `/`）。不传 `--root` 时行为与 L0 一致。

## 已实现的 syscall（asm-generic 号，wasm32）

| nr | 名字 | 行为要点 |
|---|---|---|
| 17 | `getcwd` | 返回 guest cwd（含结尾 NUL） |
| 23/24 | `dup`/`dup3` | 共用同一 file description（含 offset）；dup 取最小空槽 |
| 25 | `fcntl` | F_DUPFD/F_GETFD/F_SETFD/F_GETFL/F_SETFL/F_DUPFD_CLOEXEC |
| 29 | `ioctl` | TCGETS（真实 tty 才成功，否则 ENOTTY）、TIOCGWINSZ、FIONREAD，其余 ENOTTY |
| 34/35/36/38 | `mkdirat`/`unlinkat`/`symlinkat`/`renameat` | 都按 guest 路径解析 |
| 45/46 | `truncate`/`ftruncate` | 64 位长度按 musl 的 `__SYSCALL_LL_O` 拆成 lo/hi 两个参数 |
| 48/439 | `faccessat`/`faccessat2` | F_OK/R_OK/W_OK/X_OK，支持 AT_SYMLINK_NOFOLLOW |
| 49/50 | `chdir`/`fchdir` | guest cwd 只是路径；`fchdir` 接受目录 fd |
| 56 | `openat` | dirfd/AT_FDCWD、CREAT/EXCL/TRUNC/APPEND/DIRECTORY/NOFOLLOW/PATH |
| 57 | `close` | 最后一个引用才关宿主 fd；0/1/2 只释放槽位 |
| 61 | `getdents64` | 通用 `linux_dirent64` 布局，"." 和 ".." 一并返回 |
| 62 | `_llseek` | **不是** Linux 的 `lseek(fd,off,whence)`，见下 |
| 63/64 | `read`/`write` | fd 表路由；std 0 读宿主 stdin，1/2 写宿主 stdout/stderr |
| 65/66 | `readv`/`writev` | 按 32 位 iovec 数组（base u32/len u32）遍历 |
| 73/414 | `ppoll`/`ppoll_time64` | 73 的 timespec 是 2×i32（8 B），414 是 2×i64；常规文件/目录视为就绪 |
| 78 | `readlinkat` | 返回目标字节（截断到 bufsize） |
| 79 | `newfstatat` | 104 B `struct kstat`，支持 AT_SYMLINK_NOFOLLOW/AT_EMPTY_PATH |
| 80 | `fstat` | 同上（musl 先试 statx，失败后走这里） |
| 82/83 | `fsync`/`fdatasync` | 文件/目录 |
| 88/412 | `utimensat`/`utimensat_time64` | 88 是 4×i32、412 是 4×i64；支持 UTIME_NOW/UTIME_OMIT |
| 93/94 | `exit`/`exit_group` | 抛 `GuestExit` 哨兵，退出码 `code & 0xff` |
| 96/99/100/124/134/135 | tid/robust-list/sched_yield/rt_sig* | 稳定 stub（0 / 假 tid 1） |
| 113/403 | `clock_gettime`/`clock_gettime64` | 403 写 16 B time64（优先），113 回落写 8 B |
| 160 | `uname` | 390 B：Linux / wasm-linux / 6.0.0-wasm32 / wasm32 |
| 169 | `gettimeofday` | 16 B time64 timeval |
| 214/244/245 | `brk`/`set_thread_area`/`wasm_get_args` | 与 L0 原样保留 |
| 261 | `prlimit64` | 只填 old_limit（NOFILE=1024、STACK/AS=8 MiB、其余 infinity） |
| 278 | `getrandom` | 用 `crypto.randomBytes` 填 guest 缓冲 |
| 291 | `statx` | **固定 `-ENOSYS`**（见下） |
| 其余 | — | `-ENOSYS`，保留 musl 回落链 |

## 结构体布局（musl wasm32，已用 clang record layout 实测）

> c6os 的 `WasmStat`（144 B）/ x86-64 号表**不能**互抄；这里全部按 wasm32 的
> `long`=32 位、`ino_t/dev_t/off_t/blkcnt_t`=64 位来填。

`struct kstat`（`arch/wasm32/kstat.h`，**104 B**）：

```
 0 st_dev u64      8 st_ino u64    16 st_mode u32   20 st_nlink u32
24 st_uid u32     28 st_gid u32    32 st_rdev u64   40 __pad u64
48 st_size i64    56 st_blksize i32  60 __pad2 i32  64 st_blocks i64
72 atime_sec i32  76 atime_nsec i32  80 mtime_sec    84 mtime_nsec
88 ctime_sec i32  92 ctime_nsec i32  96 __unused[2]（8 B）
```

其余：`linux_dirent64` = ino@0(u64) / off@8(i64) / reclen@16(u16) /
type@18(u8) / name@19；`iovec` 8 B；`pollfd` 8 B；`utsname` 390 B；
`timespec64` 16 B；`termios` 60 B（c_cc 从 17 开始，NCCS=32）；`winsize` 8 B。

`getdents64` 的 `reclen` 按 `(19 + strlen(name) + 1 + 7) & ~7` 对齐（8 字节），
因为 musl 的 `readdir()` 直接把这段缓冲当 `struct dirent` 用，`d_name` 也在 19。

## musl wasm32 的几个实测 ABI 坑

1. **`statx` 必须 `-ENOSYS`**。musl `__fstatat` 先调 `statx(291)`，只有拿到
   `-ENOSYS` 才回落到 `fstat(80)` / `newfstatat(79)` 的 `kstat` 路径。返回 0
   或乱填会静默毁掉 `ls`/`stat`。本宿主 `case 291: return -ENOSYS`。
2. **`lseek` 走 `SYS__llseek`**（`__NR3264_lseek` 在 wasm32 上叫 `SYS__llseek`）：
   实际参数是 `(fd, offset_high, offset_low, off_t *result, whence)`，宿主把
   64 位新偏移写回 `result` 并返回 0。按 `lseek(fd, off, whence)` 去解会把
   `result` 指针当 `whence`。
3. **`ftruncate`/`truncate` 的 64 位长度拆两参数**（`__SYSCALL_LL_O`）：
   `(fd, len_lo, len_hi)` / `(path, len_lo, len_hi)`。
4. `openat` 的 flags 带 `O_LARGEFILE`（0x8000），翻译时忽略即可；mode 只在
   O_CREAT 时有效。
5. `clock_gettime` 优先发 403（16 B time64），失败才回落 113（8 B）；两个都
   实现了，musl 因此不会再走 ENOSYS 探路。
6. `ppoll` 的 73 号在 wasm32 上收的是 `long[2]`（2×i32），`ppoll_time64`(414)
   才是 16 B；`poll()` 本身直接调 73。
7. libc 的 `faccessat()` 与 `clone` 在同一个目标文件里（`faccessat.c` 引用
   `__clone`），而 `src/thread/wasm32/clone.c` 有 `global.set __tls_base`，
   单线程 `-nostdlib` 链接会报 `global.set global must be mutable`。所以
   `fs-test.c` 用 `syscall(SYS_faccessat, ...)` 直接验证宿主；BusyBox 若真的
   调 `faccessat`，需要在 L2 后续单独处理（链接参数或 shim），不是宿主 VFS 的
   问题。

## 沙箱与路径语义

- `/` = `options.root`（默认宿主 cwd），root 在启动时 `realpath` 固定。
- guest 的 `..` 按 chroot 语义钳在 `/`（`/..` == `/`），不会拼出 root 之外的
  路径；这既是 Linux chroot 行为，也满足「不允许跳出 root」。
- 每次解析后还会做 **宿主 realpath 包含检查**：最终路径（或创建时的父目录）
  的真实路径必须仍在 root 下，否则 `-EACCES`。这挡住 root 内符号链接指向
  宿主机外部的情况；不会把宿主 `/etc` 之类泄露给 guest。
- `symlinkat` 的绝对目标会重写成 `root + target`，`readlinkat` 再翻译回
  guest 视角；所以 guest 里 `ln -s /foo` 只在 guest 树内生效。
- 悬空符号链接 + `O_CREAT` 会被拒绝（`-EACCES`）：否则宿主 `open()` 会顺着
  链接在 root 外创建文件，realpath 检查不到（目标不存在）。
- fd 表：0/1/2 是 std；文件 fd 由宿主 `fs.openSync` + 显式 position 驱动；
  目录 fd 保存宿主路径，`getdents64` 在 offset==0 时快照目录（含 "."/".."）。
  `dup`/`dup3` 共享同一个 description（offset 也共享，符合 POSIX）。
- 目录 `lseek` 的偏移是「条目下标」，`d_off` 也用同一套下标，`rewinddir`
  （`lseek(fd,0,SEEK_SET)`）能正确重来。

## 已知边界（L2 后续）

- **stdio 未验收**：`fs-test.c` 刻意不用 printf；`printf` 会走
  `ioctl(TIOCGWINSZ)` + `writev`，宿主已实现，但还需要单独一项「stdio 输出与
  native 一致」的用例。
- 无 inode 模型：fd 记住的是宿主路径，已打开目录被 rename 后 `getcwd`/
  `fchdir` 的 guest 路径可能过期。
- 无 pipe/socket/fork/spawn/pthread；`futex`、`mmap`、`rseq` 仍是 `-ENOSYS`。
- 权限只反映宿主 uid/gid（root 运行时 `faccessat` 永远成功），未模拟 guest
  uid 切换；`umask`、`prlimit64` 的写侧是 stub。
- 单进程、无信号：`rt_sigaction`/`rt_sigprocmask` 返回 0 但不投递信号。

## 验收证据（本机实测）

```text
[fs-test] getcwd=/
[fs-test] chdir ok -> /work
[fs-test] mkdirat d1 ok
[fs-test] openat+write d1/a.txt bytes=24
[fs-test] fstat size=24 mode=0o100644
[fs-test] lseek end=24 set=7 cur=15
[fs-test] read back=24
[fs-test] newfstatat size=24 is_reg=1
[fs-test] renameat d1/a.txt -> d1/b.txt ok
[fs-test] dirent name=. type=4
[fs-test] dirent name=.. type=4
[fs-test] dirent name=b.txt type=8
[fs-test] getdents64 sees b.txt type=8 entries=3
[fs-test] faccessat b.txt R_OK ok, missing=ENOENT
[fs-test] readlinkat d1/link -> b.txt
[fs-test] fsync + ftruncate ok size=4
[fs-test] chdir d1 ok cwd=/work/d1
[fs-test] sandbox /.. stays at root, ../etc/passwd=ENOENT
[fs-test] unlinkat+rmdir d1 ok
PASS: wasm-linux fs
```

`check-fs.mjs` 还断言宿主角度的副作用：guest 全部 unlink/rmdir 之后，
`<tmp>/work` 在宿主上确实为空（说明操作落在真实目录，而不是内存假象）。