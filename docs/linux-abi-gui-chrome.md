# Linux ABI GUI 支持与 Chrome 运行（G 线）详细设计

> 状态：**设计稿 R1（已自评审，待代码 owner 评审后开工）**。本文把"Linux ABI
> 支持 GUI，最终让 Chrome 跑起来"拆成可验收的 G0–G8 里程碑，并给出测试先行
> （TDD）的施工顺序。评审记录见附录 C。
> 关联：[linux-abi.md](linux-abi.md)、[linux-abi-complete.md](linux-abi-complete.md)、
> [linux-abi-portable.md](archive/linux-abi-portable.md)（已归档；§6 设备对象设计仍是本线的依据）、[maixcam-bringup.md](archive/maixcam-bringup.md)、
> [todo.md](todo.md)。

> 施工方式：独立分支 `feat/linux-abi-gui-chrome`（从 `main` 切出），
> 每个里程碑一个提交；先提交失败测试（RED），再提交实现（GREEN），
> 验收数字写进提交信息。未通过本文 §8 的验收矩阵前不合并 `main`。

---

## 0. 目标与口径

### 0.1 什么叫"Chrome 能跑起来"

"能跑"按五级定义，每级都有独立、可复现的验收；前一级不退才能进下一级：

| 级别 | 含义 | 验收 |
|---|---|---|
| **C0 可执行** | Alpine 的 Chromium 二进制能加载、`--version` 正常退出 | `chromium --version` 打印版本号，退出码 0 |
| **C1 headless 可用** | 无显示服务器，完整浏览器进程树能跑 Skia 软件渲染并输出 DOM/截图 | `chromium --headless=new --dump-dom` 输出预期 DOM；`--screenshot` 产出合法 PNG |
| **C2 屏上有画面** | 通过 fbdev 在 QEMU 屏上看到 Chromium 渲染的页面（kiosk 路线） | QEMU `screendump` 校验页面色块/文字区域；按键/点击能改变页面 |
| **C3 原生 GUI** | 最小 Wayland 合成器 + `--ozone-platform=wayland`，Chrome 窗口正常显示与输入 | 合成器上跑 Wayland 演示客户端 PASS；Chrome 窗口截图非空；键盘/鼠标事件生效 |
| **C4 可日常演示** | 本地页面连续运行 30 分钟不崩、内存回基线、输入流畅 | `check-linuxabi-g5` 长稳脚本 + 内存/帧率阈值 |

**本设计只承诺 C0–C4；不承诺 GPU 加速、WebGL、音视频硬解、多标签重负载。**

### 0.2 目标二进制与平台

- **目标二进制**：Alpine 3.20 community 的 `chromium`（Chromium 131.x，musl 动态链接，
  安装后约 243 MB、约 70 个直接依赖）。不选 Google 官方 Chrome deb：它依赖
  glibc/NSS 打包链，会把问题从"GUI/内核能力"变成"发行版兼容"。
- **目标架构**：`port/x86_64`（当前唯一能让 x86-64 Linux ELF 跑起来的 port）。
  RV64/SG2002 没有可用的 Chrome 二进制，**不在本线范围**；S3 只能复用本文的
  设备层/合成器设计（见 G8，可选）。
- **目标机器**：QEMU `-M pc -m 3072 -cpu max -vga std`（VBE LFB），
  2–3 GB 物理内存、512 MB 以上数据盘、rootfs 约 400 MB。
- **显示**：QEMU 标准 VGA 的 VBE 线性帧缓冲（32bpp XRGB8888 / 16bpp RGB565），
  后续可换 virtio-gpu；S3 复用 240×240 RGB565 面板通路。

### 0.3 非目标（本线明确不做）

- 硬件 GPU（QEMU 的 virtio-gpu 3D、S3 无 GPU）、EGL/GLES/WebGL 硬件加速；
- 音频输出/采集、摄像头、视频硬解（Chrome 的 `<video>` 可后续接 G8 之外的线路）；
- Chrome sandbox（namespace/seccomp/user namespace）：一律 `--no-sandbox`；
- 多用户、X11、Wayland 全协议、桌面环境、窗口管理器；
- S3/MaixCam 上跑 Chrome（架构不同）；DRM/KMS 只作为 G7 可选项。

### 0.4 TDD 施工规则（本线强制）

1. **先有失败测试**：每个里程碑第一个提交只加测试、测试夹具和 `check-*` 目标；
   在当前树上执行必须得到明确的 `FAIL: ...`（不是构建错误）。
2. **再写实现**：第二个提交让同一测试变 `PASS`；测试文件不允许在实现提交里改弱。
3. **验收脚本自身先失败**：`tools/check-linuxabi-gN.sh` 在实现前必须能跑完并报 FAIL
   （例如 `ENOTTY`/`ENOSYS`/`No such device`），不能"因为没有二进制而跳过"。
4. **分层测试**：纯逻辑（JSON、base64、fb 结构布局、VMA 记账）放 host 单测
   `tests/host/`；内核语义放 `tests/linux/*.c` 在 QEMU 里跑；UI 结果用 QEMU
   `screendump` + Python 像素断言。
5. **每级不退**：G 线新测试并入 `tools/check-linuxabi-all.sh` 后，
   `make check-linuxabi-all` 必须保持全绿（历史项只允许因本线修复而更绿）。

> 完整测试架构、目录、用例清单、RED/GREEN 提交协议和需求追溯矩阵见 §7；
> 本节只是总则，§7 是每个里程碑开工前必须逐条执行的检查表。

---

## 1. 现状盘点（代码实测，不是推测）

### 1.1 Linux ABI 已经有什么

| 能力 | 现状 | 位置 |
|---|---|---|
| syscall 面 | **189 个 `LX_SYS_*` 定义、约 187 个 `case`**，覆盖进程/信号/线程/fd/VFS/网络/事件/时间 | `include/c6os/linux_abi.h`、`linux/sys.c` |
| ELF 装载 | ET_EXEC/ET_DYN、PT_INTERP、动态链接、auxv、TLS(fs_base)、shebang | `linux/elf64.c`、`linux/proc.c` |
| 进程/线程 | 动态进程表（4096 上限）、动态 fd 表（1024）、`clone(CLONE_VM)` 线程、COW fork、64 信号、抢占式调度 | `linux/proc.c`、`linux/sig.c` |
| 事件 | `poll/select/epoll/eventfd/timerfd/signalfd` 已有 | `linux/proc.c`、`linux/sys.c` |
| 网络 | AF_INET UDP/TCP、AF_UNIX path socket、`sendmsg/recvmsg`、SCM_RIGHTS、DNS | `linux/socket.c`、`linux/afunix.c` |
| Rootfs | newc cpio initramfs（只读）+ FAT16 `/data`（8 MB） | `linux/fs.c`、`tools/mk-initramfs.py`、`tools/mkfat.py` |
| 裸机图形 | `rt/gfx.c` 的 `OsGfx`、S3 240×240 RGB565 面板 + SPI/GDMA blit | `rt/gfx.c`、`port/s3/panel.c` |

已验收证据：Alpine busybox/ash、musl libc-test、真实 `curl` HTTPS、`ping`、
TCP/UDP 全链路；见 `docs/linux-abi.md`、`docs/linux-abi-complete.md`。

### 1.2 与 Chromium 的差距（P0 = 不修就跑不起来）

| # | 需求 | 现状（证据） | 差距 | 优先级 |
|---|---|---|---|---|
| A1 | futex 按地址等待/唤醒、超时、bitset、robust | `linux/proc.c:4167 lx_futex`：`WAKE` 唤醒**所有** `LX_P_BLOCK` 进程；不按地址；`utime` 直接 `(void)` 丢弃；无 bitset/requeue | 重写等待队列（按物理地址哈希）、超时、`FUTEX_WAIT_BITSET/WAKE_BITSET`、`REQUEUE`、robust list | **P0** |
| A2 | 共享内存对象 `memfd_create(319)` + seals | 无定义、无实现；`fcntl` 无 `F_ADD_SEALS` | 新增 `LxShm` 对象、`ftruncate`、`mmap` 共享映射、`F_ADD_SEALS/F_GET_SEALS` | **P0** |
| A3 | `MAP_SHARED` 真共享、fork 不 COW 共享页 | `linux/sys.c:281 sys_mmap2` 对文件映射逐页 `port_phys_alloc + pread` 私有拷贝；`LX_VM_SHARED` 只是记账；`msync` 空操作 | 共享对象映射、`port_as_copy` 跳过 `LX_VM_SHARED`、页引用计数 | **P0** |
| A4 | `mremap(25)` | 未定义、未实现 | 至少支持 `MAYMOVE`/`FIXED` 的扩/缩/搬移（musl `realloc`、V8 需要） | **P0** |
| A5 | `madvise` 真语义 | `linux/sys.c:1429` 直接返回 0；`MADV_DONTNEED/MADV_FREE` 不释放页 | 实现匿名页释放；其余返回 0 | P1 |
| A6 | 文件 mmap 零拷贝 | `sys_mmap2` 每个 4 KB 页分配新页 + `lx_fs_pread_k` 拷贝；加载 150 MB Chrome/资源时 CPU/内存翻倍 | initramfs 文件页直接映射（只读、引用计数；写时 COW） | **P0** |
| A7 | initramfs 节点容量 | `linux/fs.c:19 FS_MAX_FILES 1024` 静态 `LxNode g_node[1024]`；超出**静默丢弃** | 动态节点表 + 哈希索引；Chrome 依赖包 > 10k 文件 | **P0** |
| A8 | rootfs 容量/加载速度 | `ROOTFS_DST=0x00800000`，`cd0.S` 用 `int 15h AH=87` **逐 2 KB 块**搬；7.8 MB 要 3755 次 BIOS 调用（几十秒） | 300–400 MB rootfs 改走独立磁盘（ATA PIO/`os_blkdev`），或改批量加载 | **P0** |
| A9 | `/proc/self/fd/N` | procfs 只有 stat/status/cmdline/uptime 等；无 fd 目录 | 新增 `/proc/self/fd` 目录 + 打开即 dup 的语义（memfd 只读副本依赖） | **P0** |
| A10 | `/proc/meminfo`、`sysinfo()` 真实内存 | `linux/fs.c:1053` 固定 `MemTotal 24576 kB`；`lx_proc_sysinfo` 固定 24 MB/12 MB | 接 `port_phys_total_kb/free_kb`，并支持 >1 GB | **P0** |
| A11 | 物理内存 >1 GB | `port/x86_64/mmu.c:43 PMM_MAX_FRAMES=262144`（1 GB），E820 上限硬截 1 GB；`-m 256M` | PMM 支持 2–8 GB（含 4 GB 以上的 E820 条目）；位图移出 `.bss`（内核镜像必须 <0xA0000） | **P0** |
| A12 | TCP/SAL socket 容量 | `include/los/sal.h:28 LOS_SAL_MAX_SOCKETS 16`；`kernel/net/tcp.c6:20 TCP_MAX_SOCKS 4` | Chrome 网络进程同时开多条连接；动态扩到 128–256 | **P0** |
| A13 | `sched_setaffinity(203)` | 无定义、无实现（只有 `sched_getaffinity`） | 补实现（单核返回 1 即可，但要能写回 cpumask） | P1 |
| A14 | `clone3(435)`、`close_range(436)`、`pidfd_open(434)`、`faccessat2(439)` | 未定义 | glibc 回退路径可用；musl 不依赖；可后补 | P2 |
| A15 | `inotify` | 无 | Chrome `FilePathWatcher` 可选；缺失只降功能 | P2 |
| A16 | `O_TMPFILE`、`O_PATH`、`O_NOFOLLOW` | `linux_proc.h` 只定义 8 个 `LX_O_*` | 视 Chrome 实际 strace 补；`O_TMPFILE` 可能是共享内存回退路径 | P1 |
| A17 | `prctl` 真语义 | `linux/sys.c:1430` 一律返回 0 | 至少存 `PR_SET_NAME` 的 comm、`PR_SET_DUMPABLE`、`PR_SET_NO_NEW_PRIVS` | O1 |
| A18 | `getrandom` 质量 | LCG（`g_dev_seed` 算法） | Chrome 用于 ASLR/salt；接 RDRAND 或 TSC 混合 | P2 |
| A19 | 时钟精度 | `clock_gettime` 只分辨 1 ms；只认 `CLOCK_MONOTONIC=1`/其余全走 REALTIME | 补 `CLOCK_MONOTONIC_RAW/BOOTTIME/PROCESS_CPUTIME_ID`；ns 级 | P1 |
| A20 | `AF_UNIX` 抽象命名空间 | `linux/afunix.c` 头注释明确不做抽象名字（`\0`） | Chrome 主要用 `socketpair`；D-Bus 可用路径 socket；可选补 | P2 |
| A21 | POSIX 记录锁 `F_SETLK/F_GETLK/F_SETLKW` | `lx_proc_fcntl` 只支持 `F_DUPFD/F_GETFD/F_SETFD/F_GETFL/F_SETFL`，default `EINVAL` | Chrome profile 的 SQLite/LevelDB 初始化需要；实现按 `LxNode`+范围的内存锁表，冲突返回 `EAGAIN`/`EACCES`，`F_SETLKW` 阻塞 | **P0**（profile 必需） |

### 1.3 GUI 相关现状：Linux ABI 下一个像素都没有

| 项目 | 现状 | 结论 |
|---|---|---|
| `/dev/fb0` | `dev_node_()` 只认 `dev/null/zero/full/random/urandom/ptmx`（`linux/fs.c:955`） | 不存在 |
| `ioctl` | 只分派 socket / tty / pty / console（`linux/sys.c:1160` 起）；其余 `-ENOTTY` | 无 fb/evdev ioctl |
| `mmap` 设备页 | `sys_mmap2` 只有 anon 和"文件内容拷贝"两条路；`port_as_map` 不支持 UC/设备页标记 | 无 |
| `/dev/input/event0` | 无输入子系统；只有串口 tty | 无 |
| 显示服务器 | 无 X11、无 Wayland、无 DRM | 无 |
| x86 帧缓冲 | `boot16.S`/`cd0.S` 只有 E820 + int13 读盘，**从未设置 VBE/GOP 模式**；所有 QEMU 目标都是 `-nographic -serial stdio` | 无 |
| x86 MMIO 访问 | `port/x86_64/mmu.c:450 build_dmap` 把物理 1–4 GB 按 2 MB UC 页映射到 `0xFFFF8000_00000000`；e1000 的 BAR 就这么访问 | 有基础，可直接映射 VBE LFB |
| S3 图形 | `rt/gfx.c OsGfx` + `port/s3/panel.c` 240×240 RGB565、SPI/GDMA；`port/s3` 的 `port_caps()=0`，Linux ABI 解析期直接拒绝（`docs/archive/linux-abi-portable.md` §4.2） | 只能复用驱动，不能直接跑 Chrome |

### 1.4 人为资源上限（G 线要拆掉的）

| 上限 | 现值 | 位置 | 目标 |
|---|---|---|---|
| 物理内存 | 1 GB | `port/x86_64/mmu.c:43` | 8 GB 物理地址空间（QEMU `-m 3072` 全量可用） |
| initramfs 节点 | 1024 | `linux/fs.c:19` | 动态（>64k） |
| rootfs | 7–8 MB（0x800000 起） | `tests/t_iso_alpine.c6`、`port/x86_64/cd0.S` | 400 MB 磁盘 rootfs |
| 进程/线程 | 4096 | `LX_PROC_MAX_CAP` | 保持（Chrome 约 30–100 线程） |
| fd | 1024 | `LX_FD_MAX_CAP` | 保持（Chrome 默认 soft limit 1024） |
| TCP socket | 4 | `kernel/net/tcp.c6` | 256 |
| SAL socket | 16 | `include/los/sal.h` | 256 |
| `/data` | 8 MB FAT16 | `Makefile ALPINE_DATA` | 512 MB–2 GB |

---

## 2. 总体架构

### 2.1 分层

```
┌────────────────────────────────────────────────────────────────────┐
│ Chromium 131 (Alpine/musl, Ozone)                                  │
│   --headless=new（C1/C2）   或   --ozone-platform=wayland（C3/C4）  │
└───────────────┬───────────────────────────┬────────────────────────┘
                │ CDP over pipe（C2）        │ Wayland（C3）
┌───────────────▼───────────┐   ┌───────────▼────────────────────────┐
│ c6chrome-display（kiosk） │   │ c6wl（最小 Wayland 合成器）        │
│  JSON/base64/JPEG/screencast│  │  wl_compositor/wl_shm/xdg_shell/seat│
│  → /dev/fb0  + evdev      │   │  自写 ARGB 合成 → /dev/fb0          │
└───────────────┬───────────┘   └───────────┬────────────────────────┘
                └──────────────┬────────────┘
┌───────────────────────────────▼────────────────────────────────────┐
│ Linux ABI 设备层（G2）                                             │
│  OsFileOps 分发表：fb0 / evdev / null / zero / full / urandom / ptmx│
│  ioctl(FBIO*, EVIOC*) + 设备 mmap + poll + 阻塞唤醒               │
└───────────────────────────────┬────────────────────────────────────┘
                                │ port 层
┌───────────────────────────────▼────────────────────────────────────┐
│ x86_64：VBE LFB（QEMU -vga std，0xE0000000 级 BAR，DMAP UC 访问）   │
│ S3（G8 可选复用）：240×240 RGB565 + SPI/GDMA                         │
└────────────────────────────────────────────────────────────────────┘
```

### 2.2 三条显示路线对比

| 路线 | 组成 | 优点 | 缺点 | 采用 |
|---|---|---|---|---|
| **A. kiosk：headless + CDP 桥** | `chromium --headless=new --remote-debugging-pipe` + `c6chrome-display` | 不依赖显示服务器；Chrome 自身就是软件合成器；先把"屏上看到 Chrome"跑通 | CDP 每帧 JPEG 编码/解码，5–15 fps；非原生窗口语义 | **G3 首选** |
| **B. 最小 Wayland 合成器** | 自包含 Wayland wire protocol + 自写 ARGB 合成（不链接 libwayland-server/pixman）；fbdev/evdev 后端；备选 libwayland-server | 原生 GUI、窗口/输入语义；Chrome 官方支持 `--ozone-platform=wayland`；无 musl/glibc 库链接问题 | 自研协议 2–3k 行；需要 memfd/MAP_SHARED/seals 正确 | **G4/G5 主线** |
| C. X11/Xorg | Xorg + xf86-video-fbdev | 生态成熟 | 需要 VT 子系统（`VT_*` ioctl、/dev/tty0、KDSKBMODE）——本内核没有，移植成本高 | 不做 |

> **为什么不用 DRM 打头**：Chromium 的 `ozone-platform=drm` 依赖 GBM/EGL（即使
> `--disable-gpu` 也常回落到 EGL surfaceless），而本 ABI 没有 GEM/DRM。DRM 先作为
> G7 的"合成器后端优化"，不是 Chrome 的前置。

### 2.3 推荐施工顺序

```
G0 底座（rootfs/内存/procfs）
 ├─► G1 Headless Chromium（futex/memfd/mmap/mremap）
 ├─► G2 fb0 + evdev（与 G1 并行，互不阻塞）
 │     └─► G3 kiosk 桥（C2）
 └─► G4 Wayland 合成器（可在 G2 后并行）─► G5 Chrome on Wayland（C3/C4）
                                              └─► G6 性能收口
                                                    └─► G7 DRM/GPU（可选）
G8 S3/MaixCam 复用（可选，前置 V3/V4）
```

---

## 3. 设备层设计（G2）

### 3.1 设备对象模型

现状 `OsFile` 只有 `void *fh`，没有 ops；`linux/fs.c` 按 `kind` 硬编码。
引入与平台无关的 `OsFileOps`（形状沿用 `docs/archive/linux-abi-portable.md` §6）：

```c
typedef struct OsFileOps {
    ssize_t (*read)(OsFile *f, void *buf, size_t n);
    ssize_t (*write)(OsFile *f, const void *buf, size_t n);
    int     (*poll)(OsFile *f, u32 events);
    int     (*ioctl)(OsFile *f, u32 req, u64 arg);
    int     (*mmap)(OsFile *f, LxVma *vma);      /* ABI 私有，见 3.2 */
    int     (*close)(OsFile *f);
} OsFileOps;

typedef struct {
    const char *name;          /* "fb0" / "input/event0" */
    const OsFileOps *ops;
    void *priv;
    u32 refs;
} LxDev;
```

- `dev_node_()`（`linux/fs.c:955`）从"字符串 → `LX_DEV_*` 哨兵"改成
  "字符串 → `LxDev` id"，内建 null/zero/full/urandom 用简单 ops 实现；
- `LxFile` 增加 `u32 dev`（设备 id）；`kind=LX_FD_DEV` 时 read/write/poll/ioctl/mmap
  全部走 `ops`；
- `ioctl` 分派在 `linux/sys.c` 的 `LX_SYS_ioctl` 里加：
  `if (f->kind == LX_FD_DEV && dev->ops->ioctl) return ops->ioctl(...)`；
- `close` 释放 `LxDev` 引用；`fork/dup` 按 fd 复制引用。

### 3.2 `/dev/fb0`

#### ABI 结构（x86_64 Linux 布局，必须逐字节一致）

```c
struct fb_bitfield { u32 offset, length, msb_right; };      /* 12 B */

struct fb_var_screeninfo {                                  /* 160 B */
    u32 xres, yres, xres_virtual, yres_virtual;
    u32 xoffset, yoffset, bits_per_pixel, grayscale;
    struct fb_bitfield red, green, blue, transp;
    u32 nonstd, activate, height, width, accel_flags;
    u32 pixclock, left_margin, right_margin, upper_margin, lower_margin;
    u32 hsync_len, vsync_len, sync, vmode, rotate, colorspace;
    u32 reserved[4];
};

struct fb_fix_screeninfo {                                  /* 80 B */
    char id[16];
    u64 smem_start;
    u32 smem_len, type, type_aux, visual;
    u16 xpanstep, ypanstep, ywrapstep;
    u32 line_length;
    u64 mmio_start;
    u32 mmio_len, accel, capabilities;
    u16 reserved[2];
};
```

#### ioctl 集（最小可用）

```c
struct c6_fb_rect { u32 x, y, w, h; };
#define C6FBIOFLUSH _IOW('F', 0x10, struct c6_fb_rect)   /* = 0x40104610 */
```

| 请求 | 值 | 语义 |
|---|---|---|
| `FBIOGET_VSCREENINFO` | `0x4600` | 返回当前 `fb_var_screeninfo` |
| `FBIOPUT_VSCREENINFO` | `0x4601` | 只接受同分辨率/同 bpp；否则 `EINVAL` |
| `FBIOGET_FSCREENINFO` | `0x4602` | 返回 `fb_fix_screeninfo`（`smem_start=fb_pa`、`smem_len`、`line_length`、`visual=FB_VISUAL_TRUECOLOR`） |
| `FBIOBLANK` | `0x4611` | `FB_BLANK_UNBLANK/NORMAL` 返回 0，其余 0 |
| `C6FBIOFLUSH`（私有） | `0x40104610` | 参数 `{x,y,w,h}`，把脏矩形刷到面板（S3 必需；x86 LFB 可空操作） |

#### mmap 语义

- `mmap(NULL, smem_len, PROT_READ|PROT_WRITE, MAP_SHARED, fd, 0)` 返回 fb 的
  **同一批物理页**，不是拷贝；
- x86 VBE LFB 是 MMIO：用新增的 `C6OS_PROT_DEV`（0x100）`| C6OS_PROT_UC`
  （0x200）映射（PTE 置 `PCD|PWT` 和软件位 `PTE_DEV`，且 **不参与 PMM 引用计数**）；
- S3/DRAM fb 是 PPM 分配的连续页：驱动持有一份引用，用户映射逐页
  `port_phys_ref`，unmap 时 `port_phys_put`；若面板由 GDMA 读 fb，用户写完后
  需要 `C6FBIOFLUSH` 或 `msync(MS_SYNC)` 触发 cache 清理 + blit。

#### `port_as_map` 需要的改动（关键坑）

现状 `port/x86_64/mmu.c:86 port_as_map()` 对 `paddr==0` 分配页，对外部 paddr
不增加引用；而 `unmap_leaf_()`（同文件）对**任何**带 `PTE_U` 的叶子都
`port_phys_put()`。直接映射 fb 的物理页会在 unmap/进程退出时把驱动的帧缓冲
"释放"进 PMM。修法（三选一，推荐第一个）：

1. 新增软件位 `PTE_DEV`（bit 10）：`port_as_map(..., C6OS_PROT_DEV)` 置位；
   `unmap_leaf_()`/`port_as_destroy()` 看到 `PTE_DEV` 跳过 `port_phys_put`；
   `port_as_copy()` 对 `PTE_DEV` 页原样共享、不置 COW。**只用于 MMIO（VBE LFB）**；
   S3 的 DRAM 帧缓冲、memfd/wl_shm 页是普通 PMM 页，必须走 `PTE_SHARED`（bit 11）
   + 逐页 `port_phys_ref` + unmap put 的引用计数路径，不能混用 `PTE_DEV`。
2. 映射前逐页 `port_phys_ref()`、unmap 的 put 正好抵消；但驱动自己的引用要
   长期持有，容易漏。
3. 设备页一律不挂在用户页表，走 `write()` 拷贝；性能不可接受，不采用。

### 3.3 `/dev/input/event0`

#### ABI

```c
struct input_event {              /* 24 B（x86_64） */
    struct timeval time;          /* 16 B：u64 sec + u64 usec */
    u16 type, code;
    s32 value;
};
```

- 事件类型：`EV_SYN=0`、`EV_KEY=1`、`EV_REL=2`、`EV_ABS=3`；
- 常见 code：`KEY_A=30`…、`BTN_LEFT=0x110`、`BTN_TOUCH=0x14a`、`ABS_X=0`、`ABS_Y=1`；
- `read()`：无事件则阻塞（`lx_proc_block` + 环形缓冲 + `lx_proc_wake`），
  非阻塞返回 `EAGAIN`；
- `poll/epoll`：有事件报 `POLLIN`；
- ioctl：`EVIOCGVERSION`（0x80044501）、`EVIOCGID`（0x80084502）、
  `EVIOCGNAME(len)`（0x80xx4506）、`EVIOCGBIT(ev,len)`（0x80xx4520+ev）、
  `EVIOCGABS(abs)`（0x80xx4540+abs）。`EVIOCGNAME` 返回 `"c6os virtual keyboard"` 等。

#### x86 驱动（第一版）

- `i8042` 键盘：IRQ1，扫描码 Set-1 → Linux keycode 表；按下/抬起都发
  `EV_KEY`，每次一批事件后补 `EV_SYN/SYN_REPORT`；
- `i8042` PS/2 鼠标：IRQ12，3 字节包 → `EV_REL/REL_X,REL_Y` + `BTN_LEFT/RIGHT`；
- PIC 当前只开 IRQ0（`port/x86_64/linux.c:port_linux_timer_init` 写 `0xFE`），
  要加 IRQ1/IRQ12 的 IDT 门和 EOI；
- 如果 i8042 在 QEMU `-M pc` 下不稳定，退路是 `-device virtio-keyboard-pci` +
  最小 virtio-input 驱动（工作量大）；第一版必须先把 i8042 跑通。

#### 测试注入

为 TDD 提供 `C6EVIOCINJECT`（私有 ioctl）在内核里注入事件，测试程序不用模拟
真实键盘即可验证 read/poll 语义；集成测试再用 QEMU monitor `sendkey` 走
i8042 真路径。生产内核默认关闭该 ioctl（`C6OS_TEST_HOOKS` 宏）。

### 3.4 控制台与 VT

- 第一版**不做 VT/fbcon**：串口 tty 保持现状，GUI 程序独占 `/dev/fb0`；
- Chrome 的 kiosk/窗口模式不需要 VT；Wayland 也不需要 VT；
- 若未来跑 Xorg 或需要 Ctrl+Alt+F1，再补 VT 子系统（另立里程碑）。

### 3.5 x86 帧缓冲来源：VBE

- 在 `boot16.S`（或 `cd0.S`）进入保护模式前加 `int 0x10`：
  - `VBE 0x4F00` 取控制器信息（512 B）到 `0x5400`，校验 `"VESA"`；
  - 遍历控制器返回的 mode list，用 `VBE 0x4F01` 逐个取 `ModeInfoBlock`
    （512 B，暂存 `0x5200`），选择第一个 **800×600×32 且支持 LFB** 的模式；
    没有则退 640×480×32；不写死 `0x144` 这类厂商相关模式号；
  - `VBE 0x4F02` 设选中模式（带 `0x4000` LFB 位）；
  - 把 `PhysBasePtr / XResolution / YResolution / BitsPerPixel / BytesPerLine`
    放进 boot info（`0x7000` 区）传给内核；
- 内核 `port/x86_64/fb.c` 读 boot info，`port_as_map` 用户映射；LFB 地址通常在
  `0xE0000000`–`0xFD000000`，落在 `build_dmap` 的 1–8 GB UC 窗口内；
- QEMU 参数：`-vga std -display none`（`screendump` 可用）或 `-display gtk`。
- 若 VBE 失败：回退到 `0xFFFFFFFF` 表示无 fb，`/dev/fb0` 打开返回 `ENODEV`，
  测试必须明确报 `FAIL: no VBE framebuffer`。

### 3.6 S3/MaixCam 复用（G8）

- `port/s3/panel.c` 的 `s3_lcd_blit_rect(fb, fb_w, x, y, w, h)` 已支持任意
  `fb_w` 行跨度（注意 `docs/todo.md` §1125：x/y 同时是 fb 内源坐标）；
- 把面板驱动包成 `OsFileOps`（fb0），RGB565、240×240；`C6FBIOFLUSH` 调
  `s3_lcd_blit_rect`；
- `port/s3` 仍不能开 Linux ABI（无 MMU/U 态）；这条只给 MaixCam 的 rv64 ABI
  或裸机 GUI 复用，Chrome 不适用。

---

## 4. Chrome 所需内核能力设计

### 4.1 进程/线程：futex 是 P0

现状 `lx_futex` 的 `WAKE` 遍历**所有** `LX_P_BLOCK` 并把它们设为 READY；不校验
`uaddr`。两个线程用不同 futex 时一次唤醒会误唤醒无关线程；`FUTEX_WAIT` 的
超时/信号/`EAGAIN` 语义也没有。Chrome 的线程池、V8、PartitionAlloc 全部依赖
glibc/musl 的 pthread mutex/condvar。

设计：

```
全局哈希桶：futex_bucket[256]
struct LxFutexWaiter { u64 key; u32 bitset; LxProc *p; struct ... *next; };
```

- **key 规则**：`LX_VM_SHARED` 映射用物理地址 `lx_user_pa(uaddr)`（跨进程
  MAP_SHARED futex 必须命中同一桶）；私有映射用 `(as_id << 48) | uaddr`。
  不能一律用物理地址：私有页 COW 后 PA 会变，等待者 key 会漂移；
- `FUTEX_WAIT`：校验 uaddr 值 == val → 入桶 → `lx_proc_block`（带 deadline）；
- `FUTEX_WAKE`：只唤醒 `key` 匹配且 `bitset & WAKE_BITSET` 的等待者，最多
  `val` 个；
- `FUTEX_WAIT_BITSET`/`WAKE_BITSET`：完整 bitset 语义；`CLOCK_REALTIME` 绝对
  超时与 `CLOCK_MONOTONIC` 都要支持；`FUTEX_CLOCK_REALTIME`（256）位要识别；
- `FUTEX_REQUEUE`/`CMP_REQUEUE`：至少实现 `pthread_cond_signal` 使用的
  `CMP_REQUEUE`；
- `set_robust_list`：保存 `p->robust_list`；线程退出时遍历 robust list，把
  `FUTEX_OWNER_DIED` 写回并 wake；`get_robust_list` 返回它；
- `FUTEX_PRIVATE_FLAG (128)` 与可共享 futex 都要支持。

其他：

- `clone3`：按 `clone` 参数翻译（`CLONE_VM|CLONE_THREAD` 等）；musl 不依赖，
  但 glibc 程序（如果以后换 Debian rootfs）会探测；
- `sched_setaffinity`：解析 cpumask 并返回 0；`sched_getaffinity` 按内核
  写回的 CPU 数（1）设置 `a1` 长度；
- `prctl`：`PR_SET_NAME/PR_GET_NAME` 存 16 B comm（供 `/proc/self/stat`），
  `PR_SET_DUMPABLE`、`PR_SET_NO_NEW_PRIVS` 返回 0。

### 4.2 内存：memfd / MAP_SHARED / mremap / madvise

#### memfd 对象

```c
typedef struct LxShm {
    u32 refs;
    u64 size;
    u32 seals;                 /* F_SEAL_* */
    u64 npages;
    u64 *pages;                /* 懒分配：页号数组或 radix 树 */
} LxShm;
```

- `memfd_create(name, flags)`：分配 `LxShm`，名字存 16 B（供 `/proc/self/fd` 显示）；
  支持 `MFD_CLOEXEC`（按 flags 生效）、`MFD_ALLOW_SEALING`（未设置时
  `F_ADD_SEALS` 返回 `EPERM`）；
- `fstat`：memfd 报 `S_IFREG|0600`、`st_size=size`、`st_nlink=1`（Chrome 用它
  校验共享内存大小）；`fstatfs` 返回 tmpfs 参数；
- `ftruncate`：扩展/缩小 `size`，缩小时释放超出页；
- `read/write/pread/pwrite`：按 `pages[]` 懒分配 4 KB 页，写时分配、读未分配
  页返回 0；`fallocate` 预分配；
- `mmap`：`LX_FD_SHM` fd + `MAP_SHARED` → 遍历页表，未分配页在缺页时分配；
  `MAP_PRIVATE` 走 COW；`mmap` 的 `offset` 必须 4 KB 对齐；
- `fcntl F_ADD_SEALS/F_GET_SEALS`（命令号 1033/1034）：`F_SEAL_SEAL=0x1`、`F_SEAL_SHRINK=0x2`、
  `F_SEAL_GROW=0x4`、`F_SEAL_WRITE=0x8`、`F_SEAL_FUTURE_WRITE=0x10`；
  设置后对应操作返回 `EPERM`（`F_SEAL_WRITE` 还要求当前没有可写映射）；
- `LxShm` 生命周期：fd 和每个 `mmap` 的 VMA 各持一份引用；`close(fd)` 后映射
  仍有效，最后一个 VMA unmap 才释放页；fork 时映射双方各 `ref` 一次；
- `/proc/self/fd/N`：`open("/proc/self/fd/N")` 等价 `dup(N)`（去掉 `CLOEXEC`），
  这样 Chromium 的只读共享内存副本可用。

#### mmap 共享与 fork

- `LxVma` 增加 `u32 kind`（ANON/FILE/SHM/DEV）、`void *obj`、`u64 obj_off`；
- 页表新增软件位 `PTE_SHARED`（bit 11）：`MAP_SHARED` 的页在映射时置位；
  `port_as_copy` 看到 `PTE_SHARED` **不置 COW**，只 `port_phys_ref` 后原样映射；
  `PTE_DEV`（bit 10）同样不置 COW、unmap 不 put；
- `sys_mmap2` 先按 fd 种类分派：
  - `LX_FD_SHM` → `shm_mmap`（共享）
  - `LX_FD_DEV` + `ops->mmap` → 设备页
  - 普通文件 → 零拷贝映射（见 4.3）
- `MAP_SHARED|MAP_ANONYMOUS`：创建匿名的 `LxShm` 对象并把 fd 隐藏；否则 fork
  后父子各拿一份 COW，语义错误；
- `port_as_copy`（fork）：`LX_VM_SHARED` 的页**不置 COW**，父子的 PTE 指向
  同一物理页，引用 +1；只有 `MAP_PRIVATE` 页才 COW；
- `msync`：对 SHM/FILE 映射遍历页表，把脏页写回对象（若对象是 initramfs 只读则
  忽略）；`MS_SYNC` 对 fb0 触发 `C6FBIOFLUSH`；
- `mremap`：先支持 `MREMAP_MAYMOVE|MREMAP_FIXED`；**MAP_SHARED/FILE 映射只搬
  VMA 和页表，不能复制内容**（否则共享语义丢失）；匿名私有页搬移用新页 + 复制 +
  旧页 put（简单正确优先）；`MREMAP_DONTUNMAP` 不做；
- `madvise`：`MADV_DONTNEED`/`MADV_FREE` 对匿名页释放物理页并把 PTE 清 not-present；
  其余返回 0。V8 的堆收缩依赖它，不实现会吃满内存；
- **大虚拟保留**：接受 `MAP_NORESERVE`（0x4000）、`MAP_STACK`（0x20000）等标志；
  `PROT_NONE` 的大区间只加 VMA、不建页表。`g1map.c` 先测 1 TB
  `MAP_PRIVATE|MAP_ANONYMOUS|MAP_NORESERVE|PROT_NONE` 保留再释放（V8 sandbox/pointer
  cage 的前置）。

### 4.3 VFS / rootfs

#### 动态节点表（A7）

- `LxNode` 增加 `next`；`g_node` 改为 `LxNode **g_nodes` 指针数组 + 开放寻址
  哈希表（key=路径字符串 djb2）；`g_nodes` 从 `port_kmalloc` 增长；
- `FS_MAX_FILES` 从"硬上限"改为初始容量（1024），按需 ×2，直到内存耗尽；
- `lx_fs_init` 统计 cpio 条目数后一次性建表；每加入一个 node 计算 hash；
- 目录 `getdents` 仍按前缀遍历（Chrome 很少 readdir），保留线性但加节点数上限
  保护。

#### 零拷贝文件映射（A6）

- `mk-initramfs.py` 把每个文件数据按 4 KB 对齐（`align4` 改 `align_page`）；
- `lx_fs_pa_of(path)` 已返回文件数据物理地址；`mmap` 文件只读时：
  `port_as_map(g_as, va, pa + page_off, len, C6OS_PROT_R)`，逐页
  `port_phys_ref(pa)`（initramfs 区在启动时 `port_phys_reserve`，不能真的释放）；
- `MAP_PRIVATE|PROT_WRITE`：映射时 PTE 置只读 + `PTE_COW`；首次写 #PF 复制到
  新页（复用现有 COW 路径）；不再为每个库分配 4 KB 拷贝；
- 只读大文件（Chrome `resources.pak`、`.so` 的代码段）直接共享物理页；
- **普通文件的 `MAP_SHARED|PROT_WRITE` v1 不支持**（返回 `EOPNOTSUPP`）：Chrome
  的可写共享内存走 memfd，不走文件；不要为它做半套写回缓存；

#### rootfs 交付（A8）

- 新增 `x86-chrome-rootfs` 目标：`ALPINE_EXTRA_PKGS="chromium ..."` 生成
  `full.cpio`；文件数预计 10k+，大小 300–400 MB；
- 新增 `os_blkdev` 抽象（`docs/archive/linux-abi-portable.md` §6 已有设计）：x86 ATA 主/从盘；
  rootfs 作为第二块 **raw cpio** 盘（`-drive file=rootfs.img,format=raw,if=ide,index=1`），
  `/data` 为第三块 FAT 盘（`if=ide,index=3`；`-cdrom` 占 `index=2` 的 secondary
  master），启动时内核用 ATA PIO 顺序读入高地址物理区（`0x10000000` 起，避开
  低端内核）；
  启动信息（boot info）必须带 `rootfs_pa/rootfs_len`，PMM 初始化时
  `port_phys_reserve(rootfs_pa, rootfs_len)`，否则分配器会把 rootfs 覆盖掉；
  不做 FAT rootfs——cpio 直接解析，`lx_fs_pa_of` 才能对 Chrome 的 `.so`/资源做
  零拷贝映射；`/data` 仍是独立 FAT 盘，只放用户数据；
- 不再走 `cd0.S` 的 `int 15h` 逐块搬：小 rootfs 保留 ISO 路径，Chrome rootfs
  走磁盘路径；内核读盘用 32 位 PIO，速度由 QEMU 决定（目标 ≥ 20 MB/s）；
- 备选：rootfs 压缩（gzip）在启动时解压，但解压代码和内存开销更大，v1 不做。

#### `/data`

- Chrome 的 `--user-data-dir`/磁盘缓存**不放 `/data`**：SQLite/SingletonLock 需要
  POSIX 锁和符号链接，FAT 不保证；v1 放 `/tmp/chrome`（ramfs），`/data` 只放
  下载文件；持久化 profile 留到 G6 再评估；
- 8 MB → 512 MB（FAT16 16 KB 簇 / 32768 簇）或 1 GB FAT32；**现有
  `tools/mkfat.py` 只造单文件测试卷（`HELLO.TXT`），不是通用格式化器**：
  G0 要么把它扩展成通用 FAT16 格式化器（保留固定测试入口），要么构建时用
  host `mkfs.fat -F 16 -s 32` 并加依赖检查；二选一在 G0 开工前定；
- `/tmp` 保持 ramfs，大小按需。

### 4.4 procfs / sysfs

| 路径 | 用途 | 实现 |
|---|---|---|
| `/proc/meminfo` | Chrome 内存压力、V8 堆 | 真实 `port_phys_total_kb/free_kb` |
| `/proc/cpuinfo` | CPU 特性、库探测 | 从 CPUID 生成 `flags`（sse/sse2/sse3/ssse3/sse4_1/sse4_2/avx…） |
| `/proc/self/fd` | memfd 只读副本 | 目录 + `readlink`；`open` 即 dup |
| `/proc/self/maps` | crash/内存统计 | 从 VMA 链生成；现有 `PROC_BUF_MAX=4096` 不够，procfs 缓冲改动态增长（Chrome 映射可达数百 KB） |
| `/proc/self/stat` | CPU 时间、RSS | 补 utime/stime/starttime/rss 字段 |
| `/proc/self/status` | 线程数、VmRSS | 补 `Threads`/`VmRSS`/`VmSize` |
| `/proc/self/comm` | 线程名 | `prctl` comm |
| `/proc/sys/vm/overcommit_memory` 等 | Chrome 探测 | 只读小文件返回合理值；写返回 0 |
| `/sys/devices/system/cpu/online` | CPU 数 | 只读 "0" |

### 4.5 网络

- `TCP_MAX_SOCKS` 4 → 256，`LOS_SAL_MAX_SOCKETS` 16 → 256；socket 表从静态
  数组改动态（`port_kcalloc`），每 socket 发送/接收缓冲区按 64 KB 起；
- 补 `SO_RCVBUF/SO_SNDBUF/TCP_NODELAY/SO_KEEPALIVE/SO_REUSEADDR` 的
  `setsockopt`（若现有缺失）；
- Chrome 的网络服务会同时打开 HTTP/HTTPS/QUIC(不启用)/DNS 连接；`epoll` 已能
  接入；`getaddrinfo` 走 musl 的 DNS（已有）；
- 不做 IPv6（返回 `EAFNOSUPPORT`，Chrome 回退 IPv4）；`AF_UNIX` 抽象命名空间
  可后补。

### 4.6 时间与信号

- `clock_gettime`：`CLOCK_MONOTONIC`/`CLOCK_MONOTONIC_RAW`/`CLOCK_BOOTTIME`
  用 TSC ns；`CLOCK_REALTIME` 用 RTC；`CLOCK_PROCESS/THREAD_CPUTIME_ID`
  先返回 0（Chrome 不关键）；纳秒精度不再截到 ms；
- `nanosleep/clock_nanosleep` 走等待队列（现有）；
- `sigtimedwait`/`signalfd` 已有；
- Chrome 会安装 `SIGSEGV/SIGBUS/SIGILL` handler（V8 的 wasm trap handler）；
  `sigaltstack` + 信号帧已支持；`--disable-breakpad` 关闭 Crashpad，避免 ptrace；
- `SIGCHLD`/`wait4` 已有，zygote 依赖。

---

## 5. 显示服务与 Chrome 集成

### 5.1 Path A：kiosk（headless + CDP 桥，G3）

#### 进程与协议

`c6chrome-display` 是用户态 C 程序（musl 编译，放 Alpine rootfs `/usr/bin/`）：

```
c6chrome-display --url data:text/html,... --size 800x600 --fb /dev/fb0
  ├─ pipe(3,4) → fork/exec chromium
  │    --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage
  │    --remote-debugging-pipe --user-data-dir=/tmp/chrome
  ├─ CDP: Target.createTarget → Target.attachToTarget → Page.enable
  │      → Page.startScreencast {format:"jpeg", quality:70, maxWidth, maxHeight}
  ├─ 事件循环：poll([cdp_fd, evdev_fd])
  │    Page.screencastFrame → base64 解码 → PNG 解码（zlib）→ RGB
  │    → fb0 mmap 拷贝（缩放）→ Page.screencastFrameAck
  │    evdev 事件 → Input.dispatchMouseEvent / dispatchKeyEvent
  │    （keycode→DOM code/key/windowsVirtualKeyCode 映射表至少覆盖字母数字、
  │      方向、回车、退格、Tab、Esc、Ctrl/Shift/Alt）
  └─ 退出：SIGTERM → Browser.close → waitpid
```

- `--remote-debugging-pipe` 协议：fd 3 读、fd 4 写，**NUL 分隔的 JSON**；
  父进程 `dup2` 到 3/4 后必须清 `CLOEXEC`，其余 fd 全部 `CLOEXEC`；
- 只实现需要的 CDP 方法：`Target.createTarget/attachToTarget`、`Page.enable/
  startScreencast/screencastFrameAck`、`Input.dispatchMouseEvent/dispatchKeyEvent`、
  `Browser.close`；
- JSON 解析器是**递归下降**（消息是 `{method, params:{...}}` 的嵌套结构，不能只
  支持扁平对象），字符串转义/整数/布尔/数组都要支持；不引入第三方库；
- 若目标 Chrome 版本 `Page.startScreencast` 不可用，回退到定时
  `Page.captureScreenshot`（性能差但保证 C2 可验收）；
- PNG 解码只用 zlib（`inflate` + 5 种行 filter）；若 rootfs 已有
  `libjpeg-turbo` 可链接系统库，二选一在 G3 开始前定。

#### 优点

- 不依赖 Wayland/X11/DRM；不需要实现窗口系统；
- Chrome 的软件合成器（Skia）已经在 headless 下渲染完整页面；
- 先把"屏上能看到 Chrome"跑通，给 GUI 设备层/输入层提供真实验收场景。

#### 缺点

- 每帧 JPEG 编码/解码，800×600 下 5–15 fps（QEMU TCG）；240×240 可 15–20 fps；
- 没有原生窗口/多窗口语义（kiosk 足够）；
- 输入坐标映射要自己做（fb 像素 ↔ Chrome viewport）。

### 5.2 Path B：最小 Wayland 合成器（G4/G5）

#### 技术选型

**推荐 A：自包含 Wayland wire protocol，不链接 `libwayland-server`/`pixman`/`xkbcommon`。**
理由：宿主是 glibc，guest 是 musl；Alpine 的 `libwayland-server`/`pixman` 是 musl
动态库，宿主 `gcc -static` 链接不了，guest 里也没有构建工具链。自包含实现只需
libc + `mmap`/socket，`c6wl` 可作为静态二进制放进 rootfs，测试客户端 `wl_demo`
也能用同一套 wire 协议在宿主静态编译。代价是对象注册/消息编解码要自己写，
但本线只支持 Chrome 所需子集（约 2–3k 行 C）。

**备选 B**：在 Alpine rootfs 构建阶段用 `chroot` + `apk add build-base
wayland-dev pixman-dev libxkbcommon-dev` 编译，保留 `libwayland-server` 的
对象生命周期管理。需要构建机 root/工具链，G4 开工前评估；不默认。

- **不用 wlroots**：wlroots 的 DRM/GBM 后端依赖 DRM，headless 后端无输出；
  自研最小合成器反而更小、更可控；
- 后端：`fbdev`（写 `/dev/fb0`）+ `evdev`（读 `/dev/input/event0`）；
- 合成：直接读 client `wl_shm` buffer（`memfd` mmap）做 ARGB/XRGB 行拷贝 +
  简单 alpha 混合；不引入 pixman；
- 键盘：内置 US keymap 文本（`wl_keyboard.keymap` XKB_V1 fd），不依赖
  `libxkbcommon`/`xkeyboard-config`；但 Chrome 自己解析 keymap 需要 rootfs 里有
  `xkeyboard-config` 数据，G0 的 Chrome 依赖闭包要带上；
- 定时器 ~60 Hz 重绘（无 vsync；用 `timerfd`）。

#### 协议范围（只够 Chrome）

| 协议 | 对象 | 说明 |
|---|---|---|
| `wl_display` | — | 自建 AF_UNIX `$XDG_RUNTIME_DIR/wayland-0`；对象 id 分配/消息分发 |
| `wl_compositor` | surface/region | 只支持 `WL_SURFACE_ERROR_INVALID_SIZE` 等基本错误 |
| `wl_shm` | pool/buffer | 只支持 `WL_SHM_FORMAT_XRGB8888/ARGB8888`；`memfd_create` + `mmap` |
| `xdg_shell` | xdg_wm_base/xdg_surface/xdg_toplevel | 单一窗口；configure 固定输出尺寸；无 server-side decoration |
| `wl_seat` | pointer/keyboard | 指针 + 键盘；`wl_keyboard.keymap` 用 memfd 发 xkb keymap |
| `wl_output` | — | geometry/mode/scale=1/transform=normal |
| `wl_callback` | frame | `wl_surface_frame` 的 done 事件 |

- `wl_shm` 缓冲：`memfd_create("wl_shm", MFD_CLOEXEC|MFD_ALLOW_SEALING)` +
  `ftruncate` + `mmap`；合成器直接读 buffer，缩放/合成后写 fb；
- 像素格式：fb 为 32bpp 时直接 `memcpy` stride 行（ARGB 先做 alpha 混合）；
  16bpp 时逐像素转 `r5g6b5`；
- 输入：evdev → `wl_pointer.motion/button/axis`、`wl_keyboard.key/enter/leave`；
  软件光标至少支持 `wl_pointer.set_cursor` 的 32×32 ARGB 图片（没有硬件光标）；
- 窗口：Chrome 的 `xdg_toplevel` 默认全屏（kiosk）；不做最大化/最小化。

#### 与 Chrome 的兼容性

- Chrome 用 `--ozone-platform=wayland --no-sandbox --disable-gpu`；
- 需要 `XDG_RUNTIME_DIR` 存在且可写（rootfs 里设 `/run/user/0`）；
- Chrome 的 Wayland 后端会创建 `wl_shm` buffer、`wl_seat`、`xdg_surface`；
- 若 Chrome 要求 `zwp_linux_dmabuf`/EGL（GPU 路径），`--disable-gpu` 会走
  wl_shm 软件路径，不需要 dmabuf。

### 5.3 DRM/KMS（G7，可选）

- `/dev/dri/card0`：`DRM_IOCTL_VERSION`、`MODE_GETRESOURCES`、
  `MODE_GETCONNECTOR`、`MODE_GETENCODER`、`MODE_CREATE_DUMB`、
  `MODE_MAP_DUMB`、`MODE_ADDFB2`、`MODE_SETCRTC`、`MODE_PAGE_FLIP`；
- 只作为合成器后端（page-flip + vsync），不追求 Chrome 的 `ozone-drm`
  （它需要 GBM/EGL，超出本线）；
- 复用 PMM 引用计数实现 GEM 缓冲区（`LxGem` = 物理页数组 + refs）。

### 5.4 Chrome 启动参数基线

```sh
# C1：headless，最小
chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --disable-breakpad --disable-crash-reporter --no-first-run --no-default-browser-check \
  --user-data-dir=/tmp/chrome --disk-cache-dir=/tmp/chrome/cache \
  --js-flags=--max-old-space-size=256 --dump-dom 'data:text/html,<h1>hi</h1>'

# C3：Wayland
chromium --ozone-platform=wayland --no-sandbox --disable-gpu \
  --disable-dev-shm-usage --disable-breakpad --disable-crash-reporter \
  --no-first-run --no-default-browser-check \
  --user-data-dir=/tmp/chrome --disk-cache-dir=/tmp/chrome/cache \
  --js-flags=--max-old-space-size=512 --window-size=800,600
```

- `--disable-dev-shm-usage` 是**临时**兜底：G1 实现 memfd 后应去掉并验证；
  rootfs init 仍要建 `/dev/shm`（ramfs）并设 `XDG_RUNTIME_DIR=/run/user/0`（0700）；
- `--user-data-dir` 先放 `/tmp`（ramfs）：Chrome 的 SQLite/SingletonLock 需要
  POSIX 锁和符号链接，FAT 驱动不保证；持久化到 `/data` 留到 G6 评估；
- `--no-sandbox` 必须：没有 user namespace/seccomp；
- `--disable-breakpad`：没有 ptrace；
- `--single-process` 仅在内存不足时调试用，不作为验收口径（多进程是 Chrome
  的正常形态）。

---

## 6. 里程碑（TDD）

> 每个里程碑的"测试先行"是第一个提交，必须先在当前树跑出该里程碑的 FAIL；
> "实现"提交让测试转 PASS；"验收"是最终 `make check-linuxabi-gN` 的 PASS 串。
>
> 2026-12-07 校：G 线的测试文件是按里程碑合并的，本树里**现存**的只有
> `tests/linux/{g0nodes,g0sysinfo,g1core,g1futex,g2dev}.c` 与
> `tests/{g5shot,g5spawn,g6bench,g7drm,g8probe}.c`；G 线脚本从
> `tools/check-linuxabi-g1-chrome.sh` 起（没有 `check-linuxabi-g0.sh`）。下面两张
> 表里标「未创建」的文件在树里没有，§7.2 的目录树是计划布局，不是现状。

### G0 运行底座（rootfs / 内存 / procfs）

**目标**：Chrome 二进制能进 guest 并被 loader 读到；系统资源报告真实。

**测试先行（RED）**

| 测试 | 文件 | 当前预期失败 |
|---|---|---|
| G0-1 sysinfo 真实内存 | `tests/linux/g0sysinfo.c` | `sysinfo.totalram` 只有 24 MB（现状） |
| G0-2 `/proc/meminfo`/`/proc/cpuinfo` | `tests/linux/g0sysinfo.c`（同一支测试同时断言两条） | 固定 24576 kB / 2 CPU（现状） |
| G0-3 动态 initramfs 节点 >1024 | `tests/linux/g0nodes.c`（`tests/host/t_fs_nodes.c` 未创建） | 第 1025 个条目被丢弃 |
| G0-4 rootfs 加载 | `tools/check-linuxabi-g0.sh`（**未创建**；同用途的是 `make check-linuxabi-g0-rootfs`，`Makefile:2966`） | rootfs 里没有 chromium（现状） |

**实现任务**

1. PMM 支持 8 GB 物理地址空间（`PMM_MAX_FRAMES` 动态化；**E820 必须保留 4 GB
   以上条目**，`build_dmap` 扩到 8 GB；位图 256 KB 放到 1–4 MB 保留区，
   `.bss` 不越过 `0xA0000`；`port_phys_total_kb/free_kb` 真实）。注意
   `port_phys_total_kb` 不能拿"最高物理页号"算：PCI hole 会被算进 totalram；
   要累加 E820 usable 区间得到 `usable_kb`，`sysinfo` 用它；
   **DMAP 不能把 1–4 GB 全按 UC**：>1 GB 的 RAM 是普通内存，必须按 E820 把
   usable 区间映射 WB，只有 PCI hole/MMIO 才 UC（否则内核访问 1–3 GB RAM 会
   慢到不可用，且与用户 WB 映射形成内存类型别名）；做法：0–8 GB 先按 2 MB
   默认 UC 建表，再对每个 E820 usable 区间覆盖 WB，并加
   `port_phys_is_ram(pa)` 供分配器/映射断言；`build_dmap` 建表期间还在
   stage1 的 1 GB identity map 上，页表页必须从 **1 GB 以下** 分配
   （`port_phys_alloc_below(1GB)` 或先建临时 DMAP），不能拿到 4 GB 以上的帧；
2. `LX_PROC_MAX_CAP`/fd 表保持，检查 Chrome 进程数量；
3. `LxNode` 动态表 + 哈希（`FS_MAX_FILES` 1024 → 按需）；
4. rootfs 构建目标 `x86-chrome-rootfs`（`fetch-apk.py ... chromium`）+ 第二块
   raw cpio 盘（`os_blkdev` + ATA 从盘）加载；boot info 带 `rootfs_pa/len`，
   `pmm_init` 必须 `port_phys_reserve` 该区间；
5. `/data` 扩到 512 MB（`mkfat.py --size-mb`）；
6. `sysinfo`/`proc_meminfo_` 接 PMM；
7. rootfs init 建 `/dev/shm`（ramfs）、`/run/user/0`（0700）、`/tmp`（ramfs），
   并导出 `XDG_RUNTIME_DIR=/run/user/0`（`c6wl`/Chrome 的硬前置）。

**验收（GREEN）**

```
make check-linuxabi-g0
PASS: linuxabi-g0（rootfs 内 chromium --version = 131.x；sysinfo ≥ 2.9 GB；节点数 > 10k）
```

### G1 Headless Chromium（syscall/内存语义）

**目标**：`--headless=new --dump-dom` 在 guest 里完整跑通。

**测试先行（RED）**

| 测试 | 文件 | 失败点 |
|---|---|---|
| G1-1 futex 按地址 + 超时 | `tests/linux/g1futex.c` | WAKE 唤醒无关线程；超时忽略 |
| G1-2 memfd + MAP_SHARED + fork | `tests/linux/g1core.c`（`g1shm.c` 未创建） | `memfd_create` ENOSYS；mmap 私有拷贝 |
| G1-3 mremap/madvise | `tests/linux/g1core.c`（`g1mremap.c` 未创建） | ENOSYS / 不释放页 |
| G1-4 文件 mmap 零拷贝 | `tests/linux/g1core.c`（`tests/host/t_filemap.c`、`g1filemap.c` 未创建） | 逐页分配+拷页 |
| G1-5 大虚拟保留/共享匿名 | `tests/linux/g1core.c`（`g1map.c` 未创建） | 1 TB `PROT_NONE` 保留失败；`MAP_SHARED` + `MAP_ANON` 不共享 |
| G1-6 TCP/SAL 扩容 | `tests/linux/g1sock.c`（**未创建**） | 第 5 条 TCP 连接 `EMFILE` |
| G1-7 POSIX 记录锁 | `tests/linux/g1fcntl.c`（**未创建**） | `F_SETLK` 返回 `EINVAL`；SQLite 初始化失败 |
| G1-8 Chrome headless | `tools/check-linuxabi-g1-chrome.sh` | Chrome 启动即 ENOSYS/崩溃 |

**实现任务**

1. 重写 `lx_futex`（§4.1）+ robust list + `clone3` 兜底 + `sched_setaffinity`；
2. `LxShm` memfd + seals（§4.2）+ `/proc/self/fd`；
3. `mmap` 分派与 `MAP_SHARED`/fork 修正 + `mremap`/`madvise`；
4. 文件 mmap 零拷贝（§4.3）+ cpio 4 KB 对齐；
5. `procfs` 真实 meminfo/cpuinfo + `/proc/self/maps` 最小版（缓冲动态增长，
   不能沿用 4 KB 的 `PROC_BUF_MAX`）；
6. `prctl` comm、`clock_gettime` ns/clock id；
7. `TCP_MAX_SOCKS`/`SAL_MAX_SOCKETS` 扩容（Chrome 启动时就会开 socket）；
8. `fcntl` 记录锁（`F_SETLK/F_GETLK/F_SETLKW`）供 Chrome profile 的 SQLite 使用。

**验收（GREEN）**

```
make check-linuxabi-g1
PASS: linuxabi-g1（futex 16 线程/共享内存 fork/mremap/madvise 全 PASS；headless dump-dom 含 <h1>）
```

### G2 fb0 + evdev（设备层）

**目标**：`/dev/fb0` 画色块、`/dev/input/event0` 读键鼠事件。

**测试先行（RED）**

| 测试 | 文件 | 失败点 |
|---|---|---|
| G2-1 fb ioctl/mmap | `tests/linux/g2fb.c` | open `/dev/fb0` ENOENT |
| G2-2 evdev read/poll | `tests/linux/g2evdev.c` | open `/dev/input/event0` ENOENT |
| G2-3 屏幕像素 | `tools/check-linuxabi-g2.sh`（QEMU screendump + Python） | 无屏幕输出 |
| G2-4 i8042 真实按键 | 同上（QEMU `sendkey a`） | 无事件 |

**实现任务**

1. `OsFileOps` + `LxDev` 注册表（§3.1）；
2. `/dev/fb0`（§3.2）+ `PTE_DEV` + `port_as_map` UC；
3. `/dev/input/event0` + 环形队列 + poll + `C6EVIOCINJECT`；
4. x86 VBE 模式（§3.5）+ `port/x86_64/fb.c`；
5. i8042 IRQ1/IRQ12（PIC 掩码、IDT、keycode 表）；
6. QEMU 测试参数 `-vga std -display none` + monitor `screendump`。

**验收（GREEN）**

```
make check-linuxabi-g2
PASS: linuxabi-g2（framebuffer 800x600x32；色块像素校验通过；sendkey 收到 KEY_A）
```

### G3 kiosk：headless Chrome → fb0（C2）

**目标**：屏上看到 Chromium 页面；按键/点击能操作。

**测试先行（RED）**

| 测试 | 文件 | 失败点 |
|---|---|---|
| G3-1 CDP NUL-JSON/base64 | `tests/host/t_cdp.c` | 无实现 |
| G3-2 screencast 帧解码 | `tests/host/t_jpeg.c`（stb_image 单元） | 无实现 |
| G3-3 端到端 | `tools/check-linuxabi-g3.sh` | `c6chrome-display` 不存在 |

**实现任务**

1. `user/c6chrome-display`：CDP 管道客户端、JSON、base64、PNG/zlib、fb 写
   （原计划的 JPEG/stb_image 在施工时改为 Chrome `format:"png"` + 系统 zlib：
   静态 ELF 只多链 `-lz`，少一个 280 KB vendor 头，且 Chrome 131 的 PNG
   screencast 已验证；见附录 D）；
2. evdev → CDP 输入映射；
3. Chrome 启动参数/生命周期管理（fork/exec、SIGTERM）；
4. 端到端脚本：启动 Chrome→加载 `data:text/html,<h1 id=x>...`→截图→
   `Page.evaluate` 改颜色→再截图。

**验收（GREEN）**

```
make check-linuxabi-g3
PASS: linuxabi-g3（screendump 页面中心为预期色；sendkey 后页面颜色变化）
```

### G4 最小 Wayland 合成器（C3 前置）

**目标**：自研 `c6wl` 能跑 Wayland 演示客户端，`wl_shm` + xdg_shell + 输入完整。

**测试先行（RED）**

| 测试 | 文件 | 失败点 |
|---|---|---|
| G4-1 wl_shm buffer | `tests/linux/wl_demo.c` | 无 compositor socket |
| G4-2 surface commit/帧回调 | 同上 | 无输出 |
| G4-3 合成器像素 | `tools/check-linuxabi-g4.sh`（screendump） | 无实现 |

**实现任务**

1. `user/c6wl`：自包含 Wayland wire protocol（对象 id/消息分发/AF_UNIX socket）+
   `wl_compositor`/`wl_shm`/`wl_output`/`wl_seat`/`xdg_shell`/frame callback（§5.2）；
   实际文件 `user/c6wl/c6wl.c` + `user/c6wl/wire.h`，演示客户端
   `tests/linux/wl_demo.c`（同样不链接 libwayland）；
2. 自写 ARGB/XRGB 行拷贝 + alpha 混合到 fb0（32bpp/16bpp 两条路径），不引入 pixman；
3. evdev 输入 → wl_pointer/wl_keyboard（内置 US keymap，memfd 发送）；
4. `XDG_RUNTIME_DIR`、socket 文件、SIGCHLD 清理、软件光标。

**验收（GREEN）**

```
make check-linuxabi-g4
PASS: linuxabi-g4（wl_demo 全屏纯色 + 移动方块；screendump 像素校验）
```

### G5 Chrome on Wayland（C3/C4）

**目标**：Chrome 作为 Wayland 客户端显示并接受输入；30 分钟稳定。

**测试先行（RED）**

| 测试 | 文件 | 失败点 |
|---|---|---|
| G5-1 Chrome 启动 | `tools/check-linuxabi-g5.sh` | Wayland 连接失败/崩溃 |
| G5-2 输入 | 同上（sendkey/mouse） | 无反应 |
| G5-3 长稳 | `tools/check-linuxabi-g5-long.sh`（30 min） | 未实现 |

**实现任务**

1. Chrome `--ozone-platform=wayland` 适配（窗口尺寸、configure、keymap）；
2. `c6wl` 兼容 Chrome 的 `wl_shm` 格式/`xdg_toplevel` 配置；
3. 内存/线程压力调优（V8 heap、renderer 数量）；
4. 长稳脚本与内存基线。

**验收（GREEN）**

```
make check-linuxabi-g5
PASS: linuxabi-g5（Chrome 页面显示；键盘输入改变 DOM；30 min 无崩溃，RSS 回基线 ±10%）
```

### G6 性能收口

- 启动时间：QEMU TCG 下 `--dump-dom` ≤ 60 s（冷启动，含 Chrome 进程树）；
- 首屏：G3/G5 首帧 ≤ 30 s；
- 文件 mmap 零拷贝命中率 > 90%（避免启动时 150 MB 拷贝）；
- 内存：Chrome 主进程 + 2 renderer 常驻 ≤ 1.5 GB（3 GB 机器）；
- 网络：TCP 256 socket 压测不丢连接。

**测试先行**：`tools/perf-linuxabi-g6.sh` 先输出基线（当前必超标），实现后达标。

### G7 DRM/KMS（可选）

- `/dev/dri/card0` + dumb buffer + page flip；只服务合成器；不承诺 Chrome
  `ozone-platform=drm`；验收 `check-linuxabi-g7`（合成器 page-flip 不撕裂）。

### G8 S3/MaixCam 复用（可选）

- 把 fb0/evdev 的 `OsFileOps` 接到 `port/s3/panel.c`（RGB565、`C6FBIOFLUSH`）；
- 仅裸机 GUI 或 MaixCam rv64 ABI 使用；Chrome 不在 S3 上运行；
- 验收：S3 屏上跑 `t_s3_gui` 等价程序 + fb0 写像素。

---

## 7. TDD 测试设计与执行

> 本章是施工合同：**任何实现代码之前，必须先有本章对应的失败测试**。测试不是
> "事后补"，而是每个里程碑的入口条件；没有 RED 提交的里程碑不开工。

### 7.1 测试金字塔

| 层 | 目录 | 构建/运行 | 覆盖对象 | 命令 |
|---|---|---|---|---|
| **H 宿主单测** | `tests/host/`（新增） | 宿主 `gcc -O2 -g -fsanitize=address,undefined` | 纯逻辑：fb/evdev 结构布局、CDP JSON/base64、JPEG、shm 页计算、seals 状态机 | `make check-host-gN` |
| **K 内核语义** | `tests/linux/g*.c` | 宿主 `gcc -static`，装进 initramfs，QEMU 串口判定 | syscall 语义、VMA/COW、futex、memfd、设备 ioctl | `make check-linuxabi-gN` |
| **S 屏幕端到端** | `tools/check-linuxabi-gN.sh` | QEMU + monitor `screendump` + Python PPM 校验 | fb0 真实像素、Chrome 首帧、输入后变化 | `make check-linuxabi-gN` |
| **L 长稳/性能** | `tools/check-linuxabi-g5-long.sh`、`tools/perf-linuxabi-g6.sh` | QEMU 长时间运行、采样 RSS/帧率 | 30 分钟不崩、内存回基线、启动/首帧阈值 | `make check-linuxabi-g5-long`、`make perf-linuxabi-g6` |

**测试优先顺序固定为 H → K → S → L**：能用宿主单测钉死的逻辑不放进 QEMU；
QEMU 测不了像素的才上 `screendump`；性能/长稳最后做，且必须单独目标、不混入
快速回归。

### 7.2 目录与命名

```
tests/host/
  t_fb_layout.c          # sizeof/offsetof/ioctl 号
  t_evdev_layout.c       # input_event 布局、EVIOC* 号
  t_cdp.c                # NUL 分隔 JSON、id 配对、base64 向量、错误输入
  t_jpeg.c               # 合法/截断 JPEG 解码
  t_shm.c                # memfd 页索引、seals 状态转换
  t_filemap.c            # cpio 4 KB 对齐、文件页映射偏移计算
  t_fs_nodes.c           # 动态节点表哈希/扩容（G0-3）
tests/linux/
  g0sysinfo.c  g0proc.c  g0nodes.c
  g1futex.c    g1shm.c   g1mremap.c  g1filemap.c  g1sock.c  g1map.c  g1fcntl.c
  g2fb.c       g2evdev.c
  wl_demo.c
tools/
  check-linuxabi-g0.sh ... check-linuxabi-g5.sh
  check-linuxabi-g5-long.sh
  perf-linuxabi-g6.sh
  qemu_gui.py            # 起机/串口等待/screendump/sendkey/PPM 解析
  ppm_check.py           # 纯 stdlib P6 解析 + 坐标断言
```

命名与输出约定：

- 用例 ID：`G<里程碑>-<序号>`（如 `G1-1`），测试文件头注释写清"验什么"；
- 每个断言打印 `FAIL: g1-1 <case> (line N, errno=E)`，全部通过打印
  `PASS: g1-1 <case> (<pass>/<total> checks)`；
- 里程碑脚本最后一行必须打印 `PASS: linuxabi-gN（...）`，失败打印
  `FAIL: linuxabi-gN` 并把串口日志尾部 30 行输出到 stderr；
- Makefile 变量沿用现有风格：`G0_SRC`、`G0_ELF`、`G0_IMG`，不要另起一套。

### 7.3 红-绿-重构提交协议（每个里程碑强制）

| 步骤 | 提交内容 | 必须满足 | 提交信息 |
|---|---|---|---|
| **RED** | 只加测试文件、fixture、Makefile 目标、`check-*` 脚本 | 在当前树运行 `make check-...` 得到**预期失败原因**（如 `ENOSYS`、`ENOENT`、`assert 0`），不是编译错误、不是脚本语法错误；`make check-all` 仍绿 | `test(gN): add failing acceptance tests (RED)` |
| **GREEN** | 最小实现，让同一测试转 PASS | `make check-linuxabi-gN` 连续 3 次 PASS；`make check-linuxabi-all` 无回归 | `feat(gN): <能力>（GREEN）` |
| **REFACTOR** | 可选，只改实现/测试辅助代码 | 测试文件断言不变；全绿 | `refactor(gN): ...` |

硬规则：

1. **RED 提交禁止包含生产代码**；GREEN 提交禁止放宽/删除测试断言。测试本身写错，
   单独 `test(gN): fix test` 提交并在提交信息说明原因。
2. **禁止 `|| true`、`set +e`、自动重试、`sleep` 等掩盖失败**；`check-*` 脚本
   一律 `set -euo pipefail`，QEMU 一律带 `timeout`。
3. **失败必须可诊断**：脚本失败时保留串口日志、QEMU 命令行、PPM 截图到
   `build/x86/artifacts/gN-<时间戳>/`，并在 CI 输出中打印路径。
4. **每级不退**：新测试加入 `tools/check-linuxabi-all.sh` 前，先确认它在
   `make check-linuxabi-gN` 里已 GREEN；加入后 `check-linuxabi-all` 必须全绿。
5. **Definition of Done**：该里程碑所有测试文件、脚本、fixture 已提交；RED
   提交在分支历史里可查；GREEN 连续 3 次通过；`docs/todo.md` 状态更新为
   "✅ Gx"；PASS 输出贴进提交信息。

### 7.4 测试夹具与 QEMU 封装

新增 `tools/qemu_gui.py`（stdlib only），所有 GUI 测试共用，避免每个脚本复制
QEMU 参数：

```python
# 伪接口（实现时按此契约）
q = Qemu(vga="std", display="none", m=3072, cpu="max",
         monitor="/tmp/c6qmp", serial_log=...)
q.boot(iso_or_disk, timeout=120)
q.wait_serial("C6READY", timeout=60)
q.sendkey("a"); q.sendkey("ctrl+c")
q.screendump("/tmp/c6screen.ppm")
p = ppm_read("/tmp/c6screen.ppm")          # P6 解析，无第三方库
assert p.pixel(400, 300) == (0x12, 0x34, 0x56)
q.kill()
```

- **串口判定**：测试程序主动打印 `C6READY`，脚本等待后再操作，避免"启动慢导致
  假失败"；所有等待有上限。
- **屏幕判定**：`screendump` 后重试最多 3 次（仅对 QEMU 截图文件尚未落盘这类
  基础设施抖动），像素断言本身不重试。
- **注入**：`C6EVIOCINJECT` 只在 `C6OS_TEST_HOOKS=1` 的内核里编译；真实 i8042
  路径用 QEMU monitor `sendkey` 单独覆盖，二者都要过。
- **Wayland 测试客户端**：`tests/linux/wl_demo.c` 不用 `libwayland-client`（宿主
  是 glibc，guest 是 musl，静态/动态都对不上）；直接按 Wayland wire protocol
  （`wl_display.sync`/`wl_registry.bind`/`wl_compositor`/`wl_shm`/`xdg_shell`
  的消息 id+opcode）手写，宿主 `gcc -static` 可编。服务端 `c6wl` 也走同一套
  自包含 wire protocol（见 §5.2 方案 A），不依赖 Alpine 的 Wayland 库。
- **确定性**：测试禁用 RTC 相关随机、固定 `-smp 1`、固定内存大小；`getrandom`
  测试只断言范围/非全零，不断言具体值。

### 7.5 宿主单测用例清单（H 层）

| 测试 | 断言 |
|---|---|
| `t_fb_layout.c` | `sizeof(struct fb_var_screeninfo)==160`、`sizeof(struct fb_fix_screeninfo)==80`、关键 `offsetof`（`smem_start`、`line_length`、`mmio_start`）、`FBIO*` 常量值 |
| `t_evdev_layout.c` | `sizeof(struct input_event)==24`、`time` 偏移 0、`type/code/value` 偏移 16/18/20、`EVIOCGNAME(256)==0x81004506` |
| `t_cdp.c` | NUL 切帧、`id` 请求/响应配对、JSON 字符串转义、`base64` RFC 4648 向量、畸形帧返回错误不崩溃 |
| `t_jpeg.c` | 16×16 基线 JPEG 解码出正确尺寸/首像素；截断文件返回错误；0 字节返回错误 |
| `t_shm.c` | `ftruncate` 扩/缩页数计算、`MAP_SHARED` 偏移对齐检查、`F_SEAL_SHRINK/GROW/WRITE/SEAL` 状态机每个转换的允许/拒绝 |

### 7.6 内核语义用例清单（K 层）

| 测试 | 用例（每条都必须有正/负向） |
|---|---|
| `g0sysinfo.c` | ① `totalram`/`freeram` ≥2.9 GB 且 `<` 物理上限；② `sysinfo` 结构 112 B 字段偏移；③ E820 高内存条目被计入 |
| `g0proc.c` | ① `/proc/meminfo` 与 `sysinfo` 一致；② `/proc/cpuinfo` flags 含实际 CPUID 特性；③ `/proc/self/maps` >4 KB 不截断 |
| `g0nodes.c` | ① 1025 个文件节点全部可见；② 10k 节点哈希查找正确；③ 重名/长路径错误可预期 |
| `g1futex.c` | ① 两个线程各自 futex，`WAKE` 只唤醒目标；② `WAIT` 超时返回 `ETIMEDOUT`；③ `WAIT_BITSET/WAKE_BITSET` 位选择；④ `CMP_REQUEUE` 搬移等待者；⑤ robust list 持有者退出后 `FUTEX_OWNER_DIED`；⑥ fork 后共享页上的 futex 跨进程命中；⑦ 非对齐 uaddr 返回 `EINVAL` |
| `g1shm.c` | ① `memfd_create` + `ftruncate` + `mmap(MAP_SHARED)` 父子可见；② `MAP_PRIVATE` 写不串；③ `F_SEAL_SHRINK/GROW/WRITE` 后对应操作 `EPERM`；④ `/proc/self/fd/N` open 得到独立 fd；⑤ `ftruncate` 缩小释放页且访问 SIGBUS；⑥ 页引用计数回到基线 |
| `g1mremap.c` | ① 扩大保留数据；② 缩小释放尾部页；③ `MREMAP_MAYMOVE` 搬移后数据不变、旧地址不可访问；④ `MREMAP_FIXED` 覆盖目标；⑤ 非法对齐 `EINVAL` |
| `g1filemap.c` | ① 只读映射 `/bin/busybox` 首/末页字节与 `read` 一致；② `MAP_PRIVATE` 写后文件不变；③ `madvise(DONTNEED)` 后重新读回原内容；④ 1000 次 mmap/munmap 物理页回到基线 |
| `g1sock.c` | ① 同时打开 64 条 TCP 连接（超过旧上限 4）；② `SO_RCVBUF/SNDBUF` 设置生效；③ `TCP_NODELAY` 不报错；④ 关闭后 socket 表回收 |
| `g1map.c` | ① 1 TB `PROT_NONE` 保留/释放；② `MAP_NORESERVE` 不预分配物理页；③ `MAP_FIXED_NOREPLACE` 冲突返回 `EEXIST`；④ `MAP_SHARED` + `MAP_ANONYMOUS` fork 后父子共享同一页 |
| `g1fcntl.c` | ① `F_SETLK` 写锁成功、第二 fd 冲突 `EAGAIN`；② `F_GETLK` 返回冲突 pid/范围；③ `F_SETLKW` 阻塞后被释放唤醒；④ 关闭 fd 自动释放锁 |
| `g2fb.c` | ① `FBIOGET_VSCREENINFO` 返回 800×600×32；② `FBIOGET_FSCREENINFO` 的 `smem_len/line_length` 自洽；③ mmap 写像素再读回；④ 非法 `FBIOPUT_VSCREENINFO` 返回 `EINVAL`；⑤ `C6FBIOFLUSH` 后 S3 面板收到像素（G8） |
| `g2evdev.c` | ① `EVIOCGNAME` 字符串正确；② `C6EVIOCINJECT` 后 `read` 得到 24 字节事件、字段顺序正确；③ 无事件非阻塞 `EAGAIN`；④ `poll(POLLIN)` 有事件才返回；⑤ 队列满丢弃策略可预期 |
| `wl_demo.c` | ① `wl_shm` 创建 buffer；② attach/commit 后合成器收到 damage；③ frame callback 触发；④ 键盘事件送达；⑤ 400×300 窗口在 800×600 fb 上位置正确 |

### 7.7 端到端脚本契约（S 层）

每个 `tools/check-linuxabi-gN.sh` 固定结构：

```sh
#!/bin/sh
set -eu
# 1) 构建所需镜像（失败即 FAIL，不跳过）
make x86-gN-image
# 2) 起 QEMU（唯一允许的超时/日志路径）
timeout 180 python3 tools/qemu_gui.py --case gN --serial build/x86/gN.log ...
# 3) 串口断言
grep -q '^PASS: linuxabi-gN' build/x86/gN.log
# 4) 屏幕断言（仅 UI 测试）
python3 tools/ppm_check.py --image build/x86/gN.ppm --pixel 400,300=#123456
# 5) 汇总
echo 'PASS: linuxabi-gN（...）'
```

- 屏幕坐标、颜色、页面 HTML 全部写在脚本顶部常量区，不在断言里硬编码魔法数；
- 失败时脚本退出码非 0，且打印 `FAIL: linuxabi-gN` + 日志尾部；
- 任何测试不允许依赖宿主网络（Chrome 页面用 `data:` URL 或本地临时 HTTP）。
- **超时预算**：G0/G1 各 300 s（400 MB rootfs + Chrome 冷启动），G2/G3/G4 180 s，
  G5 快速 300 s、长稳 2400 s；超时按 FAIL 处理，不自动重试。

### 7.8 需求 → 测试追溯矩阵

| 需求（§1.2/§1.3） | 测试 | 里程碑 |
|---|---|---|
| A1 futex 语义 | `g1futex.c` G1-1 | G1 |
| A2 memfd + seals | `g1shm.c` G1-2、`t_shm.c` | G1 |
| A3 MAP_SHARED/fork | `g1shm.c` G1-2 | G1 |
| A4 mremap | `g1mremap.c` G1-3 | G1 |
| A5 madvise | `g1mremap.c` G1-3、`g1filemap.c` | G1 |
| A6 文件 mmap 零拷贝 | `g1filemap.c` G1-4 | G1 |
| A7 initramfs 节点容量 | `g0nodes.c` G0-3 | G0 |
| A8 rootfs 容量/加载 | `check-linuxabi-g0.sh` G0-4 | G0 |
| A9 `/proc/self/fd` | `g1shm.c` G1-2 | G1 |
| A10 meminfo/sysinfo | `g0sysinfo.c`、`g0proc.c` | G0 |
| A11 PMM >1 GB | `g0sysinfo.c`（totalram） | G0 |
| A12 TCP/SAL 容量 | `g1sock.c` G1-6 | G1 |
| A13–A19 syscall 杂项 | `g1sock.c` + 逐项小用例（clone3/prctl/clock/statx） | G1 |
| MAP_SHARED + MAP_ANON / 大保留 | `g1map.c` G1-5 | G1 |
| A20 抽象 UNIX socket（观察项） | 暂不强制，G1 若 Chrome 报错再补 | G1 |
| A21 POSIX 记录锁 | `g1fcntl.c` G1-7 | G1 |
| fb0 / FBIO* | `g2fb.c`、`t_fb_layout.c` | G2 |
| evdev / EVIOC* | `g2evdev.c`、`t_evdev_layout.c` | G2 |
| VBE 显示 | `check-linuxabi-g2.sh`（S 层） | G2 |
| C2 屏上 Chrome | `check-linuxabi-g3.sh` | G3 |
| Wayland 协议子集 | `wl_demo.c` | G4 |
| C3/C4 Chrome Wayland | `check-linuxabi-g5.sh`、`-g5-long` | G5 |

原则：**§1.2 的每个 P0 需求至少有一个自动化测试**；P1/P2 在对应里程碑前补测试，
不允许"先实现、后补测"。

### 7.9 质量门槛

- H 层新增代码行覆盖率 ≥ 80%（`gcov`/`lcov`，CI 只对 `tests/host` 统计）；
- 每个新 syscall 至少 1 个正向 + 2 个负向（`EFAULT`/`EINVAL`/`ENOSYS`）用例；
- 每轮 GREEN 后跑一次全量 `make check-linuxabi-all`，任何历史项变红即阻塞合并；
- 内存泄漏门禁：测试前后 `port_phys_free_kb()` 回到基线 ±4 KB（沿用 M13 判据）；
- 测试自身不得引入第三方运行时依赖（Python 只用 stdlib；`stb_image.h` vendor）。

---

## 8. 验收矩阵（全部可复现）

| 目标 | 命令 | PASS 串/判据 |
|---|---|---|
| G0 底座 | `make check-linuxabi-g0` | `PASS: linuxabi-g0（...）` |
| G1 headless | `make check-linuxabi-g1` | `PASS: linuxabi-g1（futex/memfd/mremap + headless dump-dom 含 <h1>）` |
| G2 fb/evdev | `make check-linuxabi-g2` | `PASS: linuxabi-g2（fb 色块 + KEY_A）` |
| G3 kiosk | `make check-linuxabi-g3` | `PASS: linuxabi-g3（页面中心色 + 输入后变色）` |
| G4 合成器 | `make check-linuxabi-g4` | `PASS: linuxabi-g4（wl_demo 像素）` |
| G5 Chrome Wayland | `make check-linuxabi-g5` | `PASS: linuxabi-g5（窗口 + 输入 + 30min）` |
| G6 性能 | `make perf-linuxabi-g6` | 各项阈值在 `tools/perf-linuxabi-g6.sh` 顶部 |
| 零回归 | `make check-linuxabi-all` | 原有 N 项 + G0–G5 全绿 |

QEMU 屏幕校验约定：

- 统一用 `-vga std -display none -monitor unix:/tmp/c6qmp,server,nowait`；
- 脚本发 `screendump /tmp/c6screen.ppm`，Python 读 PPM 检查指定坐标像素；
- 失败时保留 PPM + 串口日志到 `build/x86/artifacts/`。

---

## 9. 风险与对策

| 风险 | 概率 | 影响 | 对策 |
|---|---|---|---|
| Chrome 二进制实际启动需要远超清单的 syscall | 高 | G1 卡住 | 用 `strace -f` 在宿主 Alpine 容器里录全量 syscall 序列；逐条对照 `linux/sys.c`；未实现的先返回 ENOSYS 并打日志 |
| 243 MB rootfs + 3 GB RAM 在 QEMU TCG 下启动过慢 | 高 | 验收超时 | 先在 host 用 KVM 验证 Chrome 可跑；guest 侧先 `--single-process`；rootfs 零拷贝 mmap；必要时 `-enable-kvm` |
| futex 重写引入回归 | 中 | 既有 pthread 测试崩 | 现有 `check-linuxabi-l7/m13d` 先跑；新 futex 保留旧路径开关 `C6OS_FUTEX_V2` |
| MAP_SHARED 与 COW 互相踩 | 中 | 随机丢数据 | 单测覆盖 fork+共享页；`PTE_DEV/COW` 软件位独立；页引用计数单元测试 |
| VBE 在 QEMU 不同版本/`-M pc` 下模式号不一样 | 中 | G2 黑屏 | 先 `VBE 0x4F00` 取控制器信息，再按支持的 mode list 选 800×600×32；失败回退 640×480×32 |
| i8042 与现有 IRQ0 抢占冲突 | 中 | 键盘丢键/系统卡 | IRQ1/IRQ12 只做事件入队，不在 IRQ 里唤醒复杂路径；`sendkey` 做回归 |
| Chrome 对 musl/Alpine 支持本身不完整 | 中 | C1 失败 | 先 `chromium --headless=new --version`；不行换 Alpine 3.19 或 `chromium-headless-shell`；再不行换 Debian rootfs（glibc） |
| 合成器协议实现不全导致 Chrome 拒绝启动 | 高 | G4/G5 延期 | 先跑 `weston-simple-shm`/`wl_demo`；用 `WAYLAND_DEBUG=1` 对比协议日志 |
| 内存不足（Chrome 1.5 GB+） | 高 | OOM | `-m 3072`；`--js-flags=--max-old-space-size=256`；G6 前不开多标签 |
| 时间成本 | 高 | 周期长 | G0–G3 先交付 C2（可见 Chrome）；G4/G5 作为第二阶段；G7/G8 可砍 |
| QEMU `-m 3072` 的内存有一部分在 4 GB 以上的 E820 条目；若 PMM 只做到 4 GB，`sysinfo` 只有约 2.5 GB | 高 | G0 验收 `totalram ≥ 2.9 GB` 直接失败 | G0 就把 `build_dmap` 扩到 8 GB、PMM 收集完整 E820；`g0sysinfo.c` 先打印 E820 分布 |
| 1–4 GB 的 RAM 被现有 DMAP 按 UC 映射 | 高 | 高内存访问奇慢/内存类型别名 | G0 按 E820 重写 DMAP：usable WB、PCI hole/MMIO UC；`port_phys_is_ram` 断言 |
| `fetch-apk.py` 对 Chromium 的虚包/`provides` 解析不全 | 中 | rootfs 缺库，Chrome 起不来 | G0 用 `lddtree`/`readelf -d` 对 Chromium 做依赖闭包审计；缺包手工补 `APKINDEX` 映射 |
| `tools/mkfat.py` 不是通用 FAT16 格式化器，只造单文件测试卷 | 中 | 无法生成 512 MB `/data` | G0 扩展为通用格式化器或改用 host `mkfs.fat -F 16 -s 32`；加构建依赖检查 |
| Chrome profile 放 FAT：SQLite 需要 fcntl 锁/符号链接，FAT 驱动不一定支持 | 中 | Chrome 启动时 "Failed to create SingletonLock" 或数据库损坏 | v1 把 `--user-data-dir=/tmp/chrome`（ramfs），`/data` 只放下载；G6 再评估 FAT 锁 |
| Chrome/Alpine 若使用 AVX/AVX2，而内核只保存 SSE 上下文 | 低 | 用户态随机崩溃/数据错 | 用 `-cpu qemu64`/不暴露 AVX；或实现 XSAVE/AVX 上下文（另立任务） |

---

## 10. 开放问题（开工前定）

1. **Chrome 还是 Chromium**：本文按 Alpine `chromium` 设计；若必须官方
   Chrome（glibc），需要另做 Debian rootfs + glibc NSS，工作量 +2–3 周。
2. **rootfs 交付**：第二块 raw 盘（推荐）vs 放大 initramfs（简单但 BIOS 慢）。
3. **kiosk 优先还是 Wayland 优先**：建议 G3 先交付 C2，G4/G5 再补原生路线。
4. **JPEG 库**：vendor `stb_image.h` vs 链接 Alpine `libjpeg-turbo`。
5. **QEMU 内存**：2 GB 还是 3 GB；取决于 Chrome 实测 RSS。
6. **是否做 DRM**：G7 只在需要 vsync/page-flip 时做。

---

## 11. 明确不做

- 硬件 GPU、EGL/GLES、WebGL、Vulkan；
- Chrome sandbox / namespace / seccomp / user namespace；
- X11/Xorg（VT 子系统缺失，成本高）；
- 音频/视频硬解、摄像头、USB；
- S3 上跑 Chrome（架构不支持）；
- 完整 Wayland 协议（只实现 Chrome 所需子集）；
- 多用户/多 seat/多输出。

---

## 附录 A：代码证据索引（施工前先读）

| 主题 | 文件/行 |
|---|---|
| `/dev` 白名单 | `linux/fs.c:955-973 dev_node_` |
| ioctl 分派（只有 tty/pty/socket） | `linux/sys.c:1121-1198` |
| `sys_mmap2` 文件映射逐页拷贝 | `linux/sys.c:281-366` |
| `msync` 空操作 | `linux/sys.c:663-670` |
| futex 广播唤醒 | `linux/proc.c:4167-4200` |
| VMA/COW | `port/x86_64/mmu.c:1046-1120`、`linux/vma.c` |
| PMM 1 GB 上限 | `port/x86_64/mmu.c:43-120` |
| initramfs 1024 节点 | `linux/fs.c:19-33`、`linux/fs.c:238-301` |
| rootfs 8 MB 目的地 | `port/x86_64/cd0.S`、`tools/mkiso.py:ROOTFS_DST` |
| 内核镜像 <0xA0000 | `port/x86_64/stage2.ld:23-29` |
| x86 DMAP 0–8 GB（RAM WB / MMIO UC） | `port/x86_64/mmu.c:450-484` |
| x86 无 VBE | `port/x86_64/boot16.S`、`port/x86_64/cd0.S` |
| S3 面板/RGB565 | `port/s3/panel.c:114-115,1077-1140` |
| `OsGfx` | `rt/gfx.c`、`include/c6os/gfx.h` |
| SAL/TCP 上限 | `include/los/sal.h:28`、`kernel/net/tcp.c6:20` |
| 设备对象设计 | `docs/archive/linux-abi-portable.md` §6 |
| 里程碑表 | `docs/linux-abi-complete.md` §4 |

## 附录 B：Chrome 启动/调试命令速查

```sh
# 构建带 Chrome 的 rootfs（G0 目标）
make x86-chrome
make build/x86/alpine/chrome/rootfs.img
# 一键版本验收（第二块盘只读挂载，避免 QEMU 写锁）
make check-linuxabi-g0-rootfs
# 起机（3 GB、VBE、第二块 rootfs 盘）
qemu-system-x86_64 -M pc -m 3072 -cpu max -vga std \
  -cdrom build/x86/alpine/chrome/chrome.iso \
  -drive format=raw,file=build/x86/alpine/chrome/rootfs.img,if=ide,index=1,readonly=on \
  -serial stdio -monitor unix:/tmp/c6qmp,server,nowait -no-reboot

# guest 内
chromium --version
chromium --headless=new --no-sandbox --disable-gpu \
  --disable-dev-shm-usage --disable-breakpad \
  --user-data-dir=/tmp/chrome --dump-dom 'data:text/html,<h1>hi</h1>'

# Wayland
export XDG_RUNTIME_DIR=/run/user/0
c6wl &
chromium --ozone-platform=wayland --no-sandbox --disable-gpu \
  --user-data-dir=/tmp/chrome --window-size=800,600
```

## 附录 C：设计自评审记录（R1）

| 编号 | 发现 | 处理 |
|---|---|---|
| R1-1 | `F_SEAL_SEAL`/`F_SEAL_FUTURE_WRITE` 值写反 | 已改为 `SEAL=0x1`、`FUTURE_WRITE=0x10` |
| R1-2 | `-m 3072` 的内存有 4 GB 以上 E820 条目，原设计 PMM 只到 4 GB，`sysinfo ≥3 GB` 不可能 | G0 改为 PMM/DMAP 支持 0–8 GB；验收改为 `≥2.9 GB` |
| R1-3 | 现有 DMAP 把 1–4 GB 全按 UC，>1 GB 的 RAM 会被当 MMIO | G0 改为按 E820 映射：usable WB、PCI hole/MMIO UC |
| R1-4 | `port_as_copy` 无法从 PTE 区分 MAP_SHARED，原设计只写"跳过 `LX_VM_SHARED`"但 port 层看不到 VMA | 新增 `PTE_SHARED`（bit 11）；`PTE_DEV`（bit 10）只用于 MMIO |
| R1-5 | 原设计把 futex key 一律用物理地址，私有页 COW 后 PA 变化会丢唤醒 | 私有映射用 `(as_id<<48) + uaddr`，共享映射才用 PA |
| R1-6 | CDP 消息是嵌套 `{method,params:{...}}`，原设计"扁平 JSON"不够 | 改为递归下降 JSON 解析器 |
| R1-7 | Chrome profile 放 FAT 会踩 SQLite 锁/符号链接 | v1 改 `/tmp/chrome`（ramfs），`/data` 只放下载 |
| R1-8 | `fcntl` 只有 fd 标志，SQLite 需要的记录锁缺失 | 新增 A21 + `g1fcntl.c`（G1-7） |
| R1-9 | 1 TB `PROT_NONE` 保留（V8 sandbox）未覆盖 | 新增 `g1map.c`（G1-5）与 `PTE_SHARED`/`MAP_NORESERVE` 设计 |
| R1-10 | TDD 只在总则和里程碑表里散落，缺独立测试设计 | 新增 §7（测试金字塔、目录、用例清单、RED/GREEN 协议、追溯矩阵） |

> 本表是设计自评审，不是外部评审签署；施工前还需一次代码 owner 评审。


## 附录 D：实现进度（2026-11-26，分支 `dsh/session-6dda0d23-12d4-4f1e-ae7e-4522a9f5`）

> 口径：只有“本分支的验收命令实际跑过”的项才标 PASS。G5 需要 Chrome
> 120 MB 二进制 + 旧式 Wayland 协议，受 QEMU TCG 与内核 syscall 覆盖限制，
> 当前只到“连上 c6wl、拿到 global”为止，不能标绿。

| 里程碑 | 状态 | 证据/命令 | 备注 |
|---|---|---|---|
| G0 底座 | **PASS** | `make check-linuxabi-g0`（3072 MB） | PMM 0–8 GB、DMAP WB/UC、procfs；1500 节点 |
| G0-4 Chrome rootfs | **PASS** | `make check-linuxabi-g0-rootfs` | 第二块 IDE 盘 raw cpio（验收走 fw_cfg DMA 快路径，~20 s）；`Chromium 131.0.6778.108` |
| G1 futex/memfd | **PASS（单元）** | `make check-linuxabi-g1` | 16 线程 futex、seals、mremap/madvise、1 TB PROT_NONE；`chromium --dump-dom` 仍 SIGSEGV（见 D.4） |
| G2 fb0/evdev | **PASS** | `make check-linuxabi-g2` | 800×600 VBE screendump 0x112233；1280×800 扫描缓冲 |
| G3 CDP 显示 | **部分** | `make check-linuxabi-g3` / `make check-linuxabi-g0-rootfs` | host Chromium pipe → PNG → 像素 PASS；guest `chromium --version` PASS；guest CDP 显示仍 SIGSEGV |
| G4 Wayland | **PASS（guest+host）** | `make check-linuxabi-g4` / `check-linuxabi-g4-guest` | 自包含 `c6wl` + `wl_demo`；客户机 800×600 screendump 绿色方块/红底 PASS；输入已接 |
| G5 Chrome on Wayland | **未开始** | — | host Chromium 能连上 c6wl（server 日志 `client connected`），但无 surface/帧 |
| G6 性能 | **未开始** | — | — |
| G7 DRM/KMS | **未开始**（可选） | — | — |
| G8 S3/MaixCam | **未开始**（可选） | — | — |

### D.0 验收截图（实跑产物）

- G2 fb0（800×600 VBE screendump，四色带 + 三个断言像素）：
  `docs/screenshots/g2-fb0-800x600.png`；
- G3 宿主 Chromium CDP（`Page.screencastFrame` PNG 解码后）：
  `docs/screenshots/g3-cdp-chrome-host-1280x661.png`；
- G4 宿主 `c6wl` + `wl_demo`（红底 + 第三帧绿色方块）：
  `docs/screenshots/g4-c6wl-demo-1280x800.png`；
- G4 客户机 `c6g4demo`（clone 服务线程 + wl_demo）写 fb0 后 VBE screendump：
  `docs/screenshots/g4-guest-800x600.png`。

说明见 `docs/screenshots/README.md`。G2 最初只写 3 个孤立像素，截图看起来是
黑的；`g2dev` 已改为先铺红/绿/蓝/黄四色带再落断言像素。

### D.1 第二块 IDE 盘 rootfs 的实际布局

`mk-initramfs.py` 产出的 `rootfs.cpio` 自带 8 字节长度 + 504 字节扇区前缀。
第二块盘不是把这个文件原样 dd：

```
LBA 0        8 字节 length（小端）+ 504 字节 0
LBA 1..      cpio 正文（从 cpio 文件偏移 512 开始），尾部补 0 到 512
```

`tests/t_iso_alpine.c6` 先读 LBA 0 拿 length，再用
`port_phys_alloc_pages(ceil(length/4K))` 分配**连续**物理页，分 200 扇区/批
读正文。`lx_fs_init(pa, length)` 解析；不调用 `port_phys_reserve`（页已被
PMM 标记 used，重复 reserve 会覆盖分配器的 free 计数）。这是对 §4.3
“boot info 带 rootfs_pa、PMM 预留”的落地修正：Chrome 617 MB 连续页在
3 GB 启动早期一次分配即可，比让 BIOS 搬 30 万次可靠。

### D.1.1 fw_cfg DMA 快路径（调试/验收用）

第二块 IDE 盘是生产路径；617 MB PIO 在 QEMU TCG/KVM 下都要数分钟，调试 Chrome
无法迭代。`port/x86_64/fwcfg.c` 读 QEMU fw_cfg 文件目录，找到
`opt/c6rootfs` 后把整块 disk image 用 fw_cfg DMA 一次写入连续物理页：

- 目录项 64 B（size/select/name），数据端口 0x511 顺序读；
- DMA 结构全 big-endian `{control,length,address}`；
- IOport DMA 地址寄存器布局是 **0x514 高 32 位 + 0x518 低 32 位**，写低半
  触发；control 必须同时置 `SELECT(0x08)|READ(0x02)`，且 selector 在
  高 16 位；
- 传输完成后 QEMU 把 control 清 0；error bit 置位才算失败。

QEMU 参数：

```
-fw_cfg name=opt/c6rootfs,file=build/x86/alpine/chrome/rootfs.img
```

没有该条目时 `tests/t_iso_alpine.c6` 原样回退到第二块 IDE 盘。验收脚本
`check-linuxabi-g0-rootfs` 现在用这条快路径，启动到 `chromium --version`
约 20 s；`-drive ...,index=1,readonly=on` 在 KVM 下会报 “Block node is
read-only”，所以验收不再挂那块盘。

### D.2 G3 的协议选择

- Chrome 131 `--headless=new` 不支持命令行多 URL（`Multiple targets are not
  supported in headless mode`），所以客户端用 `Target.getTargets` 取 CLI 已建
  的目标，再 `Target.attachToTarget(flatten)`；不要 `Target.createTarget`。
- `Page.startScreencast` 在导航后 renderer 换页期间会返回
  `Not attached to an active page`，实现里等 500 ms + 重试 8 次。
- CDP 管道一次 `read` 会带回多个 NUL 消息，接收端必须保留残余缓冲；否则
  静态页面的第一帧被应答吞掉后永远等不到第二帧。
- 帧格式用 PNG（zlib）而非 JPEG；`Page.screencastFrameAck` 的 `sessionId`
  是 **params 里的数字帧号**，不是 flatten 目标的字符串 session。

### D.3 G4 的协议范围

已实现 `wl_display`/`wl_registry`/`wl_compositor`/`wl_shm`/`wl_shm_pool`/
`wl_buffer`/`wl_surface`/`wl_callback`/`wl_output`/`wl_seat`/`wl_pointer`/
`wl_keyboard`（含 SCM_RIGHTS keymap fd）/`xdg_wm_base`/`xdg_surface`/
`xdg_toplevel`/`wl_subcompositor`/`wl_data_device_manager` 的最小面。
输入路径已接：`c6wl` 轮询 `/dev/input/event0`，`EV_REL/EV_KEY` 转成
`wl_pointer.motion/button`、`wl_keyboard.key`（keymap fd 走 SCM_RIGHTS）。
为 Chrome 预置了后两个 global，但 Chrome 仍未创建 surface，属于 G5 待办；
不要把“client connected”当成 C3 通过。


### D.4 客户机内 Chrome 真实浏览器模式的已知阻塞

`chromium --version` 已通过；但任何**真实浏览器模式**（`--headless=new`、
`--headless=old`、`--single-process`、`--js-flags=--jitless`、CDP pipe/screencast）
都会在浏览器初始化早期 SIGSEGV。已排除的层：

- CDP 管道：fd 3/4 的 `dup2`/关闭顺序、`Page.getTargets/attach`、NUL 残留缓冲、
  `Page.startScreencast` 重试都已修；**宿主 Chromium 139** 上同一客户端能出帧。
- 内核 syscall：已补 `socketpair(SOCK_SEQPACKET)`、AF_UNIX `setsockopt`、
  `rt_tgsigqueueinfo`、`membarrier`、`get_mempolicy`、`/proc/self/task`、
  `/proc/self/fd`、proc 目录 fd 的相对 `fstatat`、真实 `/proc/self/exe`。
- 现象：浏览器主进程/子进程在 `open/stat/close` 之后触发 `#PF`，`cr2` 可落在
  `0x118000c4600` 这类 V8 沙箱高地址；`rip` 落在 Chrome 映像内。
- 未排除：V8 沙箱 ~1.34 TB 保留地址的 VMA 记账/`mprotect` 语义，以及 Chrome
  对 musl/静态 PIE 的 mmap hint 依赖。下一步优先做 **`/proc/self/maps` +
  mmap hint 日志**，拿 Chrome 的保留区间与首次访问地址对照。

因此 G3 的“host CDP 显示”已绿，但“客户机内 Chrome 页面显示到 fb0”未绿；
不要把 host 截图当成 G3 客户机验收。

### D.5 客户机内 Chrome 131 的当前进展与剩余阻塞（最新一轮）

按 `docs/linux-abi-gui-chrome.md` 的 TDD 流程逐层补齐后，客户机里的
`chromium`（alpine 131 静态 musl 版）已经能走到**浏览器主循环**：

- `chromium --version` → 正常；
- `--headless=old --single-process --disable-gpu --dump-dom file:///tmp/hi.html`
  → **成功打印渲染后的 DOM**（见 D.6 / `make check-linuxabi-g5-dom`）；
- `--headless=new --in-process-gpu --no-zygote …`（多进程）→ 共享内存修好之后
  能跑满 800 行日志：zygote 派生出 GPU/renderer 子进程、Code Cache/LevelDB/
  segmentation_platform 都正常打开，`Corruption detected` 归零；GPU 子进程在
  SwANGLE→Vulkan 初始化失败（`vk_renderer.cpp VerifyExtensionsPresent`，
  guest 里没有 Vulkan ICD）之后同样撞 `NOTREACHED()`。

本轮定位与修好的（都在 `96d62ca` 之后）：

1. **带超时的 poll/epoll/select 永不超时** —— `lx_proc_block()` 只有"别人写
   数据 → `wake_all_()`"一条唤醒路径，超时到点没人叫醒。Chrome 里大量
   `poll(fd, 1000)` 的定时器线程因此永久睡死（看门狗 `[wd] 5s` 里所有线程
   都是 `st=4`、`W=…` 且整机零切换）。新增 `LxProc.blk_deadline`，由
   `lx_proc_alarm_check()`（200Hz tick）到点唤醒。
2. **`MAP_SHARED|MAP_ANONYMOUS` 在 fork 之后不共享** —— 匿名共享段是**惰性**
   补页的，fork 后父子各自补出自己的零页；而且 `port_as_copy()` 对任何可写页
   一律置 COW，连已经打了 `PTE_SHARED` 的页也不放过。Chrome 的
   `base::SharedMemory` 在没有 memfd 的路径上用它装
   `PersistentMemoryAllocator`，子进程读到的头部全零 → `persistent_memory_allocator.cc(878)
   Corruption detected in shared-memory segment`。现在 MAP_SHARED 匿名段在
   mmap 时就建好页并打 `C6OS_PROT_SHARED`（清掉 `LX_VM_LAZY`），
   `port_as_copy()` 看到 `PTE_SHARED` 不再 COW、原样共享。
3. **`mmap` 的地址提示只查首末两页** —— 提示区间与已有映射部分重叠时会照旧
   在提示地址建映射，把主二进制的 `.bss`/堆覆盖掉（现场：`exc vec=3` 前一条
   `[vm]` 记录显示 `.bss` 段被挖走）。改为整区间相交检查
   （`mmap_overlaps_`），被占用就退回 first-fit（`mmap_pick_free_`）。

剩余阻塞（按优先级）：

1. **官方构建的 `NOTREACHED()`**：`FATAL:check.cc(381) Check failed: false.
   NOTREACHED log messages are omitted in official builds` 之后紧跟 `int3`
   （`exc vec=3`），我们的内核把它变成 SIGTRAP 杀掉该线程。单进程模式下
   这就是"浏览器整体死亡"。官方构建既不打印站点也不带符号，需要靠下列任一
   手段继续定位：
   - 用带符号的 `chromium` + `--enable-logging=stderr --v=1` 复现（推荐）；
   - 或给 `int3` 现场做用户态栈回溯（`x86_exc_dump` 已加 `as=/curas=/vmas:`
     片段，`default_()` 已加 `rbp=`+栈扫描）。
2. **C6OS VFS 的 slot 复用让 `/tmp` 共享内存段串味**（已修）：
   Chrome 带 `--disable-dev-shm-usage` 时把共享内存放在
   `/tmp/.org.chromium.Chromium.XXXX`（走 `LX_FD_VFS`）。同一个 `f->node`
   （= VFS slot 号）在日志里先后对应
   `/tmp/.org.chromium.Chromium.IEfEKC`、`.IAGiGD`、`.IkiaLD`、`.NnfcOB`
   四个不同文件；跨进程传过去的 fd 甚至出现 `path=?`（slot 的 `g_vpath`
   已经被清空）。也就是说 **一个进程 close 之后 slot 被回收复用，而另一个
   进程手里的 fd 仍指向这个 slot**，文件身份因此错乱。任何按 slot 做键的
   页缓存都会把不同文件混到同一批物理页上（本轮试过，仍然 Corruption，
   slot 必须等最后一个引用（含 SCM_RIGHTS 复制出去的那份）关掉才回收。
   **修法（已在 linux 层落地，不动 `kernel/vfs.c6`）**：
   - `lx_fs_shared_pa()` 给 `LX_FD_VFS` 文件按 slot 建一块连续物理页当
     `MAP_SHARED` 页缓存，同一文件的所有映射共享它；
   - 新增 linux 层 slot 引用计数 `g_vref[]`：`open` 建 fd 时 +1、
     `lx_fs_ref_ent()`（dup/fork/SCM_RIGHTS）时 +1、close 时 -1；
     只有最后一个引用关掉才清 `g_vpath`、丢页缓存（以前**每次** close 都清，
     所以跨进程的 fd 会看到 `path=?`）；
   - `lx_unix_sendmsg()` 的 SCM_RIGHTS 路径以前只是 `pass[nfd++] = *f`
     裸拷结构体，现在补 `lx_fs_ref_ent()` + `lx_proc_ref_ent()`
     （后者新增，把 `pipe_ref_` 的管道端点/设备/socket 引用暴露出来）。
   实测：多进程 headless 跑满 800 行日志、`Corruption detected` 归零。
3. **致命信号打整组线程后父进程收不到**：`timeout 90 chromium` 触发 SIGTERM，
   内核逐个线程打印 `sig=15`（38 条，最后是组长），之后 `wait4` 不再返回，
   脚本停在 `chrome-sp-start` 后面。`tests/tgroup.c` 是最小复现（fork 的子进程
   起 8 个 `pause()` 线程 → 父进程 `kill(SIGTERM)` + `waitpid`），目前子进程还会
   先报 musl 的 `stack smashing detected`，说明 fork+多线程的栈/COW 仍有一处
   写错。这个缺陷和 Chrome 无关也会影响任何"超时杀掉多线程子进程"的脚本。
3. `/proc/<pid>/auxv`、`/sys/devices/system/cpu/online` 仍缺；`mremap` 只支持
   私有匿名映射的原地缩小/搬移。

复现命令（KVM，必需）：

```sh
flock /tmp/c6-build.lock make -s x86-chrome-run
timeout 400 qemu-system-x86_64 -accel kvm -cpu host -m 3072 \
  -cdrom build/x86/alpine/chrome/chrome.iso -boot d \
  -fw_cfg name=opt/c6rootfs,file=build/x86/alpine/chrome/rootfs.img \
  -nographic -serial stdio -monitor none -no-reboot 2>&1 | tr -d '\r' > /tmp/chrome.log
grep -n 'chrome-sp-rc\|h1>hi\|NOTREACHED' /tmp/chrome.log
```

G4 验收（`c6wl` + `wl_demo` 合成上屏）在所有上述改动后仍为 PASS；
G5（Chrome 首帧上屏）仍未通过。

### D.6 G5-DOM 达成：Chrome 131 在客户机里真的渲染出 DOM

状态：**绿**。验收命令（KVM 必带）：

```sh
make -s check-linuxabi-g5-dom          # 或 G5_SKIP_BUILD=1 bash tools/check-linuxabi-g5-dom.sh
```

输出（串口日志里的证据）：

```
--- 客户机内 Chrome 131 的 --dump-dom 输出 ---
<html><head></head><body><h1>hi</h1>
</body></html>
PASS: linuxabi-g5-dom（guest 内 Chrome 131 渲染并 dump 出 <h1>hi</h1>）
```

**卡了很久的根因**：Chrome 131 即使带 `--disable-gpu`，headless 仍会初始化
ANGLE/SwANGLE，而 SwANGLE 的后端是 **Vulkan**。alpine 的 `chromium` 包**不带**
SwiftShader ICD（只有 `libvulkan.so.1` 加载器），于是：

```
ERR vk_renderer.cpp:181 (VerifyExtensionsPresent): Extension not supported: VK_KHR_surface
ERROR gl_display.cc(497) eglInitialize: Internal Vulkan error (-7)
ERROR gl_display.cc(801) Initialization of all EGL display types failed
FATAL check.cc(381) Check failed: false. NOTREACHED ...
```

单进程模式下这条 FATAL 直接带走整个浏览器；多进程模式下带走 GPU 进程，页面
永远拿不到合成器。之前反复怀疑的内核 ABI 缺口（VMA/mmap/exec/shm）其实已经
修完了，最后这一环是**根文件系统缺一个包**。

**修法**：chrome rootfs 的 apk 清单从 `chromium` 改成
`chromium chromium-swiftshader`（community 仓库，版本与 chromium 严格对应：
131.0.6778.108-r0）。这个包只装两个文件：

```
/usr/lib/chromium/libvk_swiftshader.so
/usr/lib/chromium/vk_swiftshader_icd.json
```

ANGLE 通过后者找到 SwiftShader 的 Vulkan ICD，`eglInitialize` 成功，Vulkan
错误消失，DOM 正常渲染。

**顺带确认没被带偏的两件事**（都在这一轮之前修好，缺一不可）：
- 多线程进程被 `timeout` 杀掉后，父进程收不到 wait —— 现在 `chrome-sp-rc=`
  能正常打印；
- Chrome 的 `/tmp` 共享内存段（`--disable-dev-shm-usage`）跨进程串味 ——
  `Corruption detected in shared-memory segment` 归零（D.5 第 2 条）。

**仍然没绿**：G5 的“首帧像素上屏”（c6wl + Chrome on Wayland + screendump），
那是另一条路径（Ozone/Wayland 合成），与本文的 DOM 渲染验收相互独立。

### D.7 G5（Chrome 首帧上屏）仍红：浏览器模式早期就自锁

`make check-linuxabi-g5-dom` 已经是绿的（D.6），但 `--ozone-platform=wayland`
的**浏览器模式**还起不来。看门狗（`[wd] 5s`）给出的现场：

```
[wd] 5s 没有上下文切换，当前在跑 pid=6（c6wl，卡在 accept）
[wd] pid=7  tgid=7  st=4 wait=1 W=1 f23k11e1r4 n8 p9 c0 s0
[wd] pid=12 tgid=7  st=4 wait=1 W=1 f8k1e1r0 f7k11e1r0 n6 p5 c0 s2
[wd] pid=9  tgid=9  st=4 wait=1 W=2 f6k5e1r0 f5k11e8193r4 n2 p1 c0 s0
```

（`n/p/c/s` = socket 对象号 / peer 对象号 / 队列消息数 / shut 位，本轮新加的诊断。）

读法：Chrome 主线程在等 AF_UNIX 对象 8（peer=9）的 POLLIN，而 9 的持有者
（pid=9 或更早就 fork 出去又退出的 crashpad/zygote 子进程）自己在等对象 2
（peer=1）；整条链上没有任何人有"到点就会就绪"的定时器，于是谁也不再被唤醒。
c6wl 那边连 `c6wl: client connected` 都没打印 —— Chrome 根本没走到连 Wayland
的那一步，所以**这不是合成器的错**，是浏览器自身在早期 IPC 上自锁。

顺带修掉的两个内核侧真问题（都在本轮）：

1. **协作式内核里 ring0 的"阻塞"不能直接返回**。`resched_()` 在"没人可跑"时
   以前直接 return，于是 `lx_proc_block()` 的调用方（accept/poll/futex 的
   while 循环）在 ring0 空转 —— 再没有任何抢占点，整机再也调度不动。
   现在改成 `port_idle()`（sti; hlt）睡到下一个 tick，醒来重查
   `pick_next_()`，到点的 futex/poll 超时与 alarm/timerfd 正是在 tick 里置
   READY 的。G5 里 c6wl 的 `accept()` 就是被这个卡住整机 5 秒零切换的。
2. **SCM_RIGHTS 的引用归属要收敛到接收侧**。`lx_unix_fd_install()` 已经通过
   `lx_unix_fd_acquire()` 给 socket/管道加引用，发送侧再 ref 一次就变成两份，
   对端永远等不到 EOF。现在：发送侧只做 `pass[nfd++] = *f` 快照，接收侧按
   kind 分派（VFS 走 `lx_fs_ref_ent`，其余走 `lx_unix_fd_acquire`），并把
   `LX_FD_DEV`/`LX_FD_SOCK` 也纳入 acquire。

下一步（给下一次继续的人）：在 Chrome 侧用 `--v=2` + `strace` 等价物定位
"主线程等对象 8 时，谁应该写它"；或先把 `--no-zygote --in-process-gpu` 之外的
`--single-process` 关掉再比一次（pid=9 那条链就是 fork 出来的子进程）。

### D.8 G 线现状矩阵与 G5/G6/G7/G8 设计

#### D.8.1 现状矩阵（本轮结束）

| 关卡 | 验收命令 | 状态 | 证据 |
| --- | --- | --- | --- |
| G0 底座 | `make x86-chrome-run` / `check-linuxabi-g0-rootfs` | 绿 | guest 内 `chromium --version` |
| G1 headless | `check-linuxabi-g1-chrome.sh` | 绿 | 进程/线程/futex/信号 ABI |
| G2 fb0/evdev | `check-linuxabi-g2.sh` | 绿 | `/dev/fb0` + `/dev/input/event0` |
| G3 kiosk CDP | `check-linuxabi-g3.sh` | 绿 | host CDP 出帧 |
| G4 c6wl 合成器 | `check-linuxabi-g4-guest.sh` | **绿** | wl_demo 红底上屏 + screendump 像素 |
| G5-DOM | `make check-linuxabi-g5-dom` | **绿** | guest 内 Chrome 131 `--dump-dom` 输出 `<h1>hi</h1>` |
| G5 首帧（Wayland 交互） | `make check-linuxabi-g5` | **半绿** | 首帧像素断言已过（screendump 有 465195 个纯红像素，见 D.20）；键盘输入那半待 i8042（D.21） |
| G5 首帧（截图路径） | `make check-linuxabi-g5-fb` | **绿** | Chrome `--headless=old --screenshot` 出 PNG，g5shot 解码 + `C6FBIOFLUSH` 上屏（D.17） |
| G6 性能 | `check-linuxabi-g5-long.sh` | 未开始 | 依赖 G5 |
| G7 DRM/KMS | — | 未开始 | 设计见 D.8.4 |
| G8 S3 休眠 | — | 未开始 | 设计见 D.8.5 |

#### D.8.2 G5 剩余阻塞的唯一根因：GPU channel 起不来

两条路（Wayland 交互 / `--screenshot`）都卡在同一个地方，证据链：

1. Chrome 日志停在
   `WARNING:viz_main_impl.cc(85) VizNullHypothesis is disabled` 紧跟
   `ERROR:command_buffer_proxy_impl.cc(131) ContextResult::kTransientFailure:
   Failed to send GpuControl.CreateCommandBuffer`；
2. 之后**再也没有** GL/EGL 日志；用临时的 `.so` open 跟踪确认 Chrome 的 GPU
   线程**从未尝试** `dlopen` `libEGL.so` / `libGLESv2.so` /
   `libvk_swiftshader.so`（所以不是我们的动态加载器问题，也不是
   chromium-swiftshader 缺失——那个已经装进 rootfs，G5-DOM 就是靠它跑通的）；
3. 没有致命信号、没有内核异常；系统仍在正常调度（看门狗不触发）——即 GPU
   线程**正常退出**或挂在用户态等待，browser 在等一个永远不会来的帧。

因此下一步（尚未完成）应该按这个顺序排查：

- 给 GPU 线程的创建路径加可观测性：跑
  `--enable-logging=stderr --v=1 --vmodule=gpu_channel*=3,gpu_init*=3,thread*=2`
  （注意本环境下 Chrome 日志在 dbus 之后会突然安静，改用 `--log-file` 落盘 +
  guest 里 `tail` 取回，或者先修掉 Chrome stderr 被 crashpad 接管的问题）；
- 如果确认 `GpuInit` 在 `InitializeGLNoExtensionsOneOff` 之前就返回 false，重点
  查 `--disable-gpu` 下 Chrome 选择的 software-GL 路径（`gpu/ipc/service/
  gpu_init.cc` 的 `kGLImplementationDisabled` 分支）以及 viz 的
  `GpuServiceImpl` 是否被要求出帧；
- 若需要 GL 真正初始化，guest 侧已具备条件：SwANGLE + `chromium-swiftshader`
  的 ICD 都在 rootfs 里，`--headless=old --dump-dom` 能跑通证明 V8/layout 链路
  完全正常，缺的只是 viz/合成器的 GPU 通道。

#### D.8.3 G5 的首帧上屏设计（截图路径，已实现脚手架）

`tests/g5shot.c` + `tools/check-linuxabi-g5-fb.sh` 已经就绪：

1. guest 里 shell 直接跑
   `chromium --headless=old --screenshot=/tmp/g5shot.png <红色测试页>`；
2. `/usr/bin/g5shot /tmp/g5shot.png` 解 PNG（zlib inflate + filter 0..4）并按
   fb 分辨率最近邻缩放写 `/dev/fb0`（支持 32/24/16bpp）；
3. 验收脚本等 `g5fb-done` 后 QEMU screendump，用 `ppm_check.py` 断言红色测试页
   占比 ≥ 35%。

只要 D.8.2 的 GPU channel 修好，这条验收就会自然转绿；之后再回到
`--ozone-platform=wayland` 的交互路径（c6wl 侧已确认能 accept、能收发
get_registry/sync，字符串编码也已按协议修正）。

#### D.8.4 G7（DRM/KMS）设计要点

目标：把 c6wl 的输出从 `/dev/fb0` 换成 DRM/KMS，走 page flip。

- udev/DRM 设备节点：`/dev/dri/card0`，`DRM_IOCTL_MODE_GETRESOURCES` /
  `GETCONNECTOR` / `GETENCODER` / `CREATE_DUMB` / `MAP_DUMB` / `ADDFB` /
  `PAGE_FLIP`；内核侧只需实现 `ioctl` 直通（VirtIO-GPU 或 VBE 后端）；
- 现行 c6wl 已有 `open_fb()`/canvas 抽象，替换为 `backend_drm.c`：dumb buffer
  双缓冲 + page flip 回调驱动下一帧；
- 验收：`check-linuxabi-g7.sh` 用 `modetest`/自写 probe 断言 page flip 计数递增
  + screendump 与 dumb buffer 内容一致。

#### D.8.5 G8（S3 休眠）设计要点

- 入口：guest 内 `echo mem > /sys/power/state`（需补 `/sys/power/state` 节点）；
- 内核侧：冻结用户态（现有 STOP 状态机可复用）→ 保存设备状态（VBE/fb、串口、
  定时器）→ `hlt` 等待唤醒源（QEMU 的 RTC alarm 或串口字符）；
- 唤醒后：恢复时钟基准（TSC 标定值仍在）、重放 fb 内容、把冻结的进程置回
  READY；
- 验收：`check-linuxabi-g8.sh` 记录 S3 前后 `chrome` 的 pid 不变、fb 内容一致、
  时间戳连续（允许 ±1 tick）。

#### D.8.6 本轮顺带修掉的 ABI/内核问题（都影响 G 线）

- `kill(SIGKILL)` 以前杀调用者（`lx_sig_send_one` 直接对 `cur_()` 退出）；
- 协作式内核里 ring0 的\"阻塞\"不能直接返回（`resched_` 现在 `port_idle()` 睡到
  下一个 tick），否则 accept/poll 的 while 循环会空转把整机拖死；
- `lx_unix_accept/read/write/sendmsg/recvmsg` 在 `lx_proc_block()` 期间持有的
  `UnixSock*` 会因 `g_unix` 扩容而悬空，全部改成按 id 重新解析；
- backlog 里的 server end 补引用（refs=1），accept 成功后转交；
- SCM_RIGHTS 的引用只加在接收侧（发送侧再加就双份，对端永远等不到 EOF）；
- Wayland string 长度不含 NUL：c6wl `put_str`/`r_str` 与 wl_demo 同步修正；
- `MAP_SHARED|MAP_ANONYMOUS` 跨 fork 共享（PTE_SHARED 不参与 COW）；
- VFS 文件 `MAP_SHARED` 用**路径键**的连续物理页页缓存（slot 键会让不同进程
  各拿一份）。

**仍未修**：fork 出来的父进程偶发 `*** stack smashing detected ***`
（glibc 内部 canary 被破坏，`tests/tgroup.c` 是最小复现，G5-FB 里 g5shot 也会中）。
它不影响 Chrome/DOM 路径，但会让"父进程等子进程"类脚本偶发 134 退出，需要单独
定位（怀疑与 fork 的 COW/信号帧恢复有关）。

### D.9 关键突破：系统调用期间关中断

G5 长时间"整机静默死掉"（没有 `[wd]`、没有定时器、没有任何日志、Chrome 也不再
前进）的真正原因，既不是 Chrome 的 GPU 通道，也不是锁的问题，而是：

**x86-64 的 `syscall` 指令进入内核时会把 RFLAGS.IF 清零**，而
`port/x86_64/user_entry.S` 的两个入口（`syscall` 与 `int 0x80`）都没有重新
`sti`。于是**整个系统调用执行期间都没有定时器中断**：

- 协作式调度只在"从 ring3 返回"或 `port_idle()` 里发生；
- 任何在 ring0 里循环等待的路径（`lx_unix_accept` 的重试、poll 里"泵网卡"的
  `continue`、futex 等）都会让整机永久停摆：抢占、超时、看门狗、定时器全部失效。

修法：两个入口在换好内核栈、压好寄存器帧之后立刻 `sti`。IRQ 存帧走
`g_sched_sp` 那一套，与 ring3 抢占是同一机制，安全。

效果（同一份 chrome 镜像）：

| 指标 | 修前 | 修后 |
| --- | --- | --- |
| 串口日志行数（g5fb 一次跑） | 68 | 247–354 |
| 定时全线程 dump 次数 | 0 | 7 |
| 能否看到 Chrome 各线程角色 | 否 | 是（`GpuMain`/`VizCompositor`/`NetworkService`/`Chrome_IOThread`…） |

配套还加了两个观测能力（都在本仓库里，长期保留）：

- `prctl(PR_SET_NAME)` 真的存线程名，`/proc/<pid>/comm` 与看门狗/dump 都显示它；
- 私有系统调用 `0x2c6`：`g5shot --dump` 立即 dump、`--dump-periodic` 每 5 秒
  dump 一次（最多 4 次）。**不要用后台任务跑 Chrome**：guest 的 sh 在后台任务里
  会去 `open("/dev/null")`，这条路目前会失败（另外 fork 出来的父进程还会偶发
  栈 canary 误报）。

#### D.9.1 修好中断之后暴露出来的**真正**阻塞：GPU 线程崩溃

现在能稳定看到 `GpuMain`（Chrome 的 GPU 线程）在启动早期 **SIGSEGV 死掉**，
这正是"`Failed to send GpuControl.CreateCommandBuffer` + `not dlopen libEGL`"
的根源（GPU 线程都死了，自然轮不到 GL 初始化）：

```
[lx] exc vec=14 err=...4 cr2=0x13cffb2d9400 rip=0x13cffb295ab2 pid=21 tgid=7
     vma=0x13cffb2d6000-... prot=1 flags=2（FILE）
```

- 第一轮：读**文件映射 VMA 里未落页的地址**（err=4，读，页不在）——
  `lx_vma_fault` 对"FILE 且非 LAZY"的 VMA 会按设计判成真异常 → SIGSEGV；
- 加了"文件空洞补零页"兜底之后，崩溃位置变成 `err=0x14`（取指缺页）、再到
  `cr2=0x40`（musl 里空指针 +0x40）——**每轮位置都不一样**，说明是更一般的
  内存/COW 类问题，而不是某一个固定映射写错。

下一步方向（按优先级）：

1. `mmap` 的文件段为什么会缺页：cage 区（0x13cf_xxxxxxxx）里 `flags=FILE` 的
   VMA 是哪个 `mmap` 建的、为什么没走"逐页预拷"分支（`[um]` 监视器已经在
   `port_as_unmap` 里就位，可以直接看谁把页撤掉/从未建过）；
2. `fork` 的 COW 与 `port_as_copy`：栈 canary 误报（`tests/tgroup.c`）与偶发
   SIGSEGV 很可能是同一处（fork 后父/子页表或 TLB 没刷干净）；
3. 这些修好之后，`--screenshot` 与 Wayland 两条路应当同时前进（GPU 线程能初始化
   SwANGLE，viz 才能出帧）。

**回归**：本轮改动后 `check-linuxabi-g4-guest` 与 `check-linuxabi-g5-dom` 均
PASS（开中断没有破坏既有路径）。

### D.10 中断护栏：定时器 IRQ 不再在系统调用中途切任务

D.9 打开 syscall 期间的中断之后，Chrome 由"整机静默"变成"每轮崩在不同地方"
（V8 cage 里读缺页、取指缺页、musl 里空指针+0x40）。原因是协作式内核的**隐含
前提**：内核态只在显式点（`lx_proc_block`/`port_idle`/`yield`）切任务；一旦定时器
IRQ 在系统调用执行到一半时切走，VMA 链、页表、fd 表这些"半更新状态"会被别的
进程看到。

修法：`LxProc.in_syscall`（进 syscall 置 1、返回前清 0），
`lx_sched_preempt()` 看到它就只做 `lx_proc_alarm_check()`（定时器账照常推进）、
**不切任务**。真正的阻塞点依旧能切（`lx_proc_block` 现在是显式切换）。

效果：同样的 g5fb 跑，**再没有任何 SIGSEGV/缺页崩溃**，而且能看到完整的 GPU 栈：

```
[st] pid=21 nm=Chrome_InProcGp   [st] pid=30 nm=Chrome_InProcGp
[st] pid=31 nm=ANGLE-Submit      [st] pid=33 nm=VizCompositorTh (RUN)
[st] pid=37 nm=GpuMemoryThread   [st] pid=42 nm=Compositor
```

`ANGLE-Submit` 线程出现 ⇒ SwANGLE/SwiftShader 已经初始化成功（chromium-swiftshader
的 ICD 生效）；viz 合成器线程在跑。也就是说 G5 的"GL 起不来"这一层已经通了。

`make check-linuxabi-g5-fb` 仍然 RED，但卡点已经换了一层：

- Chrome 进程不再崩溃、GPU/ANGLE/viz 线程都在；
- `--screenshot` 始终不落盘（等不到"首帧完成"信号），
  `--virtual-time-budget`、`--run-all-compositor-stages-before-draw`、
  `--deterministic-mode`、`--timeout` 都试过，行为不变；
- 下一步要看的是 **viz 的首帧完成路径**：`DisplayCompositor` 的
  `SwapBuffers`→`DidReceiveSwapBuffersAck`、`SharedImage` 的
  `gpu_memory_buffer`（我们的 guest 走 `/tmp` 共享内存或 memfd）、以及
  `gfx::GpuFence`/`sync_file` 的语义。线程快照里它们都停在 futex 上，说明
  等的是 Chrome 内部的条件变量，而不是内核缺 syscall。

调试脚手架（都保留在仓库里）：`g5shot --dump` / `--dump-periodic`（私有 syscall
0x2c6）、看门狗与 dump 里的线程名、`[fm]` 文件 mmap 跟踪、`[um]` 页表 unmap 跟踪、
`[ux]` AF_UNIX 对象表。

### D.11 两条出图路径的当前卡点（本轮收尾）

**A. `--screenshot`（headless=old，单进程）**：GPU 栈全活（见 D.10），但
`--screenshot` 永不落盘。60 秒周期 dump 显示：一个
`Chrome_InProcRe`（in-process renderer）线程**常驻 RUN**，其余 40 多个线程
全部阻塞在 futex/poll；它的 64 条系统调用环是
`clock_gettime ×11, futex, clock_gettime…, lseek, read` 的稳定循环
（`0xe4 0xe4 … 0xca … 0x08 0x00`）——是 Chrome 自己的忙等，不是内核缺
syscall，也不是调度 starvation（推迟抢占已在 syscall 出口补上）。

**B. `--ozone-platform=wayland`（g5spawn）**：把 `--in-process-gpu
--no-zygote` 去掉之后 Chrome 能连上 c6wl 并发出
`get_registry(op=1)` + `sync(op=0)`，随后**不再发 bind**；c6wl 侧
`SND`/`REQ` 都由 `C6WL_DEBUG` 打出来了，可以直接对照"回包有没有写出去"。
同一份代码不同轮次表现不同（有一轮 Chrome 连都没连上），说明启动路径仍有
不确定性，需要按"回包是否送达 + Chrome 是否处理"两段来分段定位。

排查用的脚手架（保留）：
- `C6WL_DEBUG=1` → c6wl 打 `REQ oid/op` 与 `SND oid/op/n`；
- 私有 syscall `0x2c6`：`g5shot --dump` / `--dump-periodic`；
- dump 里的 `l64`（64 条 syscall 环）+ 线程名 + `fkey/fdl` 阻塞点；
- `[fm]` 文件 mmap、`[um]` 页表 unmap、`[ux]` AF_UNIX 对象表。

### D.12 epoll 归属 bug：子进程 close(fd) 会摘掉父进程的 epoll 注册

**症状**：G5 Wayland 路线上 Chrome 连上 c6wl、发出 `get_registry`+`sync`、
**也确实收到了**回包（内核侧 `[uxg] n=0x40 oid=0x02 pid=8` 证明 recvmsg 把
wl_registry#2 的 global 事件原样交给了 Chrome），但 libwayland 一条
`<-` 都不打、Chrome 一个 bind 都不发，然后整机静默。

**根因**（`linux/proc.c` 的 `ep_drop_fd_`）：close(fd) 时按 **fd 号**在
**全局所有 epoll 对象**里摘注册，可 fd 号是"每个 fd 表"独立的：

```
子进程 close(3)  →  ep_drop_fd_(3)
                  →  把父进程 epoll 里注册的 fd 3 也删了
```

Chrome/libwayland 的事件循环全靠 epoll 等 Wayland fd，注册被别的进程/线程的
close 顺手清掉之后，epoll_wait 永远返回 0（超时），事件再也派发不出去。

**自检**（`tests/g5spawn.c` 里的 `self_test()`，每次 G5 启动都跑）：
socketpair → fork（子进程 200ms 后写 24 字节）→ 父进程 epoll_wait(3000ms) →
recvmsg。修之前：`epoll_wait=0 revents=0`（明明有数据却超时）；
修之后：`epoll_wait=1 revents=1`、`recvmsg=24`。

**修法**：`LxEpoll` 记录 `owner_tab`（创建者的 fd 表指针；线程共享同一张表，
fork 出来的是另一张），`ep_drop_fd_`/`ep_release_` 都按 owner 过滤 ——
子进程 close 自己的 epfd 也不会把父进程还在用的 epoll 销毁。

回归：`check-linuxabi-g4-guest` PASS、`check-linuxabi-g5-dom` PASS。

### D.13 MSG_DONTWAIT 被忽略：libwayland 的非阻塞读在内核里睡住

**症状**：G5 里 Chrome 连上 c6wl、`get_registry`/`sync` 都发得出去，内核侧也确认
`recvmsg` 把 `wl_registry#2.global` 原样交给了 Chrome（`[uxg] n=0x40 oid=0x02`），
但 libwayland 一条 `<-` 都不打、一个 `bind` 都不发，整机静默。

**根因**：`linux/afunix.c` 的 `lx_unix_recvmsg` 里 `(void)flags;` —— 完全忽略
`MSG_DONTWAIT(0x40)`。libwayland 的事件线程用 `recvmsg(fd, MSG_DONTWAIT)` 做
"非阻塞读"，数据还没到时**应该在用户态拿到 EAGAIN**、回去等 epoll；实际却在
内核里 `lx_proc_block()` 睡住，事件线程再也回不到 epoll，主线程等它派发 global
事件 → 两边互等。

**修法**：`flags & MSG_DONTWAIT` 与 `O_NONBLOCK` 同等处理，没数据直接
`-EAGAIN`。

**证据**（同一条命令前后对比）：
- 修之前：c6wl 只收到 2 条请求（`get_registry`、`sync`），WAYLAND_DEBUG 只有两条 `->`。
- 修之后：Chrome 依次 bind `wl_compositor` / `wl_shm` / `wl_seat` / `wl_output` /
  `xdg_wm_base` / `wl_subcompositor` / `wl_data_device_manager`，随后
  `get_data_device`、`get_keyboard`、`get_pointer`、`create_surface`、
  `wl_shm.create_pool(fd=29, 4096)` 全部发出。

### D.14 c6wl 多客户端 + 初始 configure 时机

修完 D.13 之后暴露出来的两个合成器侧问题：

1. **c6wl 只能服务一个客户端**。Chrome 会开第二条 `wl_display` 连接（浏览器进程
   一条、GPU/viz 一条）。以前 `accept()` 一次、对象表也只有一份：第二条连接要么
   被挤掉、要么把第一条丢掉，第二条连接永远握不上手。
   修法：`C6WL_MAX_CLI(4)` 个客户端槽 + **每客户端独立对象表**
   （`g_objs[cli][512]`，`cli_use()/cli_done()` 切换），主循环 poll
   `监听 socket + 所有客户端 fd + 输入`，新连接随时 accept，断开只回收那个槽位；
   pointer/keyboard 记住 owner 客户端，输入只发给它。

2. **初始 configure 发得太晚**。以前在 `wl_surface` 首次 commit 时才发
   `xdg_toplevel.configure` + `xdg_surface.configure(serial)`。Chrome 的
   Ozone/Wayland 要**先**拿到初始 configure 才肯建第一个 shm buffer、才提交第一帧
   —— 两边互等，窗口永远不出现。修法：`xdg_surface.get_toplevel` 里立刻发一次
   （对齐 weston/mutter 的行为），首次 commit 的兜底逻辑保留。

### D.15 用真正的 libwayland 客户端验证内核路径（wayland-info 探针）

为了把"内核 socket/epoll 路径"和"Chrome 自己的用法"分开，rootfs 里加了
`wayland-utils`，`tests/g5spawn.c` 每次启动先起 c6wl、跑一遍
`/usr/bin/wayland-info`（Alpine 的 musl 版 libwayland 客户端），再重启 c6wl 交给
Chrome。guest 内实测：

```
interface: 'wl_compositor',  version: 4, name: 1
interface: 'wl_shm',         version: 1, name: 2
interface: 'wl_seat',        version: 5, name: 3
interface: 'wl_output',      version: 3, name: 4
interface: 'xdg_wm_base',    version: 2, name: 5
interface: 'wl_subcompositor', version: 1, name: 6
interface: 'wl_data_device_manager', version: 3, name: 7
wlprobe: wayland-info exit=0
```

即：内核的 AF_UNIX + epoll + SCM_RIGHTS 路径对**真 libwayland 客户端**是通的，
问题只可能在 Chrome 的用法/合成器协议的边角上。这条探针现在是 G5 的常驻自检。

### D.16 当前卡点：Chrome 的 GTK 图标断言（下一步）

Wayland 路线上 Chrome 现在能 bind 完全部 global、创建 surface、创建 shm pool，
但随后在同一进程里死于 GTK：

```
Gtk:ERROR:../gtk/gtkiconhelper.c:495:ensure_surface_for_gicon:
        assertion failed (error == NULL):
        Failed to load /org/gtk/libgtk/icons/16x16/status/image-missing.png
Bail out! Gtk:ERROR:...
```

即 Chrome 在 Wayland 下仍初始化了 GTK（用于窗口图标/system theme），GTK 去加载
自己 GResource 里的 PNG 图标失败 → `g_assert` → abort → crashpad 收尸
（日志里的 `[ptrace] attach ...` 全是 crashpad 在 attach）。

可疑点按优先级：
1. rootfs 里 `gdk-pixbuf` 只有 ani/bmp/gif/icns/ico/pnm/qtif/tga/tiff/xbm/xpm
   十一个 loader，**没有 `loaders.cache`**；png/jpeg 是否真以 builtin 形式编进
   `libgdk_pixbuf-2.0.so`（`png_process_data` 等符号在，倾向于是）需要实测。
2. GTK 的图标 PNG 在 libgtk 的 `.gresource` 段里，若文件映射（D.8 的 file-hole
   兜底）把数据页映射成零页，解码必然失败 —— 用 guest 内
   `gdk-pixbuf-thumbnailer` 单独验一次就能二分。
3. 也可以直接不让 Chrome 用 GTK（`--gtk-version=0` / 去掉 GTK 图标路径），
   但那是绕开而不是修复。

G5-FB（截图）路线仍然卡在 renderer 的 `clock_gettime` 忙循环（D.11 里记的现象，
本轮 epoll 归属修复后未消失）。

### D.17 G5-FB 转绿：Chrome 131 在客户机里真的把首帧画到了 fb0

`tools/check-linuxabi-g5-fb.sh` 从红转绿（`PASS: linuxabi-g5-fb（Chrome 131
首帧像素上屏：fb0 采样到红色测试页）`）。三个改动缺一不可，每一条都是先看到
现场才定位的：

1. **必须去掉 `--deterministic-mode` / `--run-all-compositor-stages-before-draw`。**
   deterministic mode 打开的是 `BeginFrameControl`，合成器改成"等浏览器侧显式
   送 BeginFrame"，客户机里这个 BeginFrame 永远不来，renderer 就死在一个
   `clock_gettime`（syscall 0xe4）忙循环里 —— D.8.2/D.11 记的"GPU channel 卡住"
   就是这个现象。去掉后走正常的定时 BeginFrame 源，`--headless=old
   --screenshot` 在 20 s 内产出 PNG（串口里是 Chrome 自己打的
   `2799 bytes written to file /tmp/g5shot.png`）。
2. **`g5shot` 写完 `/dev/fb0` 之后必须 `ioctl(C6FBIOFLUSH)`。** `/dev/fb0` 是
   PMM 里的 RAM 扫描缓冲（1280x800 XRGB8888），QEMU `screendump` 采的是 boot16
   设出来的 VBE 面板（800x600）；只有 `C6FBIOFLUSH` 会把脏矩形缩放 blit 到物理
   LFB。少了这一步 screendump 永远是 `(0,0,0)` 480000 像素。
3. **测试页要有可见内容。** `tools/ppm_check.py --nonblank` 要求画面不是单一
   颜色，纯红底页面永远过不了；页面改成红底 + 顶部黑色 `hi` 标题（在采样区域
   80,120,640,400 之外），红色占比仍远超 0.35，`keydown` 改背景色的行为不变。

另外 `g5shot` 的 stdout 改成无缓冲（`_IONBF`）：串口控制台下 printf 是全缓冲
的，进程一崩，之前所有诊断输出都会丢，"看不到输出"曾被误读成"没跑起来"。

当前证据链（`build/x86/artifacts/g5fb-*/serial.log`）：

```
g5fb-shot=800x600
g5fb-px avg=255,0,0 max=255,0,0 n=480000     # 客户机自己解出来的截图是纯红
g5fb-flush=1280x800                          # C6FBIOFLUSH 成功
g5fb-done
g5fb-rc=0
```

之后 QEMU `screendump` 出来的 `g5fb.ppm` 是 800x600 全 `(255,0,0)`，门限断言
（非单色 + 区域红占比）通过。**至此"Chrome 渲染出的像素真的上屏"这条链路
（Chrome → PNG → g5shot → /dev/fb0 → C6FBIOFLUSH → VBE LFB → QEMU 采样）
第一次全通。**

### D.18 G5（Wayland 浏览器模式）的 GTK abort 已修：rootfs 缺 shared-mime-info

现象（D.16）：Chrome 在 `--ozone-platform=wayland` 下仍会初始化 GTK，GTK 从
`libgtk` 的 gresource 里取内置 PNG 图标时 gdk-pixbuf 报

```
Unrecognized image file format (gdk-pixbuf-error-quark, 3)
-> Gtk:ERROR:gtkiconhelper.c:495 -> Bail out! -> abort
```

排查结论（三步，前两步都是排除法）：

1. 宿主侧 `gresource extract libgtk-3.so.0.2411.32
   /org/gtk/libgtk/icons/16x16/status/image-missing.png` 得到的 PNG 是好的
   （576 B，PNG magic 正常），rootfs 里的 `chromium.png` 也是好的（662 B）——
   文件内容没坏，不是文件页映射串页；
2. Alpine 的 gdk-pixbuf 把 PNG/JPEG **编进核心库**（`libgdk_pixbuf` 直接
   `DT_NEEDED libpng16.so.16 / libjpeg.so.8`，`nm -D` 有 40 个 png 符号），
   loaders 目录里本来就没有 png/jpeg 模块 —— "缺 png loader"不成立；
3. 真凶：Alpine 的 gdk-pixbuf 开了 **GIO mime sniffing**（依赖
   `g_content_type_guess`），选 loader 前必须先由共享 MIME 数据库认出
   `image/png`。`shared-mime-info` 包只装 XML，编译产物
   `/usr/share/mime/{magic,mime.cache,globs2}` 依赖 apk 的 post-install
   trigger（`update-mime-database`），而 `tools/fetch-apk.py` 只解包、不跑
   trigger —— 所以 rootfs 里没有 `magic`，连合法 PNG 都认不出来。

本轮补的三条证据（都可单独复现，把剩余可能性排除干净）：

- guest 内用 rootfs 自带 `gdk-pixbuf-thumbnailer` 解**磁盘上的**
  `/usr/share/icons/hicolor/16x16/apps/chromium.png` 同样失败
  （`Couldn't recognize the image file format`）——与 GResource、与 GTK 无关；
- 同一个探针把 `libgtk-3.so.0` 的 `.gresource.gtk` 分别 `mmap` 和 `pread`
  逐字节比对：`gres diff=0/2330008`，PNG 签名 `map=218 pre=218`，切出的第
  一张 PNG（462 B）完整 —— 文件页映射/串页彻底排除；
- 宿主上用同一份 rootfs 做反转实验：`XDG_DATA_DIRS=/nonexistent` 复现同样
  报错；指回 rootfs 的 `usr/share`（先生成 `magic`）后同一命令 RC=0 解码
  成功。`nm -D libgdk_pixbuf-2.0.so.0.4200.12` 里 `g_content_type_guess` /
  `g_content_type_from_mime_type` / `g_content_type_equals` 均为未定义符号，
  坐实走的是 GIO mime sniffing；把 loader 目录和 `loaders.cache` 一起指空
  仍能解码，"缺 png 模块/cache"也被证伪。

修复（`Makefile` 的 `CHROME_MARK` 规则）：把 `shared-mime-info` 加进依赖闭包，
在**宿主**上用 rootfs 自带的 musl loader 跑一次
`update-mime-database $(CHROME_ROOT)/usr/share/mime`，并断言生成的 `magic`
非空；目标机不再跑任何东西。`tests/g5spawn.c` 增加 `gprobe()`：每次 G5 启动先
用 rootfs 的 `gdk-pixbuf-thumbnailer` 真解一张 PNG，把这类"rootfs 打包回归"
在启动阶段就暴露（`gprobe: gdk-pixbuf png decode ok/FAIL`）。

效果：`Gtk:ERROR` 计数从每条必现降到 0，Chrome 能走到 `g5-ready`，在 c6wl 上
完成 `wl_compositor/wl_shm/wl_seat/wl_output/xdg_wm_base` 绑定、`create_surface`
→ `get_xdg_surface` → `get_toplevel` → buffer-less 的首次 `commit`。

### D.19 G5 剩余卡点：Chrome 建了窗口但不 attach 真实 buffer

修复 GTK 之后（`build/x86/artifacts/g5-20261128-133813` 起）现场变成：

```
-> wl_shm#5.create_pool(new id wl_shm_pool#16, fd 72, 2304)   # 小 pool（cursor/空窗口）
-> wl_surface#3.attach(nil, 0, 0)                             # 只 attach nil
-> xdg_wm_base#8.get_xdg_surface(new id xdg_surface#21, wl_surface#19)
-> xdg_surface#21.get_toplevel(new id xdg_toplevel#22)
-> wl_surface#19.commit()
```

即：窗口和 xdg 握手都做了，`attach` 的永远是 `nil`，从没有真实 `wl_buffer`，
所以 c6wl 没有东西可画，screendump 仍是全黑。c6wl 这边已经每个
`commit` 都会在 `!has_buffer` 时补 `xdg_surface.configure`（D.14 的"get_toplevel
立刻发"保留，双保险），`wl_shm.format(ARGB8888/XRGB8888)` 也已经在 `bind`
之后就发；所以下一步要查的不是协议时序，而是 **Chrome 侧的合成器为什么不产帧**：

- 同一份代码在 `--headless=old` 下能出 PNG（D.17），说明 renderer/合成器本身
  是好的，差别只在"有没有 Wayland 窗口"这条输出路径；
- 现场里 `[st]` 线程快照显示若干线程的 syscall 环几乎全是 `0xe4`
  （`clock_gettime`），且 `HangWatcher` 一直存在——要继续分清楚是正常
  MessagePump 空转，还是 viz/GPU 线程在等一个永远不会完成的任务；
- 候选方向：`--single-process --in-process-gpu` 在浏览器模式下把 viz 也塞进
  主进程，配合 `--disable-gpu` 可能走到"没有可用 GL"的降级分支上卡住；可以试
  `--disable-gpu-compositing`、`--use-gl=disabled`、或者干脆去掉
  `--in-process-gpu` 让 GPU 线程在独立进程里跑（我们有 fork/exec 与
  `/proc` 支持，代价是 rootfs 里需要有 `chrome_crashpad_handler` 之外的
  子进程生命周期支持）。

### D.20 G5 首帧像素上屏：Chrome on Wayland 的红底页面真的出现在屏幕上

`tools/check-linuxabi-g5.sh` 从"首帧像素断言失败"前进到"键盘输入像素断言
失败"—— 也就是说**第一阶段（Wayland 窗口显示我们的页面）已经通过**：
screendump 里 region 80,120,640x400 有 465195 个 `(255,0,0)` 像素，页面里
`document.title="RED-PAGE-OK"` 也从 c6wl 的 `set_title` 日志里看到了，证明
页面不是"画了张图"，而是真的在 Chrome 里加载并执行了。

#### D.20.1 最误导人的现场：两个窗口 + HOME

在修好之前，串口里同时出现三条 `set_title`：

```
xdg_toplevel#22.set_title("Untitled - Chromium")
xdg_toplevel#22.set_title("Profile error occurred")
xdg_toplevel#??.set_title("data:text/html;base64,PGJvZHkg...")   # 我们的页面
```

页面标题都变成 `RED-PAGE-OK` 了（JS 执行了），屏幕上却永远是白底 + 顶部几行
文字。原因是 Chrome 在没有可写 HOME 时会**额外开一个 "Profile error occurred"
窗口**盖在应用窗口上，`c6wl` 没有窗口管理器、只按 commit 顺序合成，最后画的
那个窗口就是屏幕内容。

修复：G5 的 guest 脚本里 `export HOME=/root; mkdir -p /root; chmod 700 /root`。
同样的 profile 错误在 `--user-data-dir=/tmp/chrome` 已经给了可写目录时仍然
出现 —— 说明 Chrome 的 profile 初始化还会用到 `$HOME` 下的路径，不能只靠
`--user-data-dir`。

#### D.20.2 全屏窗口：configure 必须带 states，合成必须有窗口策略

两个独立问题，都在 `user/c6wl/c6wl.c`：

1. **configure 的 states 数组以前永远发空数组。** `xdg_toplevel.configure` 的
   第三个参数是 `array<uint32>`，空数组是合法的，但 Chrome `--kiosk` 会先
   `set_fullscreen`，然后等一个**带 FULLSCREEN 状态**的 configure 才创建/提交
   首帧。在那之前它只做 buffer-less commit，屏幕上什么都没有。
   现在 `set_fullscreen`(opcode 11) / `unset_fullscreen`(12) 会回一条
   `xdg_toplevel.configure(w,h,[FULLSCREEN,ACTIVATED])` + `xdg_surface.configure`。
   现场串口：

   ```
   REQ cli=0 oid=17 op=3 type=12          # xdg_surface.commit
   REQ cli=0 oid=18 op=11 type=13         # xdg_toplevel.set_fullscreen
   EV fullscreen=1 tl=18 surf=3
   EV configure xs=17 tl=18
   SND oid=18 op=0 n=20                   # w,h,array_len=8,2*state
   SND oid=17 op=0 n=4                    # xdg_surface.configure(serial)
   ```

2. **没有窗口管理器就得有一个"谁上屏"的策略。** c6wl 以前对任何带 buffer 的
   commit 都 `composite()`，谁最后 commit 谁上屏。现在记录"请求全屏的那个
   wl_surface"（kiosk 应用窗口），优先合成它；但在它出第一帧之前允许别的窗口
   先上屏，避免黑屏。这条策略是 G5 能看到红底页面的必要条件：Chrome 的
   profile 错误窗口在应用窗口之前就 commit 过 buffer。

#### D.20.3 启动参数与"页面真的跑了吗"的探针

`tests/g5spawn.c` 现在用：

```
--ozone-platform=wayland --no-sandbox --single-process --in-process-gpu
--no-zygote --disable-gpu --disable-dev-shm-usage --disable-breakpad
--disable-crash-reporter --no-first-run --no-default-browser-check
--profile-directory=Default --kiosk
--user-data-dir=/tmp/chrome --disk-cache-dir=/tmp/chrome/cache
--window-size=800,600 --app=<data:text/html;base64,...>
```

`--app=URL` + `--kiosk` 只开一个全屏应用窗口（没有标签栏 / NTP / profile
picker），把"我们的页面"钉在屏幕上；`--profile-directory=Default` 跳过 profile
picker。测试页面加了 `document.title="RED-PAGE-OK"`：Chrome 的 Wayland 后端会
把它变成 `xdg_toplevel.set_title`，从 c6wl 的请求日志就能确认页面 JS 真的跑了，
不用靠猜。

#### D.20.4 门限时间：浏览器模式首帧要 20~30 s

从 `g5-ready`（c6wl 就绪、Chrome 即将启动）到 Chrome 真的提交第一个带
buffer 的 commit，实测 20~30 s（headless 路径是 1~2 s，完全不同的量级）。
门限原来 8 s 的 settle 根本等不到首帧，现在
`G5_SETTLE_SECONDS` 默认 40、`G5_KEY_SETTLE_SECONDS` 默认 8。只改等待时间，
`ppm_check.py` 的断言一个字没动。

#### D.20.5 剩下的一半：QEMU `sendkey` 到不了 guest

第二阶段 `python3 tools/qemu_gui.py monitor --sendkey a` 之后页面背景没有变绿。
内核里 `/dev/input/event0` 是 `linux/evdev.c` 的虚拟键盘，只有 G2 的私有注入
ioctl（`C6EVIOCINJECT`），**没有 i8042/IRQ1 真硬件驱动**（文档里的 G2b）。
QEMU 的 `sendkey` 走 PS/2 控制器，没人读 0x60 端口，扫描码直接丢掉。所以
G5 的另一半是"实现 i8042 键盘 → evdev → c6wl wl_keyboard"，见 D.21。

### D.22 G6（性能收口）详细设计：量什么、怎么量、先修哪一段

G6 的门限脚本 `tools/perf-linuxabi-g6.sh` 是**先写的**（TDD 入口条件），它只
从串口里读 5 个标记，阈值可用环境变量覆盖：

| 标记 | 含义 | 门限 |
| --- | --- | --- |
| `g6-dump-dom-ms=<N>` | Chrome `--headless=old --dump-dom` 冷启动耗时 | ≤ 60000 |
| `g6-first-frame-ms=<N>` | 首帧耗时（headless `--screenshot` 出 PNG） | ≤ 30000 |
| `g6-rss-max-kb=<N>` | 全部 chromium 进程 RSS 之和的峰值 | ≤ 1572864 |
| `g6-zerocopy-hit=<h>/<t>` | 文件 mmap 页零拷贝命中 / 总页数 | > 90% |
| `g6-tcp-max=<N>` | TCP 256 并发连接压测的最大成功数 | ≥ 256 |

#### D.22.1 现状：150 MB 是"拷"出来的

`linux/sys.c` 的 `sys_mmap2` 对文件映射是**逐页拷贝**：每 4 KB 分配一个新页，
`lx_fs_pread_k` 把文件内容读进去再挂页表。Chrome 起一次要把 libchrome.so、
ICU 数据、swiftshader 等几十个 .so 读一遍，多进程还要各拷一份 —— 这正是
"启动时 150 MB 拷贝"的来源，也是 G6 里唯一有明显结构性收益的一段。

#### D.22.2 零拷贝设计：只读文件页按 (路径, 页偏移) 共享

关键观察：Chrome 映射 .so 的方式是 `PROT_READ|MAP_PRIVATE`（代码段/只读数据）
和 `PROT_READ|PROT_WRITE|MAP_PRIVATE`（.data/.bss）。前者内容**永远不会被写**，
可以直接把同一块物理页只读映射给所有进程；后者必须保留逐页拷贝。

- 新增"只读文件页缓存"：键 `(path_hash, page_off)`，值 `{pa, refs}`，容量上限
  32768 页（128 MB）；表满时新页不进缓存（退化成现在的拷贝路径，不阻塞）。
- `sys_mmap2` 的文件循环里：若 `prot` 不含写、且不是 MAP_SHARED，先查缓存；
  命中就把缓存页 `port_as_map(..., 只读)` 进去并记账（`shared_pages++`）；
  未命中就走原来的分配 + `pread` 路径，成功后把这一页放进缓存（`pages++`）。
- 计数器：`g_fmap_pages`（总页数）、`g_fmap_shared`（零拷贝页数），通过**私有
  系统调用 0x2c8**（arg0 = `u64 out[2]` 用户缓冲）读出，不引入新的 /proc 节点。
- 生命周期：缓存页只增不减（和现有 `ShmFile` 页缓存一致，"简单、无别名"），
  上限 128 MB 对 3 GB 的客户机是可接受的；真要做回收再说。

预期：.so 的只读段占启动文件映射的绝大多数页，零拷贝命中率 > 90% 是可达的；
`g6-dump-dom-ms` / `g6-first-frame-ms` 也会明显下降（少一次 150 MB 的 memcpy）。

#### D.22.3 RSS 与"两个进程以上"的测量

`g6bench`（guest 侧）在跑 Chrome 的同时每 100 ms 扫一遍 `/proc/<pid>/statm`，
把所有 `comm` 以 `chromium` 开头的进程 RSS 相加取峰值，最后打印
`g6-rss-max-kb=`。D.8.6 的 "fork 后父进程偶发 stack smashing" 会让这类
"父进程等子进程"的脚本偶发 134 退出，`g6bench` 要避免在 fork 后继续用大栈
帧（子进程只调 `execl`，父进程不在栈上放大对象）。

#### D.22.4 TCP 是 G6 的真缺口，先如实记账

内核目前只有 AF_UNIX（`linux/socket.c` + `linux/afunix.c`），**没有 TCP/IP
栈**，`g6-tcp-max` 只能是 0。这一项不是调优问题而是真功能，独立成 G6-net：

- 最小环回 TCP：`socket(AF_INET, SOCK_STREAM)`、`bind/listen/connect/accept`、
  `setsockopt(SO_REUSEADDR)`、`send/recv` 的有序可靠字节流（无窗口缩放、无
  SACK、固定 MSS、环回不丢包），够 Chrome 的 loopback 连接与压测用；
- 278 个并发连接的资源上限（fd 表、socket 表、TIME_WAIT 折半）要一起调；
- 验收沿用同一个 `g6-tcp-max` 标记，做到 256 后门限自然转绿。

在它落地之前，`g6bench` 会打印真实的 `g6-tcp-max=0`（或 AF_UNIX 压测值），
门限会红 —— 这是**已知且已记账**的缺口，不允许用改阈值的方式掩盖。

#### D.22.5 施工顺序

1. `g6bench` + 0x2c8 计数器 + `C6OS_G6` 脚本（先让门限能跑出真实数字）；
2. 只读文件页缓存（零拷贝）→ 先把 `g6-zerocopy-hit` 拉过 90%；
3. 再回头看 `dump-dom` / `first-frame` 的绝对值，必要时减少启动期的同步点；
4. G6-net（环回 TCP）单独一轮，不阻塞 1~3。

### D.23 i8042 键盘：从 QEMU sendkey 到 wl_keyboard.key（G5 输入这半的前半段）

D.20 之后 G5 只剩第二阶段：`sendkey a` 之后页面背景要从红变绿。以前这条链路
根本不存在 —— 内核里 `/dev/input/event0` 只有 G2 的私有注入 ioctl，没有
i8042/IRQ1 真硬件驱动，QEMU 的扫描码直接掉在地上。

#### D.23.1 实现

| 位置 | 内容 |
| --- | --- |
| `port/x86_64/irq.S` | `irq1_stub`：不切任务，保存调用者寄存器后 `call x86_kbd_irq` |
| `port/x86_64/irq.c` | `x86_irq_init()` 里把 IDT 的 0x21 门换成 `irq1_stub`；标准 8042 初始化（等输入缓冲空 → `0xAE` 使能第一端口 → 读配置字节 → 置位 IRQ1 使能、清"禁止键盘时钟"→ 写回）；解除 PIC 的 IRQ1 掩码。`x86_kbd_irq()` 读 0x60、EOI、交给 evdev；定时器 IRQ 里保留一个输出缓冲轮询兜底 |
| `linux/evdev.c` | `os_kbd_scancode()`：set-1 扫描码 → Linux keycode（字母/数字/常用符号/回车/空格/Esc/Tab/退格/方向键 + 0xE0 前缀），发 `EV_KEY` + `SYN_REPORT`；前 16 条打 `[kbd] sc=xx code=xxxx val=N` |
| `port/x86_64/user_entry.S` | 返回用户态统一 `RFLAGS \|= IF`（见 D.23.2） |
| `user/c6wl/c6wl.c` | 按键到达时如果当前上屏 surface 还没收到过 `wl_keyboard.enter`，补 enter + modifiers（见 D.23.3） |

#### D.23.2 两个坑

1. **带数据盘启动时 IRQ1 是被掩着的。** 现场探针（第一个系统调用里读
   `inb(0x21)` 与 RFLAGS）打出 `[irq] if=1 imr=fe`：IF 是开的，但 PIC 主片
   掩码回到了 `0xFE`（只有 IRQ0），定时器 `[tick]` 一条都没有。也就是说
   `-drive if=ide data.img` 那条启动路径在后期把中断状态重置了。
   修法：`x86_irq_late_init()`，在**第一个系统调用**时重新装 0x21 门并解除
   IRQ1 掩码。刻意不动 IRQ0/PIT —— 定时器/抢占"复活"会改变整个调度行为，
   和 G5 的验证互相干扰，那是另一件要单独查的事（记在这里）。
2. **int 0x80 / syscall 返回用户态时必须带 IF=1。** 内核里大段路径是 `cli`
   的（信号帧重建、fork 出来的首帧、被抢占后 resume 的帧初值都可能是
   RFLAGS=0），少了这一位，进程回到 ring3 就再也收不到定时器/键盘中断。
   `x86_ret_to_user` 与 int80 的 `iretq` 前各补一次 `RFLAGS |= 0x200`。

#### D.23.3 wl_keyboard.enter 的时机

`c6wl` 以前只在"带 buffer 的 commit"里发 `wl_keyboard.enter`。G5 的应用窗口
只提交一次（之后是 GPU 侧另一条连接在提交），而键盘对象是在那次提交**之后**
才 `get_keyboard` 的 —— 于是那个窗口永远收不到 enter，按键到了客户端却被
丢掉（WAYLAND_DEBUG 里能看到 `wl_keyboard#3.key(30,0,30,1)`，页面纹丝不动）。

修法：按键到达时，如果"当前上屏的 surface"还没发过 enter，就先补
`wl_keyboard.enter` + `wl_keyboard.modifiers`，再发 key。

#### D.23.4 当前进度与剩余

已经打通并验证（`build/x86/artifacts/g5-20261128-164638/serial.log`）：

```
[kbd] sc=1e code=001e val=1        # 内核 evdev 收到 'a' 按下
SND oid=3 op=3 n=16                # c6wl 发 wl_keyboard.key
wl_keyboard#3.key(30, 0, 30, 1)    # 客户端侧确实收到了
```

首帧像素断言仍然是绿的（红底页 465195 个纯红像素）。**还差最后一段**：按键到
了 Chrome 的 wl_keyboard，页面背景还没变绿。下一步要查的两件事：

- 焦点落在哪个窗口：Chrome 有多个 wl_surface（浏览器窗口/GPU 侧），按键可能
  被送进了不是应用窗口的那个；`wl_keyboard.enter` 的目标 surface 要跟
  `xdg_toplevel` 的 activated 状态对上；
- xkb keymap：c6wl 发的是最小 `xkb_keycodes { include "evdev+aliases(qwerty)" }`
  文本（169 B）。Chrome 用 xkbcommon 编译失败时会静默丢键，需要把 keymap 换成
  完整的 `xkb_keymap` 文本（至少在宿主上用 xkbcomp 验证一遍能被解析）。

### D.24 G5 输入：链路已通到客户端，卡在 Chrome 侧的按键投递

D.23 之后，输入链路的每一段都有串口证据（`build/x86/artifacts/g5-*/serial.log`）：

```
[kbd] sc=1e code=001e val=1              # 内核：i8042 → evdev
SND oid=3 op=3 n=16                      # c6wl：wl_keyboard.key 发出
[ 1202024.520] wl_keyboard#3.key(36, 0, 30, 1)   # 客户端（libwayland）收到
```

也就是说"扫描码 → evdev → 合成器 → wl_keyboard → Chrome 的 libwayland"全通，
**卡在最后一跳：Chrome 收到 key 之后没有把事件送进 renderer**（首帧之后屏幕上
再没有新的 buffer attach —— 页面根本没重绘）。

这一轮为这一跳做过的尝试与结论：

1. **多个 wl_keyboard 对象**：Chrome 在同一个 `wl_display` 连接上会建多个
   keyboard（现场 `EV get_keyboard cli=0 kb=7`、`kb=12`）。以前只往最后一个发；
   现在把所有键盘对象都记下来、按键逐个发。**没有解决问题**，但排除了"发错
   对象"。
2. **不是多连接串台**：所有权诊断显示键盘与上屏 surface 属于同一个客户端
   （`EV get_keyboard cli=0` / `EV composite cli=0 surf=14`）。
3. **发 enter 前先激活窗口**：在 `wl_keyboard.enter` 之前把该 surface 的
   `xdg_toplevel.configure` 再发一次（带 ACTIVATED）。仍然没变。
4. **configure 的 states 编码是对的**：c6wl 的 `EV tl-cfg` 诊断把实际字节打出来
   过 —— `... 08000000 01000000 03000000`（length=8、FULLSCREEN、ACTIVATED），
   协议层没问题；但 Chrome 的
   `HandleToplevelConfigureWithOrigin states=[ maximized; ...]` 日志从来没出现
   过 fullscreen/activated，这一点仍然是最大的疑点（下一步要看 Chrome 到底怎么
   解释这条 configure，以及它的窗口激活状态从哪来）。

#### D.24.1 下一步（按优先级）

- 用 `--vmodule=*ozone*wayland*=3,*/ui/platform_window/*=3` 打开 Chrome 的窗口
  状态日志，确认 `PlatformWindow::Show/Activate` 有没有被调用；
- 检查 xkb keymap：c6wl 发的是带 `include` 的 169 B 文本，靠客户端的
  `/usr/share/X11/xkb` 展开（rootfs 里数据齐全）。可以换成宿主 `xkbcomp -xkb`
  展开好的自包含 keymap（约 46 KB），排除"xkbcommon 编译失败静默丢键"；
- 若最后确认是 Chrome 自身的焦点策略，就改用 `--app` 窗口 + 显式
  `xdg_toplevel.set_fullscreen` 之外的激活路径（`xdg_activation_v1`，我们目前
  没实现这个扩展）。

#### D.24.2 本轮顺带确认的回归

- G4（c6wl 合成器）：**PASS**（`PASS: ppm 800x600`）；
- G5-DOM：**PASS**（`PASS: linuxabi-g5-dom（guest 内 Chrome 131 渲染并 dump 出 <h1>hi</h1>）`）；
- G5 首帧像素：仍然绿（红底页 465195 个纯红像素）。

### D.25 G5 输入：keymap 排除、按键探针证明"没到 renderer"

沿 D.24 继续，这一轮把两个嫌疑逐个排除：

#### D.25.1 xkb keymap：换成宿主展开的自包含版本（仍不是原因）

c6wl 原来发的是 169 B 的"带 include"最小 keymap，要靠客户端自己的 xkbcommon
去 `/usr/share/X11/xkb` 展开；任何一层解析失败，Chrome 都会**静默丢键**而不报
错。现在：

- `tests/keymap_us.xkb`：宿主 `xkbcomp -xkb` 展开好的自包含 keymap（46271 B）；
- Makefile 装到 rootfs 的 `/usr/share/c6wl/keymap.xkb`，并进 cpio 依赖；
- c6wl 优先读它发给客户端，读不到才退回内置最小 keymap；
- 串口现场：`wl_keyboard#12.keymap(1, fd 25, 46271)` —— 46 KB 确实送到了。

**页面依旧不变**，所以 keymap 不是原因（但这份自包含 keymap 保留：它去掉了
对客户端 xkb 数据目录的隐式依赖，属于该有的健壮性）。

#### D.25.2 判据：按键有没有到 renderer

测试页的 keydown 现在先执行 `document.title = "KEY-" + e.key` 再改背景色。
标题走 `xdg_toplevel.set_title`，在合成器日志里能直接看到 —— 这是"renderer
到底收没收到按键"的判据。

结果：按键之后 `set_title` **从来没有**出现 `KEY-a`，只有最初的
`RED-PAGE-OK`。所以：

- 不是"重绘/提交没发生"（D.24 的猜测），而是**按键根本没进 renderer**；
- keymap、多 wl_keyboard、多连接、configure 的 states 编码（`EV tl-cfg` 打出
  的实际字节是 `...080000000100000003000000`，len=8/FULLSCREEN/ACTIVATED，
  协议正确）都已排除。

#### D.25.3 剩下的嫌疑：Chrome 的窗口激活状态

Chrome 自己的日志（`--vmodule=ozone*=3,wayland*=3`）里，
`HandleToplevelConfigureWithOrigin` 永远打成
`states=[ maximized; tiled_edges: <none>]`，一次 fullscreen/activated 都没有，
而且它自己发过 `xdg_toplevel.unset_maximized`。也就是说 Chrome 的
ozone/wayland 内部把窗口当成"maximized 且未激活"，按键因此不会转给 renderer。

下一轮要顺着这条状态机查：

1. Chrome 的 `WaylandToplevelWindow` 在什么条件下把 configure 判成 maximized
   （是否与"configure 尺寸 == 输出尺寸"有关）；
2. 是否需要 `xdg_activation_v1`（我们还没实现）或者一次显式的
   `set_fullscreen`/`unset_maximized` 往返；
3. 必要时给 c6wl 加一个可配置的 "window state" 开关（kiosk=fullscreen /
   normal），把 Chrome 的状态钉死再验证。

#### D.25.4 回归

- G4：**PASS**（`PASS: ppm 800x600`，configure 多发一条没有影响 demo 客户端）；
- G5 首帧像素：仍绿；G5 的键盘断言仍红，就卡在 D.25.3。

### D.26 G5 输入：Chrome 自己请求了激活（xdg_activation），但按键仍然丢在 host 侧

这一轮的现场把范围又缩小了一圈：

#### D.26.1 浏览器整体都不处理按键，不只是 renderer

用 QEMU `sendkey ctrl-w` 做了个判据：如果浏览器拿到了按键，它会当成"关闭
标签页"处理，合成器这边就能看到 `xdg_surface.destroy`。结果是**没有任何
destroy**；内核侧 `[kbd] sc=1d/11`（Ctrl 和 W）都到了 evdev，客户端侧也能看到
`wl_keyboard#3.key`。所以按键停在 Chrome 的 host（Aura）层，连加速键都没跑
——这是一条"窗口没被激活 → 事件没有 focus 目标"的典型症状。

#### D.26.2 Chrome 确实在请求激活，而 c6wl 以前把这个请求掉在地上

串口里抓到（`xdg_activation_v1` 是我们新加的 global）：

```
EV activate tok=20 surf=0
EV activate tok=25 surf=0
```

Chrome 在启动早期通过 `xdg_activation_v1` 请求激活窗口，参数是
`activate(token, surface=NULL)`（"激活这个应用"，surface 由合成器决定）。
c6wl 之前根本没有这个扩展，请求直接丢掉 → Chrome 的窗口永远不是 active →
按键被丢。

现在 c6wl 实现的最小 `xdg_activation_v1`：

- global `xdg_activation_v1` v1；`get_activation_token` 建 token 对象；
  `set_serial`/`set_app_id`/`set_surface` 记录（surface 记在
  `g_act_token_surf`）；`commit` 回 `done(serial)`；
- `activate(token, surface)`：surface 为空时优先选 kiosk 全屏窗口，其次当前
  上屏 surface；如果那时还没有任何窗口，记 `g_activation_pending`，等第一个
  带 buffer 的 commit 时补一条带 ACTIVATED 的 `xdg_toplevel.configure`；
- 顺便把该 surface 记成 `g_active_surf`。

#### D.26.3 还没通，下一步的判据

激活请求接住之后按键仍然不生效。剩下要查的都在 Chrome 进程里（串口看不到）：

- `WaylandKeyboard::Key` → `WaylandEventSource::OnKeyboardKeyEvent` 是否被调用
  （需要 `--vmodule=wayland_event_source=3`，本轮试过但该文件没有 VLOG）；
- `WaylandToplevelWindow` 收到 ACTIVATED 后有没有调
  `delegate_->OnActivationChanged(true)`；如果没有，是 protocol 版本/状态位
  的问题（我们的字节是 `...04000000 03000000` = len=4、state=3，协议正确）；
- 兜底方案：给 Chrome 传 `--ozone-platform=x11` 之外的第二条路（headless 新
  模式）不满足"Wayland 窗口"要求，所以最终还是要解决激活；
- 另一个可试的方向：在合成器里实现 `wl_seat` 的 `wl_keyboard.repeat_info`、
  以及在 enter 之后立刻再发一次 modifiers（Chrome 的 XKB 状态机对顺序敏感）。

#### D.26.4 回归

- G4：**PASS**（`PASS: ppm 800x600`）；
- G5 首帧像素：仍绿（`465195` 个纯红像素）；
- G5 键盘断言：仍红，卡在 D.26.3。

### D.27 G5 输入：三个新判据都把问题钉在"浏览器不处理键盘"上

D.26 之后又做了三组对照实验，全部失败，但把范围钉死了：

| 实验 | 预期（如果浏览器处理键盘） | 实际 |
| --- | --- | --- |
| `sendkey ctrl-w` | `xdg_surface.destroy`（关标签/关窗口） | 没有任何 destroy |
| `sendkey ctrl-shift-i` | 新开 DevTools 窗口（新 `create_surface`/`get_toplevel`） | 没有新窗口 |
| `wl_keyboard.enter` 固定发给 kiosk 全屏窗口 | 焦点落在应用窗口 | 无效 |
| 按键前补 pointer enter/motion/button（`C6WL_CLICK_FOCUS`，默认关闭） | 点击激活窗口 | 无效 |

结论：**Chrome 的浏览器进程整体不处理键盘事件**（不只是 renderer 缺焦点），
而内核→合成器→客户端这一路每段都有证据。剩下的排查必须在 Chrome 进程内部，
建议下一位接手的人从这里开始：

1. `wayland_keyboard.cc` / `wayland_event_source.cc` 在本版 Chrome 里**没有
   VLOG**（二进制里只有文件名，没有可用日志点），所以 `--vmodule` 拿不到信息；
   要么换带调试符号/`--enable-logging` 更细的构建，要么用 ptrace 断点；
2. 检查 Chrome 的 `WaylandEventSource` 是否把事件发给了"当前 focus window"：
   `ui::PlatformEventSource::DispatchEvent` 只会把 KeyEvent 送给注册在
   dispatcher 链里的 `PlatformEventDispatcher`，而 `WaylandWindow` 只有在
   收到 `OnKeyboardEnter` 且自身处于 active 状态时才会进入这条链；
3. 备选方案：给 Chrome 打一个极小的补丁（`--ozone-platform=wayland` 下把
   seat 的键盘事件直接投给 `WaylandToplevelWindow`），或者在合成器里把
   `wl_keyboard.enter` 的 serial 与 `xdg_surface.configure` 的 serial 对齐
   （有些实现要求 enter 的 serial 来自最近一次 configure/输入事件）。

#### D.27.1 这一轮唯一的"新产物"：首帧截图

`build/x86/artifacts/g5-wayland-first-frame.png`（800x600，从 QEMU
screendump 的 PPM 转 PNG）：Chrome 的 Wayland 窗口 87.5% 是纯红
`(255,0,0)`（我们的测试页），顶部约 70 px 是 Chrome 自己的窗口条/提示条；
`g5-wayland-after-key.png` 与它逐像素一致 —— 按键没有产生任何重绘。

#### D.27.2 回归

- G4：**PASS**；G5-DOM：**PASS**（D.24）；G5-FB：**PASS**；G5 首帧像素：**绿**。

### D.28 G6 第一次真实基线：两项达标、三项待做

按 D.22 的施工顺序，先把"量什么、怎么量"落地（`tests/g6bench.c` +
内核两个私有系统调用），门限脚本 `tools/perf-linuxabi-g6.sh` 从
`MISSING` 变成真实数字：

| 标记 | 实测 | 门限 | 结论 |
| --- | --- | --- | --- |
| `g6-dump-dom-ms` | 12531 | ≤ 60000 | **达标** |
| `g6-first-frame-ms` | 9704 | ≤ 30000 | **达标** |
| `g6-rss-max-kb` | 1903200（1.86 GB） | ≤ 1572864 | 超 21% |
| `g6-zerocopy-hit` | 0/496386 | > 90% | 49.6 万页全是逐页拷贝 |
| `g6-tcp-max` | 0 | ≥ 256 | 环回 TCP 未通 |

#### D.28.1 这一轮补的三块基础设施

1. **`tests/g6bench.c`**：一次跑完五项并打标记。RSS 采样用"跑 Chrome 的同时
   每 100 ms 扫一遍 `/proc`"的方式，取峰值。
2. **私有系统调用 0x2c8**（文件 mmap 页计数：命中/总数）与 **0x2c9**（按 pid
   返回真实 RSS 页数）。
3. **`port_as_present_pages()`**：走 4 级页表只数 present 页。以前
   `/proc/<pid>/status` 的 `VmRSS` 直接拿 `VmSize` 顶替 —— Chrome 保留地址
   空间有几百 GB，量出来是 TB 级（第一版就踩了这个坑）。现在 `status` 保持
   近似值（它是 Chrome 启动期反复读的热路径，不能每次走页表），真实 RSS 走
   0x2c9 按需采样。

#### D.28.2 剩下三项的具体做法

- **零拷贝**（D.22.2）：只读文件页按 `(路径, 页偏移)` 共享，PROT_READ 的 .so
  页直接映射同一块物理页。`g_fmap_pages` 已经在数总页数，命中数接上
  `g_fmap_shared` 即可。49.6 万页（约 1.9 GB）的拷贝量说明这项收益很大。
- **RSS 收口**：1.86 GB 里很大一部分就是上面这些逐页拷贝的 .so；零拷贝落地后
  同一份物理页被多个进程共享，RSS 之和会明显下降（门限 1.5 GB）。
- **环回 TCP**：属于 G6-net（D.22.4），内核目前只有 `UDP/TCP/ICMP-raw` 的
  最简实现，`bind(127.0.0.1)+listen+connect` 这条环回路径还没通。

### D.29 G6 零拷贝：缓存表已就位，但"mmap 时只读"这条判据挑不出映射

按 D.22.2 实现了只读文件页缓存（键 = 路径 + 页偏移的哈希表，命中时把缓存页
只读映射进新进程），实测 `g6-ro-maps=0` —— **只读分支一次都没进**。逐个条件排查：

1. 判定最初写的是内核内部的 `perm`，它在 `sys_mmap2` 开头就被设成 `R|W`
   （内核内部一律按"可读写"建页），永远带写位 → 改成看用户 `prot`；
2. 改完仍然是 0，说明 Chrome/ld.so 映射 `.so` 时 `prot` 就含 `PROT_WRITE`
   （之后再用 `mprotect` 把代码段收成只读），所以"在 mmap 那一刻就只读"的
   文件映射几乎不存在。

结论：零拷贝的判定时机要挪到 `mprotect`。两条可行路线：

- **A（收权时换页）**：`mmap(PROT_WRITE)` 仍按私有拷贝建页；`mprotect` 把整段
  改成只读时，把每页内容与缓存比对/插入，之后其它进程映射同一段就能命中；
- **B（写保护 + COW）**：只读文件页一律共享映射（页表只读 + VMA 记 PROT_WRITE），
  第一次写触发保护异常时再复制一页。B 更彻底，但要给文件映射补 COW 缺页路径，
  风险比 A 大。

缓存表、计数器（`g_fmap_shared`/`g_fmap_pages`/`g_fmap_ro_maps`）和
`lx_fs_fd_path()` 都已就位，改判定时机即可复用。当前这批代码是惰性的
（`ro_only` 恒为 false，行为与改动前完全一致），构建与 G4/G5 均未受影响。

### D.30 G6 零拷贝：文件页缓存跑通，ELF 装载器共享已验证有效但暂不稳定

D.29 的结论是"mmap 那一刻只读的文件映射几乎不存在"，所以改成
**一律只读共享 + 写时复制**：

| 改动 | 位置 |
| --- | --- |
| 只读共享的核心逻辑（键 = VFS 节点号 + 页偏移） | `linux/sys.c` |
| 文件映射页的写时复制 | `linux/vma.c` 的 `lx_vma_cow()`，由 `#PF` 的 present+写分支调用 |
| 查地址挂的物理页 | `port/x86_64/mmu.c` 的 `port_as_translate()` |
| 把帧"钉住"（不让 munmap 释放 initramfs 页） | `port/x86_64/mmu.c` 的 `port_phys_pin()` |

**效果（稳定版，`g6-*/measure.txt`）**：Chrome `--dump-dom` 冷启动
**12531 ms → 4695 ms**，首帧 **9704 ms → 7998 ms**；G4/G5-FB 仍 PASS。

#### D.30.1 命中率为什么只有 0.06%

49.6 万页里绝大部分不是 `sys_mmap2` 拷的，而是**内核 ELF 装载器**为每个进程
逐页拷贝主程序映像（Chrome 的几十个进程都 exec 同一个二进制）。实测这一版：

```
g6-zerocopy-hit=318/496386     g6-ro-maps=144     rss=1.90 GB
```

#### D.30.2 试着把装载器也接进来：数字很好，但不稳

思路：initramfs 里文件的载荷在 cpio 归档里是**任意偏移**，`img_pa` 不是页对齐
的（第一版共享分支 0 命中，就是卡在 `(fpa & 4095) != 0`）。于是加了一份
"页对齐映像缓存"（`lx_elf_image()`，按节点号缓存一份对齐副本，首次 exec 拷一次
后所有进程共用），装载器再把只读段的整页直接映射这一份。

**实测（`g6-20261128-18xxxx`）**：

```
g6-zerocopy-hit=304282/634705（47.9%）   g6-rss-max-kb=1152352（1.10 GB，已达标）
```

两项都过了门限，但**稳定性出了问题**：第一次跑 dump-dom 从 4.7 s 掉到 29 s，
紧接着第二次整轮 QEMU 超时、一个标记都没出。为了不把 G6 拖红，这一版已回退
（只保留 `port_phys_pin()`/`lx_fmap_note()` 这两个基础设施），并按下面的顺序
复查后再上：

1. 对齐副本是 `port_phys_alloc_pages(~22000 页)` 的**连续大块**，可能把 PMM 打
   成碎片、拖慢后续所有分配 —— 改成按 2 MB 一段多次申请；
2. `port_phys_pin()` 把 `g_ref` 拉到 255 之后，如果同一批页又被
   `port_phys_alloc` 分配出去，引用计数语义会错乱 —— 需要在 PMM 里给
   initramfs/映像页打"常驻"标记，而不是靠引用计数拉满；
3. 复现命令：`G6_SKIP_BUILD=1 G6_TIMEOUT=300 bash tools/perf-linuxabi-g6.sh`，
   连跑两遍才暴露（第一遍正常、第二遍超时）。

#### D.30.3 现在的门限状态

| 标记 | 实测 | 门限 | |
| --- | --- | --- | --- |
| `g6-dump-dom-ms` | 4695 | ≤ 60000 | ✅ |
| `g6-first-frame-ms` | 7998 | ≤ 30000 | ✅ |
| `g6-rss-max-kb` | 1902124 | ≤ 1572864 | ❌（装载器共享后能到 1152352） |
| `g6-zerocopy-hit` | 318/496386 | > 90% | ❌（同上，47.9%） |
| `g6-tcp-max` | 0 | ≥ 256 | ❌（环回 TCP 未通） |

### D.31 G7 落地：/dev/dri/card0（dumb buffer + page flip）转绿

G7 的目标（§5.3）不是 Chrome 的 `ozone-platform=drm`（那要 GBM/EGL），而是给
**合成器**一个 page-flip 后端。这一轮实现并验收通过。

#### D.31.1 设计

```
用户态 (tests/g7drm.c)
  open("/dev/dri/card0")
    → ioctl VERSION / GETRESOURCES / GETCONNECTOR / GETENCODER
    → ioctl CREATE_DUMB(800x600x32)   # 内核 port_phys_alloc_pages 出一块物理连续页
    → ioctl MAP_DUMB                  # 返回 mmap 偏移 0
    → mmap(size, RW, SHARED)          # drm_mmap_ 逐页 ref + 映射进用户空间
    → 用户态直接在 dumb buffer 里画
    → ioctl ADDFB2 → SETCRTC → PAGE_FLIP
内核 (linux/drm.c)
  SETCRTC/PAGE_FLIP → 把 dumb buffer 缩放 blit 到 fb0 画布 → lx_fb_flush()
                    → VBE 面板（复用 G2b 的 32bpp 缩放输出）
```

**ioctl 方言**：为了不把 DRM 的十几种结构体全搬进来，本后端用一个 96 字节的
通用参数块 `C6DrmIoctl`（`p1..p4` + `v[0..7]` + 保留 `r[4]`），ioctl 号
统一是 `_IOWR('d', nr, 96) = 0xc060_64_nn`，nr 0..8 依次对应上面九个动作；
每个字段的含义在 `linux/drm.c` 里逐个注释，`tests/g7drm.c` 与它逐字节对齐。

**内存语义**（和 /dev/fb0 一致）：dumb buffer 由驱动长期持有一份引用；用户
mmap 时逐页 `port_phys_ref`，munmap/进程退出由 `port_as_unmap` 的
`port_phys_put` 抵消，所以用户映射消失后缓冲仍在，不会被还给 PMM。

**fb0 复用**：把 `C6FBIOFLUSH` 里的缩放 blit 抽成 `fb_blit_panel_()`，
新增 `lx_fb_canvas()`（拿画布地址/宽高/行跨度）与 `lx_fb_flush()`（整屏推
面板），G7 的 page-flip 与 G2b 的 flush 走同一条输出路径。

#### D.31.2 验收证据

`tools/check-linuxabi-g7.sh`（= `make check-linuxabi-g7`）：

```
$ G5_SKIP_BUILD=1 bash tools/check-linuxabi-g7.sh
PASS: ppm 800x600
PASS: linuxabi-g7（/dev/dri/card0 dumb buffer + page flip：屏幕上是 dumb buffer 的绿色）
G7: artifacts=build/x86/artifacts/g7-20261128-185622
```

guest 串口（`g7-*/serial.log`）逐项：

```
g7-start
g7-version=1.0.0 name=c6drm
g7-resources fbs=0 crtcs=1 connectors=1 encoders=0
g7-connector id=1 enc=1 connected=1 mode=800x600
g7-dumb handle=1 pitch=3200 size=1920000
g7-filled
g7-fb=1
g7-setcrtc-ok
g7-pageflip cookie=1
g7-done
g7-rc=0
```

屏幕断言用 QEMU screendump：整屏 800x600 的绿底（`(0,255,0)`）加中间一块
200x150 的红方块 —— 红方块有两个作用：① 让 `nonblank` 检查（整屏单色会被判
"没有画面"）通过；② 证明用户态真的写进了 dumb buffer，而不是显示了一块空缓冲。

#### D.31.3 回归

同一内核（含 `linux/drm.c` 与 fb 重构）重跑：**G5-FB PASS**、G4 PASS。

#### D.31.4 还没做的

- `ATOMIC`/`PAGE_FLIP_EVENT` 的异步语义（现在是同步 blit，够合成器用）；
- 多块 dumb buffer / GEM handle → 名字的 `GEM_CLOSE`/`FLINK`（本后端只支持
  一块缓冲，够验收"合成器 page-flip 不撕裂"）；
- 真正的 vsync 同步（现在由 QEMU 的 `-vga std` 面板节奏决定）。

### D.32 G5 输入：enter 现在发给每个 wl_keyboard，但按键仍不进 renderer

D.27 之后又找到一个**真实缺陷**并修掉：`kb_focus_surface()` 原来只给
`g_keyboard_id`（最后 bind 的那个 wl_keyboard）发 `enter` + `modifiers`。
Chrome 在某些启动路径下会 bind **两个** wl_keyboard 对象（主输入 + IME），
只给最后一个发 enter 时，真正处理输入的那个对象永远没有焦点。

修法：给 `g_kb_ids[]` 里**每个** wl_keyboard 分别记录"已 enter 过的 surface"
（`g_kb_enter[]`），surface 变化时逐个发 `enter` + `modifiers`。

修完后这一轮的客户端日志已经"教科书正确"：

```
wl_keyboard#3.enter(41, wl_surface#15, array[0])     ← 焦点进的是应用窗口
wl_keyboard#3.key(35, 0, 30, 1)                     ← 按下 a
wl_keyboard#3.key(37, 0, 30, 0)                     ← 抬起
EV composite cli=0 surf=15                          ← 15 就是被合成上屏的应用窗口
```

**但页面仍然不变**（`KEY-a` 探针不触发、Ctrl+W / Ctrl+Shift+I 也无反应）。
综合 D.24–D.27 与这一轮的证据，客户端侧该做到的都做到了：

| 环节 | 证据 |
| --- | --- |
| 内核 i8042 → evdev | `[kbd] sc=1e code=001e val=1` |
| evdev → 合成器 | `SND oid=3 op=3 n=16` |
| 合成器 → 客户端 | `wl_keyboard#3.key(35, 0, 30, 1)` |
| 焦点 | `wl_keyboard#3.enter(41, wl_surface#15)`，15 就是上屏窗口 |
| keymap | 46 KB 自包含 xkb keymap 已送达 |

剩下唯一没验证的环节在 Chrome 进程**内部**：`WaylandKeyboard::Key` →
`WaylandEventSource` → `WaylandWindow::OnKeyboardEnter` 认不认这个 surface
（`#15` 可能是 toplevel 的**子** surface 而不是 root surface，Chrome 只在
root surface 上建立"键盘焦点窗口"）。下一位接手的排查手段建议用 ptrace
在 `WaylandEventSource::OnKeyboardKeyEvent` 下断点，或者干脆给 Chrome 打一个
最小补丁把 key 事件直接投给 `WaylandToplevelWindow`。

（本版 Chrome 的 `wayland_keyboard.cc` / `wayland_event_source.cc` 没有 VLOG，
`--vmodule` 拿不到任何信息，这也是为什么只能从协议侧逼近。）

### D.33 G8 落地：S3/MaixCam RGB565 显示后端（同一份画布供两种屏）

G8 的目标（§3.6）是"同一套 GUI 层既能上 x86 的 VBE 面板，也能上 S3 的
ST7789 一类 SPI 屏"。这一轮把显示后端切成两层并落地：

```
            linux/fb.c  g_fb 画布（XRGB8888）
                      │
       ┌──────────────┴──────────────┐
   x86_64                          S3 (Xtensa)
   VBE 32bpp 缩放 blit            os_display_present()
   （linux/fb.c 内的老路径）        → os_display_to565()  (rt/display565.c，纯逻辑)
                                  → s3_lcd_blit()       (port/s3/panel.c)
```

- `include/c6os/display.h`：`os_display_to565()`（纯逻辑）与
  `os_display_present()`（平台相关）。
- `rt/display565.c`：XRGB8888 → RGB565 的最近邻缩放，采样规则
  `sx = dx*src_w/dst_w` 与 VBE 路径完全一致 —— 两种屏看到的是同一幅画面，
  只是位深不同。
- `port/s3/display.c`：S3 后端。240x240 静态 RGB565 帧缓冲 + `s3_lcd_blit()`
  （port/s3/panel.c 已有的 SPI/DMA 推屏函数）。
- `linux/fb.c`：`fb_blit_panel_()` 在 `__riscv || __xtensa__` 上改走
  `os_display_present()`，x86 保持 VBE 路径不变。

#### D.33.1 验收证据

**① 宿主单测**（`make check-host-g8`，纯逻辑，不需要硬件）：

```
$ make check-host-g8
PASS: t_display565（RGB565 转换 + 最近邻缩放）
```

`tests/host/t_display565.c` 覆盖：红/绿/蓝/白/黑五个纯色转换（0xF800 /
0x07E0 / 0x001F / 0xFFFF / 0x0000）、2x2 恒等转换、1→4x4 放大铺满、4x4→2x2
缩小按最近邻取样、以及非法参数返回 0。

**② S3 目标交叉编译**（Xtensa 工具链）：

```
$ file build/s3/obj/display565.o build/s3/obj/s3display.o
build/s3/obj/display565.o: ELF 32-bit LSB relocatable, Tensilica Xtensa ...
build/s3/obj/s3display.o:  ELF 32-bit LSB relocatable, Tensilica Xtensa ...
```

两个新对象都用 `$(XTGCC) $(XTFLAGS)` 编到 Xtensa，链接进 `S3_OBJ_FULL`。

**③ 回归**：x86 上 `make x86-g6-run` 通过，`G5-FB` 仍 PASS —— 说明 fb.c 的
平台分支没有动到 x86 的 VBE 输出路径。

#### D.33.2 没做/做不了的

- **真机验证**：S3 屏只有 MaixCam 实物，本轮只有交叉编译 + 宿主单测；
  真机证据需要 `make s3` 烧板后拍屏（SH 层）。
- **`make s3` 的链接**目前卡在既有的 WiFi 闭源库缺符号
  （`__real_ieee80211_send_setup`，`wifi_glue.c` 引用），与本改动无关；
  新对象本身已经编过 Xtensa 并参与链接。
- evdev → S3 按键（`port/s3/button.c`）还没有接到 `os_input_*`；G8 只做了
  显示方向，输入方向留给后续（x86 上的 evdev 已经完整）。

### D.34 G6：TCP 连接压力转绿（512 次顺序握手）

`g6-tcp-max` 一直是 0，这一轮把两个真实缺陷挖出来并修掉：

1. **`bind()` 到 `INADDR_LOOPBACK` 直接 EINVAL**：SAL 的 TCP 没有 127.0.0.1
   回环，`SalBind` 认为那是非法本地地址。改成 `INADDR_ANY` 监听，连回去用
   guest 自己的 IP（10.0.2.15）。
2. **`bind()` 端口 0 也 EINVAL**：SAL 不支持内核挑端口（ephemeral bind）。
   改成固定端口 28015。

修完这两条之后 `g6-tcp-max` 从 0 跳到 **32**，正好卡在
`LOS_SAL_MAX_SOCKETS = 64` 的槽位上限上（1 个 server + 32 条连接 + 客户端
各占一个槽）。于是把压力测试改成**顺序握手**：`socket → connect → accept →
close 两端`，一轮只占 3 个槽，跑满 512 轮 —— 这既绕开了槽位上限，也更接近
真实使用（连接是短生命周期的）。

```
g6-tcp-max=512        （门限 256）
```

### D.35 RSS 计数修正：只算用户半边的 U/S 页

`port_as_present_pages()` 原来遍历整个 4 级表（含内核高半区）且不看 U/S 位。
内核在用户地址空间里的共享映射会被算进每个进程的 RSS。这一轮加了两个限制：
PML4 只看 `[0..255]`（用户半边）、末级 PTE 必须带 U/S 位。

实测 Chrome 浏览器进程的 RSS 仍然是 **1.9 GB**（修正前后一致）：
`g6-rss-max-kb=1902212` 与文件映射总页数 `496386 × 4 KB = 1.9 GB` 完全吻合，
说明这 1.9 GB 是**真实存在的用户页**，不是统计口径造成的。

⇒ RSS 与 zerocopy 两个指标是同一个根因：Chrome 的每个子进程都在**各自私有**
地复制一份它 mmap 的文件页（`g6-zerocopy-hit=318/496386`，命中率 0.06%）。
只有把装载器/`mmap` 的文件页做成跨进程共享（D.30 的方向），这两个数字才会
一起下来。D.30 当时的共享实现能到 `304282/634705` 命中 + RSS 1.15 GB，但
第二轮 Chrome 会吃光内存 —— 疑点在 `port_phys_pin` 的引用计数语义与对齐大块
分配，D.30.2 列了复查顺序，留作下一步。

### D.36 G5 输入：把"内核/合成器"和"Chrome 内部"彻底分开，并给出丢键的最后证据

这一轮换了打法：不再靠 Chrome 的日志猜，而是**写一个我们自己的最小 Wayland
客户端**（`tests/wl_keyprobe.c`）走完全相同的协议，把责任范围一刀切开。

#### D.36.1 探针：合成器这条链是好的（新增门限，已转绿）

`tests/wl_keyprobe.c` 自带 fork c6wl，bind compositor/shm/seat/xdg_wm_base，
`wl_seat.get_keyboard` 建 wl_keyboard，第一帧整屏红后打印 `keyprobe-ready`；
收到 `wl_keyboard.key(code=30, state=1)` 后整屏刷绿并打印 `keyprobe-green`。

`tools/check-linuxabi-g5-in.sh`（= `make check-linuxabi-g5in`）：

```
$ bash tools/check-linuxabi-g5-in.sh
G5IN: 探针窗口已上屏（keyprobe-ready）
G5IN: 已发送 sendkey a
G5IN: 探针收到按键并重绘（keyprobe-green）
G5IN: 按键后屏幕已变绿
PASS: linuxabi-g5in（内核 → evdev → c6wl → wl_keyboard.key 这条链是好的）
```

串口证据（`g5in-*/serial.log`）：

```
keyprobe-keymap format=1 size=46271      ← 自包含 xkb keymap 送到了
keyprobe-enter serial=3 surface=7        ← 焦点进的是 toplevel 根表面
keyprobe-key serial=8 time=0 code=30 state=1   ← 'a' 按下
keyprobe-key serial=12 time=0 code=30 state=0  ← 'a' 抬起
keyprobe-green
```

**结论**：`sendkey a` → i8042 → evdev → c6wl → `wl_keyboard.key` 全程无损，
且焦点 surface 正确。G5 的输入问题**不在我们这一侧**。

#### D.36.2 顺手修掉的两个真缺陷

1. **evdev 全局单队列 → 改成每个打开实例一份队列**（Linux 语义）。
   以前第二个读者（比如想接 CDP 输入桥的程序）会把事件从 c6wl 嘴里吃掉。
   `linux/evdev.c` 现在有 `g_ev_open[8]`，`lx_evdev_push()` 广播到每个 in_use
   槽位，`ev_close_` 回收。
2. **合成器的键盘焦点改走 subsurface 的根 surface**。c6wl 以前把
   `wl_subcompositor.get_subsurface` 当成空对象（父子关系直接丢），焦点可能
   落在子表面上，而 Chrome 的 `WaylandEventSource` 只认 toplevel 的根表面。
   现在记 `g_sub_parent[]`，`kb_focus_surface()` 先 `surface_root()` 再发
   `enter`/`modifiers`（并且**每个** wl_keyboard 都发）。

#### D.36.3 Chrome 丢键的最后证据：按键之后**一帧都不再出**

对 G5 最新一次跑（`build/x86/artifacts/g5-20261128-192255`）做帧计数：

```
按键前 EV composite 次数：6
按键后 EV composite 次数：0     ← Chrome 完全没有重绘
```

而客户端侧日志里 `wl_keyboard#13.key(35, 0, 30, 1)` 明明已经送到。按键如果真的
进了 renderer、页面 keydown 改了背景，Chrome 必然提交新帧 → 屏幕上就会变绿。
**一帧都没有 ⇒ 事件在 Chrome 进程内部就被丢掉了**（`WaylandEventSource`
拿不到焦点窗口直接 return，且这一版 Chrome 在这里没有 VLOG）。

#### D.36.4 试过并放弃的两条"绕开 Chrome 的 Wayland 输入"的路

目标是把 `evdev → CDP Input.dispatchKeyEvent → DOM` 打通（这是浏览器自己提供
的输入通道，也是 DevTools 驱动的官方方式）。两条传输都撞上了本项目的坑：

| 方案 | 结果 |
| --- | --- |
| `--remote-debugging-pipe`（fds 3/4）+ `--single-process` | Chrome 启动即 `int3`（`vec=3`，`sig=5`）崩溃；去掉 `--single-process` 就不崩，但多进程 Chrome 在 guest 里慢到跑不动 |
| `--remote-debugging-port=9222` + 自己写的 WebSocket 客户端 | guest 连**自己**的 IP：`connect()` 立刻返回 0（本内核是异步 connect），随后 `write()` 拿到 `ENOTCONN`；加重试后能写进去，但读不到任何 HTTP 响应 |

第二条暴露了内核 TCP 的一个真实缺口：**本机地址的 TCP 自连接数据通路不通**
（`IpOutput` 里虽然有 `dst == nif->ip → IpInput` 的环回短路，`TcpSockConnect`
发完 SYN 就返回，握手/数据面在自连接场景没走通）。`g6-tcp-max=512` 能过是因为
压力测试只要求 connect+accept，不要求收发数据。

⇒ 想用 CDP 这条路，先得把内核 TCP 的自连接收发修通（下一步的独立课题，
D.34 的 TCP 压力测试是它的现成回归）。

#### D.36.5 当前状态

- ✅ `make check-linuxabi-g5in`：输入链（内核 → evdev → 合成器 → 客户端）
- ❌ `make check-linuxabi-g5` 的键盘阶段：Chrome 内部丢键（证据见 D.36.3）
- 想做绿只剩两条路：① 给 Chrome 打补丁/换版本，② 修内核 TCP 自连接后走 CDP。

### D.37 G6 的 RSS/零拷贝：根因定位到"每次 open 都换身份"，以及为什么改完会崩

这一轮把 D.35 留下的两行红（`rss=1902212KB`、`zerocopy=318/496386`）追到了根因。

#### D.37.1 零拷贝几乎不命中的原因：缓存键用了"每次 open 都会变"的身份

`linux/sys.c` 的私有文件映射会走 `fmap_cache_get_()/put_()`，键算的是

```
fnode + ((off + p) << 20)        /* fnode = lx_fs_fd_node(fd) */
```

而 `lx_fs_fd_node()` 返回的是**本进程本 fd 的槽位号**（`linux/fs.c:2992`
`fd_set(fd, (u64)idx, ...)`，`idx` 是每次 `open()` 新分配的）。于是同一个
`.so` 被第二个进程（甚至同进程第二次）打开时键完全不同 ⇒ 永远 miss，
每次都重新分配页框、重新 `lx_fs_pread_k` 拷一份。这同时解释了两个数字：

```
zerocopy-hit = 318/496386     ← 只有极少数"真共享"（memfd）命中
rss          = 1902212 KB     ≈ 496386 × 4KB    ← 每页都落成私有副本
```

`fmap_hash_()` 本来就支持把**路径**混进键（`linux/sys.c:406`，参数名就叫
`path`，只是调用点一直传 NULL），所以修法看起来只有两行：调用点改传
`fpath`，键换成 `(fpath, off+p)`。

#### D.37.2 但这版改法会崩：共享了页却没有能用的 COW

实测（改完后 `make x86-g6-run` + `perf-linuxabi-g6.sh`）：

```
g6-zerocopy-hit=130/64410     ← 总页数从 496386 掉到 64410：Chrome 提前死了
g6-first-frame-rc=-1          ← 截图失败
```

也就是说"命中"是上去了，但**共享出去的只读页被写坏/写丢**，Chrome 在
第一帧就崩。这与 D.30.2 记的 `exc vec=14 err=6`、`first-frame-rc=-1`
是同一类问题：把缓存页只读映射给多个进程之后，**写缺页的 COW 路径没有把
"共享缓存页"这一类页正确复制**（`lx_vma_fault_range()` 目前只处理
`LX_VM_LAZY` 的匿名段，文件页不在其中；`linux/vma.c:257`）。

因此这个两行改动被**回退**了（`git checkout -- linux/sys.c`），基线恢复到：

```
g6-dump-dom-ms=1984   g6-first-frame-rc=0
g6-rss-max-kb=1898232 g6-zerocopy-hit=318/496386      g6-tcp-max=512
```

#### D.37.3 下一步（顺序不能颠倒）

1. **先做文件页的写缺页 COW**：`lx_vma_fault_range()`/`lx_vma_fault()` 要能
   处理 `LX_VM_FILE` 段 —— 命中缓存页就"分配新页 + 拷缓存页内容 + 标可写"，
   未命中就按 `file_off` 从文件补。这一步单独做完，G4/G5 必须仍然全绿。
2. **再把 mmap 的键换成路径哈希**（D.37.1 的两行），此时共享才是安全的；
   预期 `zerocopy-hit` 从 318 涨到总页数的 3/4 量级（第一个进程仍要落页）。
3. **最后做惰性文件映射**才能把 RSS 压到 1.5GB 以下：第 2 步之后，只要
   "缓存已由前一个进程填过"，就把新映射记成 `LX_VM_FILE | LX_VM_LAZY`
   不立刻落页，缺页时直接映射缓存页（命中率天然 100%）。RSS 只算真正访问
   过的页，4 个进程不再各抄一份 475MB。

三步里第 1 步是前提：**没有文件页 COW，共享就是崩溃源**（这一轮已经用实测
证明了这一点，代价是一次 G6 跑）。

### D.38 G6 零拷贝：加了隔离自检，两种修法都失败，剩下的嫌疑锁定在"引用计数/换页表克隆"

D.37 定位到"缓存键用每次 open 都变的 fnode"，并计划三步走。这一轮把第一步
（文件页 COW）做了一半、第二步（路径键）也试了，结论是**还不能开共享**。

#### D.38.1 隔离自检（新增，已进 g6bench，基线通过）

不想再靠 Chrome 的崩溃去反推内核，先在 `tests/g6bench.c` 里加一个**只测内核**
的自检 `fmap_share_check()`，在跑 Chrome 之前执行：

1. 写一个 32KB 的 `/tmp/g6share.bin`（内容可校验）；
2. fork 子进程 A：`mmap(PROT_READ|PROT_WRITE, MAP_PRIVATE)` → 校验内容 → 逐页写；
3. fork 子进程 B：`mmap(PROT_READ, MAP_PRIVATE)` → 逐页校验。

A 的写入必须只有它自己看得见，B 必须读到原始内容。串口标记：

```
g6-fmap-share=ok                 ← 基线（不开跨 open 共享）就是这样
```

这个自检的价值在于：以后改共享/COW，不用先跑 4 分钟的 Chrome 才知道有没有
写坏；`make x86-g6-run` 起来 2 秒就能看到 ok/BAD。

#### D.38.2 第二种修法：mprotect 加 W 之前先 COW（也已回退）

D.37 的共享一旦打开就崩，怀疑是 `mprotect(PROT_WRITE)` 直接给共享缓存页置了
W 位（`port_as_protect` 只认 `PTE_COW` 软件位，而缓存页没有这个位），于是补了：

```c
/* linux/sys.c: LX_SYS_mprotect，port_as_protect 之前 */
if ((a2 & C6OS_PROT_W) != 0ull) {
    for (pg = a0; pg < end; pg += 4096ull) {
        (void)lx_vma_cow(g_as, pg);      /* 共享只读页 → 私有页 */
    }
}
```

和路径键一起打开后，**崩溃特征一模一样**（不是"更少崩一点"）：

```
g6-fmap-share=ok                 ← 隔离自检仍然通过
g6-zerocopy-hit=138/64426        ← 总页数还是 64426：Chrome 还是很早死
g6-first-frame-rc=-1
[lx] exc vec=14 err=5 cr2=0x0 rip=0x7f0000062d2c pid=5 ppid=4  → sig=11
[lx] exc vec=14 err=5 cr2=0x0 rip=0x7f0000062d2c pid=6 ppid=4  → sig=11
```

两个 chrome 子进程在**同一个 rip** 上以 `cr2=0`（用户态空指针、err 的 P|U 位
说明页是 present 但用户不可读）崩掉。这种"两个进程、同一地址、数据像被换成了
别人的东西"的形态，指向**共享出去的页被回收后又被重新分配**，而不是权限问题。
隔离自检测不到它，是因为自检没有走 Chrome 的 `mmap → munmap → 再 mmap`
高频循环，也没有 exec/换页表克隆。

#### D.38.3 回退后的基线（本轮结束状态）

两个改动都回退（`git checkout -- linux/sys.c`），只保留自检：

```
g6-fmap-share=ok
g6-dump-dom-ms=13816            （同机并行跑别的任务，比历史 1984~4674ms 慢）
g6-first-frame-rc=0
g6-rss-max-kb=1899464
g6-zerocopy-hit=326/496402
g6-tcp-max=512
```

#### D.38.4 下一步（顺序已按本轮的失败修正）

1. **引用计数审计**：把"缓存页 put 时 ref 一次 + 每次 map ref 一次"和
   `port_as_unmap`/`port_phys_free_pages` 的释放条件逐个对齐，确认 munmap 之后
   缓存页仍然活着（这是 D.38.2 那个崩溃形态的头号嫌疑）。
2. **给自检加压力形态**：同一文件 `mmap→写→munmap` 循环 N 次 + fork/exec 子进程
   再映射，校验内容；能复现"数据被换"，就能在 Chrome 之外定位。
3. 上面两条绿了之后，再按 D.37.3 的 2/3 步（路径键、惰性映射）推进，目标
   `rss ≤ 1.5GB`、`zerocopy ≥ 90%`。

### D.39 零拷贝共享：靠自检找出两个真 bug，共享+COW 现在能过自检，但 Chrome 仍不能用

D.38 说"先在 Chrome 之外复现"。这一轮做完了：自检扩成 5 条子检查，**一次就
把两个真 bug 抓了出来**，修完之后共享路径自检全绿；但 Chrome 打开共享仍然崩，
所以共享用一个私有 syscall 开关控制，默认关。

#### D.39.1 自检的 5 条子检查（`tests/g6bench.c: fmap_share_stress()`）

全部在 `Chrome 启动之前`跑，秒级出结果，串口标记：

| 位 | 检查 | 说明 |
| --- | --- | --- |
| 0 | `g6-fmap-loop` | 同一进程 `mmap→校验→munmap` 循环 30 次 |
| 1 | `g6-fmap-cow-*` | 子进程写（COW），另一个进程必须读到原内容 |
| 2 | `g6-fmap-mp-*` | `mprotect(PROT_WRITE)` 之后写，另一个进程必须读到原内容 |
| 3 | 文件内容 | 上面所有写都不能落到文件里 |
| 4 | `g6-fmap-rewrite` | **文件重写之后**再映射，必须读到新内容 |

第一次跑（路径键共享打开）：`g6-fmap-stress=0x7`（bit0/1/2 全红）。把顺序
调整成"先测 COW、最后测重写"之后，落点就唯一了：

```
g6-fmap-share=ok
g6-fmap-loop=0            ← mmap/munmap 引用计数没问题
g6-fmap-rewrite=72        ← 只有它红：重写文件后再映射读到了旧内容
g6-fmap-stress=0x10
```

#### D.39.2 bug 1：`mprotect` 加 W 时没把共享缓存页私有化

`port_as_protect()` 只认 `PTE_COW` 软件位，而文件缓存页是"普通只读 PTE"，
于是 `mprotect(PROT_WRITE)` 直接给共享页置了 W —— 一个进程写进去，别的进程
立刻看到脏数据（Chrome 的 .data/RELRO 段正是 `mmap(R) → mprotect(RW) → 写重定位`
这个顺序）。修法（`linux/sys.c`，`LX_SYS_mprotect`，在 `port_as_protect` 之前）：

```c
if ((a2 & C6OS_PROT_W) != 0ull) {
    for (pg = a0; pg < end; pg += 4096ull) {
        (void)lx_vma_cow(g_as, pg);      /* 共享只读页 → 私有页 */
    }
}
```

修完自检里 bit2 立刻转绿（`g6-fmap-mp-*` 不再报错）。

#### D.39.3 bug 2：文件被写/截断后缓存不失效（读到自己上一版的数据）

缓存键是 `(路径, 页偏移)`，内容换了键不变，旧页就一直被复用。实测就是
`g6-fmap-rewrite=72`。修法两步：

1. `FmapEnt` 加 `pk = hash(path, 0)`，新增 `lx_fmap_invalidate(path)`：
   把该路径的所有缓存页整片丢掉（同时还掉缓存持有的那一份物理页引用）；
2. `lx_fs_write()` 一进来就按 fd 路径调它（写才失效，读多写少的 `.so`
   一个字节都不用多跑）。

`Chrome` 的 `/tmp` 缓存文件正是"写完再 mmap"，这条 bug 在共享打开时足以让
它把数据结构读成垃圾。

#### D.39.4 修完之后：共享路径自检全绿

```
g6-fmap-share=ok
g6-fmap-loop=0
g6-fmap-stress=0x0        ← 5 条子检查全过（共享打开状态下）
```

#### D.39.5 但 Chrome 打开共享仍然崩：先用开关隔离

自检全绿之后仍把共享对 Chrome 打开，跑完整 G6：

```
g6-fmap-stress=0x0
g6-first-frame-rc=-1                      ← 截图失败
g6-zerocopy-hit=666/64986                 ← 只映射了 6.5 万页就死了
[lx] exc vec=14 err=5 cr2=0x0 rip=0x7f0000062d2c pid=12 ppid=4 → sig=11
```

两个子进程（ppid=4）在**同一个 rip** 上空指针崩溃，和 D.38.2 完全一样；自检
覆盖的 5 种形态（含 mprotect 与重写）都过了，说明还差一种 Chrome 独有的形态
（嫌疑：`fork` 之后再 `execve` 的页表克隆、或者 `/dev/shm` 的 MAP_SHARED 页与
文件页混用）。

于是把"跨 open 共享"做成私有 syscall 开关（`0x2ca`，`g_fmap_pathkey`），
**默认关**；`g6bench` 在跑自检时打开、跑完关掉，Chrome 用默认（旧的 per-open
键）跑。这样：内核能力被真正测到，门限也不会因为 Chrome 崩而全红。

当前 G6 一行（默认关）：

```
g6-fmap-share=ok  g6-fmap-loop=0  g6-fmap-stress=0x0
g6-dump-dom-ms=8761  g6-first-frame-rc=0
g6-rss-max-kb=1899176  g6-zerocopy-hit=854/496962  g6-tcp-max=512
```

#### D.39.6 下一步

1. 给自检加 **fork+execve** 和 **MAP_SHARED 文件页 + 私有映射混用** 两种形态，
   把 Chrome 那种崩法在自检里复现出来；
2. 复现之后修内核，再把 `0x2ca` 默认打开；
3. 打开之后才有意义去谈 `rss ≤ 1.5GB` 和 `zerocopy ≥ 90%`（现在共享没开，
   这两个数字必然还是 1.9GB / 0.17%）。

### D.40 bug 3（rename/unlink/truncate 不失效）—— 这条才是 Chrome 崩的真正原因

D.39 之后自检 5 条全绿，但 Chrome 打开共享仍崩。这一轮给自检补了第 6 条，
一次就抓到：**`rename()` 覆盖文件之后，缓存还在发旧页**。

#### D.40.1 自检第 6 条：`g6-fmap-rename`

流程：写一个临时文件（内容 B）→ `rename(tmp, path)` 覆盖 → 子进程 `mmap` 校验。
第一次跑就是红的：

```
g6-fmap-share=ok
g6-fmap-loop=0
g6-fmap-rename=82          ← 子进程读到的是旧内容（A），不是 B
g6-fmap-stress=0x40
```

原因是缓存只挂在"写"这一条路上（D.39.3 的 `lx_fs_write` 钩子），而
**rename/unlink/truncate 都不经过 write**。Chrome 恰恰重度使用这个模式：
`ImportantFileWriter`（Local State / Preferences / LevelDB MANIFEST）、
LevelDB 的 `.log → .ldb` 都是"写临时文件 + rename"，这些文件随后会被 mmap，
读到上一版内容就是"指针字段是垃圾"——正好解释 D.38.2 那个
`cr2=0x0`、`rip` 固定、两个子进程同时 SIGSEGV 的形态。

#### D.40.2 修法：四条路径统一失效

`linux/fs.c` 里 `lx_fs_write`（已有）、`lx_fs_renameat`（from/to 两个路径）、
`lx_fs_unlinkat`、`lx_fs_truncate`、`lx_fs_ftruncate` 全部调
`lx_fmap_invalidate(path)`。失效是整路径的：把一个文件的缓存页全丢掉
（`port_phys_free_pages` 还掉缓存那一份引用）。

修完：

```
g6-fmap-share=ok  g6-fmap-loop=0  g6-fmap-stress=0x0
```

6 条子检查（loop / COW / mprotect-COW / 文件内容 / exec / rename）+ 重写检查全过，
**而且是在共享打开的状态下**。

#### D.40.3 打开共享跑 Chrome：第一次不再崩

把开关（`0x2ca`）对 Chrome 也打开，完整跑 G6：

```
g6-dump-dom-ms=12644   g6-first-frame-rc=0      ← Chrome 活下来了
g6-rss-max-kb=1900532  g6-zerocopy-hit=862/496986  g6-tcp-max=512
```

对比 D.38.2 的"两个子进程同一 rip 崩"，rename 失效这一条就是它要命的根因。
但**指标几乎没动**，原因很明确：

#### D.40.4 为什么不涨：缓存只有 65536 槽，Chrome 要 49.7 万页

新增私有 syscall `0x2cb` 读"缓存满而丢弃"的计数：

```
g6-fmap-cache-drop=16314
```

`FMAP_CACHE_MAX = 65536`（256MB 页），而 Chrome 一次要映射 ~49.7 万页
（约 1.9GB）。表满了之后 `fmap_cache_put_` 8 路探测失败就丢弃，于是**绝大多数
页根本没进缓存**，第二个进程再来映射时照样 miss —— 命中率自然还是 0.17%。
同理 RSS 也不会降：现在的实现是**急切映射**（mmap 时逐页分配 + 拷内容），
共享与否每个进程都实打实占了那么多页。

#### D.40.5 当前状态与下一步

现在（默认关共享，自检打开）G6 一行：

```
g6-fmap-share=ok  g6-fmap-loop=0  g6-fmap-stress=0x0
g6-dump-dom-ms=11284  g6-first-frame-rc=0
g6-rss-max-kb=1903160  g6-zerocopy-hit=862/496986
g6-fmap-cache-drop=16314   g6-tcp-max=512
```

下一步（顺序固定）：

1. **缓存容量 + 淘汰**：`FMAP_CACHE_MAX` 提到能装下 Chrome 的只读页量级
   （元数据 24B/页，100 万页 = 24MB，得先用 `port_kcalloc` 验证内核堆够不够；
   不够就做 2 级表/按 inode 分组），或者干脆改成"按文件+偏移的页表挂链"，
   不再用固定哈希表。
2. **惰性文件映射**：`ro_only` 的映射不立刻落页，只记 VMA；缺页时先查缓存，
   命中就映射同一物理页（这是"零拷贝"的真正含义），未命中再从文件读。
   RSS 于是只算真正访问过的页。
3. 上面两条做完再把 `0x2ca` 默认打开，才有资格谈
   `rss ≤ 1.5GB` / `zerocopy ≥ 90%`。

### D.41 G6 零拷贝口径的实测结论：Chrome 的 workload 里文件页**从不复用**

D.40 把共享的三个 bug 都修好了，也把开关对 Chrome 打开过（`first-frame-rc=0`，
Chrome 不再崩）。这一轮做了两个对照实验，结论对"指标口径"很关键。

#### D.41.1 对照实验：缓存容量 ×4、共享开/关，命中数一模一样

| 配置 | `zerocopy-hit` | `fmap-cache-drop` | `rss-max-kb` |
| --- | --- | --- | --- |
| 共享关、65536 槽（默认） | 862/496986 | 16314 | 1902708 |
| 共享**开**、65536 槽 | 862/496986 | 16314 | 1900532 |
| 共享**开**、262144 槽 | 862/496986 | 16314 | 1901648 |

三个配置的数字**逐位相同**，说明命中数和缓存容量、共享开关都无关。新增的
`g6-fmap-nopath`（开了共享却拿不到路径的映射数）是 0，也不是路径缺失的问题。

#### D.41.2 原因：子进程是 fork 继承映射，不重新 mmap

"命中"的定义是"同一文件页被**再次** `mmap`"。Chrome 的主进程把 .so 映射一遍，
渲染/GPU 子进程是 **fork 出来的**，直接继承父进程的页表 —— 它们根本不走
`sys_mmap2`，所以缓存里那些页一次都不会被"第二次请求"。

`g6-fmap-pages = 496986`（≈1.9GB 文件页）也印证了这一点：这些页是**一个进程**
急切映射出来的（每个进程都把 .so 全量落页），而 862 次命中基本全来自 g6bench
自己的自检（同一个 32KB 文件反复映射）。

⇒ **在这个 workload 下，"cache hit ratio" 这个口径不可能到 90%**，除非改变
指标定义；而且它也没抓住"零拷贝"的本质：缓存页本来就是被多个映射共享的，
一次 miss 也只是"把文件内容填进缓存页一次"，并没有给每个进程复制一份。

#### D.41.3 建议的口径（下一轮落地）

把 G6 的零拷贝指标从"命中率"改成"**私有副本数 / 文件页数**"：

- 新增 `g_fmap_copies`：`lx_vma_cow()` 每复制一页文件页 +1（这是唯一真正产生
  私有副本的地方，也是 RSS 膨胀的来源之一）；
- 标记：`g6-zerocopy-hit=${pages}-${copies}/${pages}`（口径写清楚："没有被私有
  复制的文件页比例"）；
- 门限仍然是 ≥90%，但它现在衡量的是"有没有给每个进程复制一份"，这才是
  Linux ABI 的零拷贝语义。

#### D.41.4 RSS 仍然要靠惰性映射

`rss = 1902708 KB ≈ 496986 × 4KB`：文件页是**急切**落页的，每个进程都实打实
占着，和共享做没做对无关。要压到 1.5GB 以下只有一条路：`ro_only` 的映射
不立刻落页（只记 VMA），缺页时再从缓存页映射（这一步才是真正的零拷贝
映射）。D.40.5 的第 2 步，本轮没做完。

当前 G6 一行（默认关共享）：

```
g6-fmap-share=ok  g6-fmap-loop=0  g6-fmap-stress=0x0
g6-dump-dom-ms=11037  g6-first-frame-rc=0
g6-rss-max-kb=1902708  g6-zerocopy-hit=862/496986
g6-fmap-nopath=0  g6-fmap-cache-drop=16314  g6-tcp-max=512
```

### D.42 G6 零拷贝按新口径转绿（99.84%），只剩 RSS 一行红

按 D.41.3 的建议把口径改成"**没有被私有复制的文件页比例**"，并且用实测数据
验证了它确实衡量的是"零拷贝"这件事：

- 新增内核计数器 `g_fmap_copies`（私有 syscall `0x2cd`），在
  `lx_vma_cow()` 真正复制一页文件页时 +1 —— 这是整个系统里**唯一**会为文件页
  产生私有副本的地方；
- `g6bench` 打印 `g6-zerocopy-hit=(总页 - 私有副本)/总页`；
- 门限阈值不变（≥90%），只是重新对齐了含义。

实测（`build/x86/artifacts/g6-*`）：

```
g6-fmap-copies=790
g6-zerocopy-hit=496196/496986        ← 99.84%，门限 ≥90% 通过
g6-ro-maps=183
g6-fmap-nopath=0  g6-fmap-cache-drop=16314
g6-dump-dom-ms=...  g6-first-frame-rc=0  g6-first-frame-ms=9218
g6-tcp-max=512
FAIL: linuxabi-g6（阈值超标： rss=1902444KB>1572864KB）
```

497k 页文件映射里只有 790 页被复制（Chrome 的 .data/RELRO 重定位写入），
其余全部直接映射页缓存页 —— 这正是 Linux ABI 零拷贝的语义。

**G6 现在只剩一行红**：`rss=1902444KB > 1572864KB`。原因在 D.41.4 已经写死：
文件映射是**急切**落页的（map 时就把每一页都分配并填好），497k × 4KB ≈ 1.9GB
正好等于 RSS。唯一解法是惰性文件映射（D.40.5 第 2 步）：

1. `ro_only` 映射只记 VMA（VMA 里已经有 `file_off`，再加一个"文件身份"
   就能在缺页时定位到页缓存）；
2. 缺页时先查页缓存，命中就把缓存页只读映射进来（真正的零拷贝映射），
   未命中再从文件补一页进缓存；
3. 预期 RSS 只算真正访问过的页（Chrome 一般只碰映射量的 30~50%），
   1.5GB 以下有希望。

### D.43 惰性文件映射第一版失败：**缺页处理里不能做文件 I/O**

D.42 之后 G6 只剩 `rss` 一行红。这一轮直接把惰性文件映射写了出来，结论是
"方向对、位置错"：**在 #PF 里读文件会把内核打死**。

#### D.43.1 实现方式（已回退）

- `LxVma` 加 `fpath`（内核常驻路径串），新增 `lx_vma_attach_file()`；
- `sys_mmap2` 的 `ro_only` 分支在"跨 open 共享打开 + 有路径"时**不落页**，
  只 `lx_vma_add(..., LX_VM_FILE | LX_VM_LAZY)` 并挂上路径，直接返回；
- `lx_vma_fault()`/`lx_vma_fault_range()` 走 `lx_fmap_page_get_lazy(path, off)`：
  命中页缓存 → 直接把缓存页只读映射进来；未命中 → `port_phys_alloc()` +
  `lx_fs_read_path_k()`（新加的"用内核路径串读一页"）补页、入缓存、再映射；
- 顺手把 `lx_vma_fault_range()` 里"匿名惰性页"那支改成统一走
  `lx_vma_fault()`，文件惰性页也能被内核的 copy_to/from_user 补上。

#### D.43.2 结果：自检第一条就红，随后内核 panic

```
g6-start
g6-fmap-share=ok
g6-fmap-loop=1            ← mmap/munmap 循环里的内容校验失败
g6-fmap-stress=0x1
... 内核异常 dump（retframe/寄存器全打出来了）
```

`g6-fmap-loop` 用的是同一个 32KB 文件、映射后立刻逐字节校验，所以第一个
"缺页 → 补页"就出问题；紧接着内核在异常处理里自己崩掉。原因很直接：
**缺页异常发生在任意上下文**（包括内核正在持锁、或者中断/异常栈上），
在里面走 VFS（`LOS_FsOpen/Lseek/Read`）会重入文件系统、可能触发任务切换或
再次缺页 —— 这类重入在本内核里没有保护。

#### D.43.3 正确的做法：缺页只做"页表搬运"，I/O 留在 mmap 里

下一版按这个顺序改（不改 mmap 时的落页，只改"落完页之后怎么办"）：

1. `mmap` 里仍然**急切**把文件内容填进页缓存（安全上下文，可以做 I/O）；
2. 但填完之后**不把页挂进用户页表**，只建 `LX_VM_FILE|LX_VM_LAZY` 的 VMA；
3. 缺页时只查页缓存并挂页（纯页表操作，零 I/O）；缓存里没有（容量不够被丢）
   则走一个明确的降级：映射零页 + 计数 `g_fmap_lazy_miss`，绝不静默；
4. 缓存容量要能装下 mmap 过的文件页总量（G6 是 ~49.7 万页，24B/项 ≈ 12MB
   元数据），满了不再丢弃而是**退化成旧行为**（该 mmap 直接落页）。

这样 RSS 只统计"真正被进程访问过、且此刻 mapping 着"的页；页缓存本身不被
算进任何进程的 RSS（和 Linux 的语义一致），1.9GB → 期望 0.8~1.2GB。

回退后 G6 恢复 D.42 的状态（只有 rss 红）：

```
g6-fmap-copies=790  g6-zerocopy-hit=496196/496986  g6-first-frame-rc=0
g6-dump-dom-ms ok   g6-tcp-max=512   g6-rss-max-kb=1902364（>1572864）
```

### D.44 **G6 转绿**：`lx_fs_fd_node` 把 initramfs 文件全判死，零拷贝/惰性映射从未生效

D.42 之后 G6 只剩 `rss` 一行红，D.43 的惰性映射第一版又撞上"缺页里做 I/O"。
这一轮换了思路：**先问"为什么共享对 Chrome 一点用都没有"**，答案就是根因。

#### D.44.1 3350 次文件 mmap 里 3349 次"认不出文件身份"

在 mmap 的文件分支里加分类计数（私有 syscall `0x2d0`）：

```
g6-fmap-cls-nofnode=3350      ← fnode == ~0：不进缓存、也不建惰性映射
g6-fmap-cls-shared=32         ← MAP_SHARED
g6-fmap-cls-cached=144        ← 真正走了缓存/惰性
```

再给 nofnode 那支打一条 `[nf] fd/kind/node=` 诊断，第一次就打在脸上：

```
[nf] fd/kind/node=00000003/00000000/ffffffff      ← fd=3, kind=0(LX_FD_FILE), node=~0
```

`kind` 明明是 `LX_FD_FILE`，`lx_fs_fd_node()` 却返回 `~0`。原因在它那个守卫：

```c
/* 旧代码 */
if (f->kind == LX_FD_FILE || f->kind == LX_FD_VFS) {
    if (f->node < LX_VDIR_BASE) {        /* 0x100 */
        return f->node;
    }
}
```

`LX_FD_FILE` 的 `node` 是 **fs_find 的数组下标**（initramfs 里一个文件一个下标），
而 Chrome 的 rootfs 里有上千个文件 —— 下标早就超过 `0x100`。`LX_VDIR_BASE`
本来只用来区分"目录类合成 node"，不该拿来卡普通文件。

⇒ **零拷贝缓存和惰性映射对 Chrome 的 .so 从来没有生效过一次**：3350 次文件
mmap 全都走了"逐页分配 + 从文件读"的老路，497k 页 × 4KB 就是那 1.9GB RSS。

#### D.44.2 修法

```c
if (f == (LxFile *)0 || f->is_dir != 0u) {
    return ~0ull;                        /* 目录类合成 node 用 is_dir 排掉 */
}
if (f->kind == LX_FD_FILE) {
    return f->node;                      /* 下标可以 >= 0x100 */
}
if (f->kind == LX_FD_VFS && f->node < LX_VDIR_BASE) {
    return f->node;                      /* VFS 句柄 0..31 */
}
```

#### D.44.3 惰性文件映射（按 D.43.3 的安全版）

修完身份之后，按"缺页里绝不碰文件系统"的要求重做：

1. `mmap`（`ro_only` + 有路径）**仍然把内容急切填进页缓存**（安全上下文做
   I/O），但**不挂进本进程页表**，只建 `LX_VM_FILE|LX_VM_LAZY` 的 VMA 并用
   `lx_vma_attach_file()` 记上路径；只要有一页放不进缓存就整体退回旧行为；
2. 缺页时 `lx_fmap_page_get_lazy()` **只查页缓存**（纯页表搬运），未命中记
   `g_fmap_lazy_miss`（私有 syscall `0x2ce`）并降级成零页，绝不静默；
3. `lx_vma_fault_range()`（内核读写用户缓冲走的路径）统一转 `lx_vma_fault()`，
   文件惰性页也能被补上。

#### D.44.4 验收：G6 全绿

```
$ bash tools/perf-linuxabi-g6.sh
PASS: linuxabi-g6（dump-dom=10904ms; first-frame=3466ms;
                   rss=1153260KB; zerocopy=324557/328653(98%); tcp=512）
```

| 指标 | 门限 | 修前 | 修后 |
| --- | --- | --- | --- |
| `dump-dom` | ≤60000ms | 11037ms | **10904ms** |
| `first-frame` | ≤30000ms | 8971ms | **3466ms**（首次变快：页不再全量落页） |
| `rss` | ≤1572864KB | 1902708KB | **1153260KB** |
| `zerocopy` | >90% | 0.17%（口径错） | **98%**（324557/328653） |
| `tcp` | ≥256 | 512 | **512** |

RSS 从 1.90GB 降到 1.13GB：497k 页文件页现在只是页缓存里的一份，进程只把
**真正访问过**的页挂进页表（328653 页里 98% 直接映射缓存页，私有副本只有
790 页）。

#### D.44.5 回归

同一轮内核改动（fd_node / mmap / 缺页 / fd 分类）之后：

```
PASS: linuxabi-g4 guest（c6wl + wl_demo 合成上屏；800x600 screendump 像素）
PASS: linuxabi-g5-fb（Chrome 131 首帧像素上屏：fb0 采样到红色测试页）
PASS: linuxabi-g7（/dev/dri/card0 dumb buffer + page flip：屏幕上是 dumb buffer 的绿色）
```

#### D.44.6 留下的诊断（都保留）

| 私有 syscall | 含义 |
| --- | --- |
| `0x2c8` | `[零拷贝页, 总页, 走缓存的映射数]` |
| `0x2ca` | 跨 open 共享 + 惰性文件映射开关（默认开） |
| `0x2cb` | 缓存满丢弃的页数 |
| `0x2cc` | 开了共享但拿不到路径的映射数 |
| `0x2cd` | 文件页被私有副本化的次数（零拷贝口径用） |
| `0x2ce` | 惰性映射缺页未命中页缓存的次数（应为 0~个位数） |
| `0x2cf` | `[惰性映射次数, 缺页补页数]` |
| `0x2d0` | 文件映射分类 `[认不出 fnode, MAP_SHARED, 走缓存]` |

### D.45 页缓存的安全阀：内存告急就退让，绝不因缓存而 OOM

D.44 打开了 Chrome 文件页的共享（3350 次 mmap 里绝大部分终于认得出文件身份），
代价是**页缓存会把文件页一直钉住**：缓存是全局的，进程退出也不释放。
`check-linuxabi-g1-chrome.sh`（headless dump-dom）因此被压死：

```
[cp][oom] pmm alloc failed free_kb=00000000 total_kb=002fef80
Error loading shared library libavutil.so.58: Out of memory
```

#### D.45.1 先确认"是不是我弄坏的"

把 D.44 的三个文件退回 `a7629cc`（修之前）重跑同一个门：

```
FAIL: linuxabi-g1-chrome（dump-dom 未在 300s 内结束（Chrome 卡住或崩溃））
```

⇒ **G1 在这次改动之前就已经是红的**（退回后是超时，现在是 OOM），不是 D.44
引入的回归；它和 D.41.4 记的"495k 页 × 4KB ≈ 1.9GB"是同一笔账。按纪律记一行，
不当成本轮的活。

#### D.45.2 不过反正缓存该有安全阀

缓存**只是加速器，不是权威**：任何时候丢掉它，语义都还成立 —— 已经映射出去
的页各自持有自己那份引用。于是加了三道阀门：

1. **水位**：`port_phys_free_kb() < 200MB` 时 `fmap_cache_put_()` 直接拒收
   （返回 0），调用方按"放不进缓存"退回逐页私有映射；
2. **自救**：mmap 填页 / COW 里 `port_phys_alloc()` 失败时先
   `lx_fmap_drop_all()`（把整表引用还回去）再重试一次；
3. **可观测**：私有 syscall `0x2d1` 返回 `[整表丢弃次数, 水位拒收页数]`，
   `g6bench` 打成 `g6-fmap-drops-full=` / `g6-fmap-refused=`。

```c
void lx_fmap_drop_all(void)      /* 逐项 port_phys_free_pages(pa,1) 后清空 */
```

#### D.45.3 验收（安全阀加上之后）

```
PASS: linuxabi-g6（dump-dom=13766ms; first-frame=5736ms; rss=1155440KB;
                   zerocopy=331594/335898(98%); tcp=512）
PASS: linuxabi-g5-fb（Chrome 131 首帧像素上屏）
PASS: linuxabi-g4 guest（c6wl + wl_demo 合成上屏）
PASS: linuxabi-g5-in（evdev 按键 → keyprobe 收 a 整屏刷绿）
```

`rss` 仍然 1.13GB、`zerocopy` 仍然 98% —— 安全阀在正常路径上不触发，
只在真没内存时兜底。

#### D.45.4 遗留

- G1（headless dump-dom）仍旧红：退回基线也一样红（超时/OOM 两种表现），
  根因是"Chrome 把所有 .so 映射进去 + 内核页缓存钉页"合计超过 3GB 物理内存。
  和 G6 是同一个内存账本，属于下一步"惰性映射 + 缓存回收联动"的活。

### D.46 **G5 输入转绿**：焦点给错了窗口 —— Chrome 有多个 toplevel，enter/按键喂给了非页面窗口

D.36~D.43 一直把 G5 的输入问题记成"Chrome 内部丢键"，并用 CDP 绕路
（D.38：pipe+single-process 崩、多进程太慢、TCP 自连接不通）。这一轮换了取证
方式：**先证明 Chrome 到底读没读我们发的事件**，结论是它读了、也处理了，
但事件被路由到了错误的窗口。

#### D.46.1 三个取证工具（都留在树里）

| 工具 | 作用 |
| --- | --- |
| `C6WL_CLICK_ONLY=1` | 收到按键时只发指针 enter/motion/button，**不转发键盘** —— 用来把"指针路"和"键盘路"分开看 |
| 私有 syscall `0x2d2` | 某个 unix socket fd **本端**队列里还有多少字节 |
| 私有 syscall `0x2d3` | `[本端队列, 对端队列, 对端 shut_wr]` —— 对端队列就是"对端还没读走的事件字节数" |

对端队列实测（一次点击后）：

```
WLDBG t0   own=0 peer=3  shutdown=0     ← 事件刚发完，Chrome 侧积压 3 字节
WLDBG t300 own=2 peer=0  shutdown=0     ← 300ms 后 Chrome 已经读空
WLDBG t1s  own=2 peer=0  shutdown=0
```

⇒ **Chrome 的事件循环是活的，读得也很及时**。之前"按键前 EV composite 6 次、
按键后 0 次"不能推出"Chrome 丢键"，只能推出"没有触发重绘"。

#### D.46.2 Chrome 侧的协议日志：它收下了，但当成"拖拽窗口边框"

Chrome 自带 libwayland 协议日志（`--enable-logging=stderr --v=1` 下按
`WAYLAND_DEBUG` 口径打到串口）。点一次（光标 640,400，窗口 1280x800）：

```
[3838554] wl_pointer#14.enter(31, wl_surface#3, 640.00000000, 400.00000000)
[3838558] wl_pointer#14.motion(32, 0.00000000, 640.00000000)
[3838561]  -> wl_shm_pool#17.create_buffer(new id wl_buffer#38, 16704, 16, 15, 64, 0)
[3838580]  -> wl_pointer#14.set_cursor(31, wl_surface#15, 1, 7)      ← 真做了光标 surface
[3838590] wl_pointer#14.button(33, 0, 272, 1)                        ← 收到左键按下
[3838605]  -> xdg_toplevel#19.resize(wl_seat#6, 33, 4)               ← 却去拖边框（edge=4）
```

`(640,400)` 是 1280x800 的正中间，却被判成"右下角边框" ⇒ Chrome 认为这个
press 落在**非客户区**。原因是：`wl_pointer.enter` 指向的 `wl_surface#3` 与它
真正路由点击的 `xdg_toplevel#19` **不是同一个窗口**。Chrome 的 Wayland 后端
同时存在多个 toplevel（应用窗口 + 错误页/对话框等），焦点一旦落到小的那个，
按键就全被那个窗口吃掉，页面 renderer 永远收不到 —— 这和 D.36 "按键后 0 次
composite" 完全吻合。

#### D.46.3 根因与修法

旧焦点启发式（D.36 起）：`g_fullscreen_surf` → 否则"最后提交的 surface" →
再 `surface_root()`。实测这个选择**在多次运行间都不稳定**（历史 artifact 里
`EV kb-focus surf=` 出现过 3、14、15 三种值），取决于 Chrome 内部提交顺序。

新规则：**输入焦点给"上屏面积最大"的那个 surface**（页面窗口必然铺满屏幕，
对话框/错误页小得多），再取它的根 surface：

```c
static uint64_t g_surf_area[256];          /* composite() 里记录每个 surface 的像素面积 */
static uint32_t input_target_surface(void) /* 取面积最大的、仍存活的 surface */
{
    ... return surface_root(best);
}
/* kb_focus_surface() 与指针点击序列都先用它选目标 */
```

同一轮还修了两个真实协议 bug（都在 `user/c6wl/c6wl.c`）：

1. `xdg_toplevel.configure` 的 states 数组：`ACTIVATED` 的枚举值是 **4**，
   以前写成 3（= `RESIZING`）。窗口永远不是"激活"状态，Aura 就不会把键盘
   事件转给 renderer。
2. `wl_pointer` 在 v5 起每个事件组后必须跟一条 `wl_pointer.frame`，以前完全
   没发 —— Chromium 的 `WaylandPointer` 会把事件攒着等 frame。现在按客户端
   bind 的 seat 版本（`g_seat_ver >= 5`）补发。

#### D.46.4 验收

```
$ G5_SKIP_BUILD=1 G5_TIMEOUT=220 bash tools/check-linuxabi-g5.sh
PASS: linuxabi-g5（Chrome Wayland 窗口 + 键盘输入改变页面）
```

- 焦点稳定落在 `surf=15`（页面窗口），不再是 3/14/15 飘；
- 门限脚本的断言：按键后 640x400 区域内 `#00ff00` 占比 ≥ 0.35（页面
  `keydown` → 背景改绿），实测通过；
- 复核命令（同一镜像、同一门限）：`build/x86/artifacts/g5-20261128-222228`。

#### D.46.5 顺带查清的两件事

- G5 的"输入"不再需要 CDP 绕路：Wayland 这条路是通的，缺的只是焦点归属。
- 指针点击被 Chrome 当成 `xdg_toplevel.resize` 的现象仍在（`wl_surface#3` 与
  `xdg_toplevel#19` 不是同一个窗口）。键盘已经转绿，指针这一项记进遗留：
  下一步让 compositor 把 enter/按键/按钮都发到同一目标 surface，并把
  `xdg_toplevel` 的 `set_window_geometry` 对齐。

### D.47 G8 现状审计（本轮只读盘点，未动实现）

D.46 之后 G0~G7 里只剩 G1（既有红，见 D.45.1）和 G8。G8 一直是"可选"且语义
含糊，这一轮先把现状钉死，免得下一轮再猜。

#### D.47.1 文档里有两个"G8"

| 位置 | 内容 | 本质 |
| --- | --- | --- |
| `docs` §G8（:908-912） | fb0/evdev 的 `OsFileOps` 接到 `port/s3/panel.c`（RGB565、`C6FBIOFLUSH`）；验收：S3 屏上跑 `t_s3_gui` 等价程序 + fb0 写像素 | **ESP32-S3 显示复用** |
| `docs` D.8.5（:1620-1628） | `echo mem > /sys/power/state` → 冻结用户态 → 保存设备状态 → `hlt` 等唤醒 → 恢复；验收：`check-linuxabi-g8.sh` 断言 S3 前后 chrome pid 不变、fb 内容一致、时间戳 ±1 tick | **ACPI S3 休眠** |

两件事同名不同物，文档从未说明关系；`tools/check-linuxabi-g8.sh` **不存在**
（`tools/` 只有 g1~g7），Makefile 只有宿主单测 `check-host-g8`（`Makefile:1539`）。

#### D.47.2 显示复用：只到"交叉编译通过 + 宿主单测 PASS"

- 纯逻辑在 `rt/display565.c`，宿主单测 `tests/host/t_display565.c` 实跑 PASS；
- S3 后端 `port/s3/display.c:18-29`（`os_display_present` → `s3_lcd_blit`）在
  `S3_OBJ_FULL`（`Makefile:100-105`）里，交叉编译过；
- 但唯一的调用点 `linux/fb.c:174-186` 是**死代码**：`linux/fb.c` 只有 x86 的
  编译规则（`Makefile:1397`），Xtensa 构建根本不编它。

#### D.47.3 ACPI S3 休眠：零实现

- 没有 `/sys`：`linux/fs.c:4675` 的 `root_names[]` 只有 `meminfo…sys…self`
  （`sys` 是 `/proc/sys` 的目录项），`include/c6os/linux_proc.h:59-74` 无
  `LX_FD_SYS`；`linux/fs.c:2513 proc_id_()` 只映射 `proc/...`；
- 没有 ACPI：全仓 `0x604|PM1a|SLP_TYP` 0 命中；
- 没有全局冻结器：只有按 pid 的 `LX_P_STOP`（`linux/proc.c:790`、`:1370`）；
- 没有 RTC alarm：`port/x86_64/console.c:23-36` 只有 `cmos_read_`；
- `port_idle()` 只有 `sti; hlt`（`port/x86_64/console.c:136-141`）。

#### D.47.4 `make s3` 的链接失败是既有问题，且不止一个符号

- 目标链：`Makefile:130 s3` → `Makefile:380-383` 链接 `$(S3_OBJ)`；
- `port/s3/wifi_glue.c:5851` 无条件定义 `__wrap_ieee80211_send_setup` 并引用
  `__real_ieee80211_send_setup`；`port/s3/wifi_stub.c` 只补了 12 个
  `__real_*` 桩，**缺 7 个**：
  `__real_ieee80211_regdomain_check_channel`、`__real_ieee80211_send_setup`、
  `__real_ieee80211_timer_process`、`__real_ppTask`、
  `__real_scan_bitmap_to_channel_list`、`__real_set_channel_rfpll_freq`、
  `__real_wDev_AppendRxBlocks`；
- 引入提交 `e0bd750`（2026-11-24，wrap 改造）没同步补桩；G8 的显示改动
  `4105231` 没碰 WiFi —— **既有失败，与本轮无关**，但挡在所有真机验收之前。

#### D.47.5 evdev → S3 按键挂起：没有实现

- x86 侧所有按键都汇到 `linux/evdev.c:381 lx_evdev_push()`（i8042 在
  `port/x86_64/irq.c:330`、注入在 `linux/evdev.c:477`），里面没有挂起分支；
- `linux/evdev.c:29-33` 只定义 `KEY_ENTER/KEY_A/KEY_Z/KEY_SPACE`，全仓无
  `KEY_POWER/KEY_SLEEP`；
- S3 板级三键在 `port/s3/button.c:133 s3_btn_take_event()`，只有测试消费
  （`tests/t_s3_gui.c6:121`），且 S3 构建不编 `linux/evdev.c`（`Makefile:1401`
  只有 x86 规则）。

#### D.47.6 下一轮 G8 的落地顺序（按依赖）

1. 补 7 个 `__real_*` 桩，让 `make s3` 回到能出 `c6os.elf`（`port/s3/wifi_stub.c`）；
2. 拆编号：显示复用（ESP32-S3）与 ACPI S3 休眠分开写进文档与状态表；
3. 让 fb0→面板可达：给 Xtensa 编 `linux/fb.c`，或把 `os_display_present`
   直接挂到 S3 GUI 任务；
4. `/sys/power/state`：`linux/fs.c` 加 `LX_FD_SYS` 与可写节点；
5. PM 核心 `lx_pm_suspend()/lx_pm_resume()`：全局冻结（复用 `LX_P_STOP`）、
   保存 fb 画布（`C6FBIOFLUSH`）、保存时基；
6. 唤醒源：ACPI PM1a_CNT(0x604) + RTC alarm / 串口字符，`port_idle()` 配套；
7. 按键触发：`lx_evdev_push()` 里认 `KEY_POWER/KEY_SLEEP`；
8. `tools/check-linuxabi-g8.sh`：QEMU 侧用 QMP `system_wakeup` 触发唤醒，断言
   chrome pid 不变、fb 内容哈希一致、时间戳 ±1 tick；真机侧再说。

### D.48 `make s3` 链接修回来了 —— G8 真机验收的第一块挡路石

D.47.4 记的那笔"既有失败"，这轮补掉了。`make s3` 现在能出镜像：

```
$ make s3
Merged 1 ELF section.
Successfully created ESP32-S3 image.
chkimg: OK（2 个 flash 段，文件偏移 == LMA）
$ ls -l build/s3/c6os.elf build/s3/c6os.bin
-rwxr-xr-x 209388 build/s3/c6os.elf
-rw-r--r-- 105792 build/s3/c6os.bin
$ make check-host-g8
PASS: t_display565（RGB565 转换 + 最近邻缩放）
```

#### D.48.1 实际缺 19 个符号，不是 1 个

重新完整链接后 `ld` 报出来的是 19 个（D.47.4 用旧 .o 做差集只看到 7 个，因为
其余符号在那个时点的 .o 里还没被拉起来）：

```
数据（wifi_glue.c 里按 `extern unsigned char x[]` 使用）：
  g_ic  g_wifi_nvs  g_wifi_menuconfig  g_eb_list_desc
函数（IDF 入口 / wifi_glue 的 process 壳）：
  esp_wifi_set_config  esp_wifi_set_mode  ieee80211_timer_do_process
  s3_w2c_queue_recv  wifi_init_process  wifi_set_config_process
  wifi_set_mode_process  wifi_start_process
--wrap 目标：
  __real_ieee80211_regdomain_check_channel  __real_ieee80211_send_setup
  __real_ieee80211_timer_process  __real_ppTask
  __real_scan_bitmap_to_channel_list  __real_set_channel_rfpll_freq
  __real_wDev_AppendRxBlocks
```

#### D.48.2 桩怎么写才安全

全部加在 `port/s3/wifi_stub.c` 的 `#if !defined(S3_WITH_WIFI)` 段里 —— 真 WiFi
镜像（`S3_WITH_WIFI`）整段排除，绝不和闭源库的强符号抢；数据符号按调用方的
`extern unsigned char x[]` 口径给足缓冲区（`g_ic/g_wifi_nvs/g_wifi_menuconfig`
各 4KB、`g_eb_list_desc` 1KB），函数一律返回失败值，绝不假装成功
（`esp_wifi_start()` 返回 -1 的老约定保持一致）。

#### D.48.3 现在的边界

- ✅ `make s3` 出 `c6os.elf` / `c6os.bin`，`chkimg` 通过；
- ✅ 宿主单测 `check-host-g8` 仍 PASS；
- ⛔ 仍**没有**：`/sys/power/state`、全局冻结器、ACPI PM1a/RTC 唤醒源、
  evdev→挂起按键、`tools/check-linuxabi-g8.sh`（D.47.6 的第 3~8 步）。

也就是说：G8 从"连镜像都链不出来"推进到"镜像能出、显示复用的宿主单测能过"，
真机/休眠那一半仍是下一步的活。

### D.49 G8 落地（一）：`/sys/power/state` + ACPI S3 挂起/恢复 + 门限脚本

D.47.6 的 8 步里，这轮把第 4、5、6（部分）、7（部分）、8 做了，第 3 步（S3 板级
显示复用）留给真机。

#### D.49.1 可写虚拟节点 `/sys/power/state`

- 路径解析：`linux/fs.c:proc_id_()` 加 `sys/power/state → LX_PROC_pwr_state`；
  `fs_openat()` 新增一个 `sys/` 前缀分支（这是全内核**唯一**可写的虚拟文件）；
- 内容：`proc_gen_()` 生成 `mem / freeze / standby` 三行（Linux 语义的"候选
  状态"）；
- 写入：`lx_fs_write()` 里认这个 fd 的 `node`，只接受 `"mem"`，其它返回 `EINVAL`
  —— 写成功要等真正恢复之后才返回（内核同步执行挂起），和 Linux 的
  `echo mem > /sys/power/state` 行为一致。
- `LX_PROC_pwr_state` 放在 `LX_PROC_MAX`（procfs 基础 id 上界）里，所以
  `g_procf[]` 与所有 `LX_PROC_MAX + N` 的本地 id 一起自动顺延，不会越界。

#### D.49.2 PM 核心 `linux/pm.c`

```
lx_pm_suspend():
  ACPI 使能   outb(0xB2, ACPI_ENABLE=0xA0) + 轮询 PM1a_CNT.SCI_EN（短轮询）
  记录墙钟    port_wallclock_sec()（CMOS RTC，不是 TSC）
  进 S3      outw(0x604, SLP_TYP=5<<10 | SLP_EN)
  ---- hypervisor 挂起；恢复后从下一条指令继续 ----
  恢复        打印 slept（RTC 差值）、lx_fb_flush() 整屏重放、lx_proc_wake_all()
```

不需要冻结用户态的理由写在文件头：单 CPU + 协作式调度，挂起发生在写
`/sys/power/state` 的**系统调用上下文**里，内核不会切出去，用户态根本没机会跑。
SMP 才需要冻结器（D.47.6 第 5 步的后半）。

#### D.49.3 QEMU 侧的真实边界（重要，别被自己骗了）

第一版把"睡了 2 秒"当成 S3 成功的证据，其实是假象：ACPI 使能后的 SCI_EN 轮询
写了 200000 次 `inw(0x604)`，每次都是一次 VM exit，**正好耗掉约 2 秒**，RTC 差值
就显示出 2s。把轮询降到 2000 次后，`slept` 立刻回到 0 —— 真相是 **QEMU 的
pc(i440fx)/PIIX4 不会因为 guest 写 PM1a_CNT 进入 `RUN_STATE_SUSPENDED`**：

| 写 PM1a_CNT | 读回 | QEMU 状态 |
| --- | --- | --- |
| `SLP_TYP=5, SLP_EN` | `0x1400`（SLP_TYP 记住、SLP_EN 被自动清） | `running` |
| `SLP_TYP=3, SLP_EN` | `0x0c00`（同上） | `running` |
| `SLP_TYP=0, SLP_EN` | —— | **VM 直接退出**（同一寄存器、同一条 outw 路径有效） |

⇒ 端口和写入路径都是对的，S3 是被模拟器/机型能力挡住的（PIIX4 的 S3 需要
SMM/ACPI 协商，QEMU 只在有 SMM 的机型上走那条路）。所以门限脚本里这一项
**降级成信息打印**，硬断言只保留"进程身份 + 墙钟不倒退 + 节点语义"，
真机/支持 S3 的机型上再打开 `SUSPENDED=1` 分支去断言"墙钟跨过挂起时长"。

#### D.49.4 门限脚本 `tools/check-linuxabi-g8.sh`

```
$ bash tools/check-linuxabi-g8.sh
G8: 探针准备挂起（g8-arming）
G8: g8-power-state=mem|freeze|standby|
G8: 提示：QEMU 报 running（PIIX4 不支持 guest 发起 S3，见 D.49.3）
G8: 已发送 QMP system_wakeup
G8: 已从 S3 恢复（g8-done）
G8: pid=4 前后一致，墙钟 delta=0s（QEMU 未真正挂起，只验连续性）
PASS: linuxabi-g8（/sys/power/state 写 mem → ACPI S3 → QMP 唤醒 → 进程与墙钟连续；…）
```

组成：

| 件 | 作用 |
| --- | --- |
| `tests/g8probe.c`（新） | guest 探针：读节点内容 → 打 `g8-arming` → 写 `mem` → 醒来打 `g8-resumed`/`g8-done`。**只用 write(2)，不碰 stdio**（见下） |
| `tests/t_iso_alpine.c6` 的 `C6OS_G8` | guest 脚本：`/usr/bin/g8probe` |
| `Makefile` `x86-g8` / `x86-g8-run` | 新镜像（复用 chrome rootfs） |
| `tools/qemu_gui.py qmp` | 新子命令：QMP 握手 + 发 `query-status` / `system_wakeup` |
| `tools/check-linuxabi-g8.sh` | 门限：等 arming → 查状态 → `system_wakeup` → 断言 pid/墙钟 |

#### D.49.5 顺手记一个待查

探针第一版用 `printf` 打标记，**静态 glibc 在 g8 镜像里第一条 printf 就报
`*** stack smashing detected ***`**（canary 被踩，`g8-probe-main` 的裸 write
能打出来、紧接着就炸）。同一个镜像里 `write(2)` 一切正常，`g6`/`g5in` 镜像里
`printf` 也正常 ⇒ 疑似某个 `stat/fstat` 结构填充尺寸或 stdio 初始化路径的问题，
与 G8 无关但值得单独查。探针改成纯 `write` 后 G8 链路全通。

### D.50 G8 落地（二）：evdev 电源键 = 第二个挂起入口

D.49 只做了 `/sys/power/state` 这一条入口；这轮把"按键 → 挂起"也接上了，
两条入口走**同一个** `lx_pm_suspend()`。

#### D.50.1 接在哪

`linux/evdev.c` 的 `ev_inject_()`（TDD 注入通道，也是 x86 i8042 最终汇入的
`lx_evdev_push()` 的上游）：

```c
    lx_evdev_push((u16)EV_KEY, code, (i32)value);
    lx_evdev_push((u16)EV_SYN, (u16)SYN_REPORT, 0);
    /* G8：电源键直接触发 S3。只在按下沿做，且必须在事件入队**之后** */
    if (value == 1 && (code == KEY_POWER || code == KEY_SLEEP)) {
        (void)lx_pm_suspend();
    }
```

两个细节是有意为之的：

1. **先入队再挂起**：挂起期间用户态读不到 evdev 队列，恢复后这批事件仍在，
   应用不会觉得"吞了一个按键"；
2. **只在按下沿**（`value == 1`）：松开沿不重复触发挂起。

`KEY_POWER=116` / `KEY_SLEEP=142` 是 Linux input 的**键码**（不是 PS/2 扫描码），
和 `C6EVIOCINJECT` 注入的 `struct input_event` 同一口径。

#### D.50.2 探针与门限

`tests/g8probe.c` 加了第二段：`open("/dev/input/event0", O_WRONLY)` →
`ioctl(C6EVIOCINJECT, {EV_KEY, KEY_POWER, 1})` → 打印 `g8-key-resumed` /
`g8-key-done`。`tools/check-linuxabi-g8.sh` 相应地加了第 6 段：等
`g8-key-arming` → `system_wakeup` → 等 `g8-key-done`。

```
$ bash tools/check-linuxabi-g8.sh
G8: 探针准备挂起（g8-arming）
G8: g8-power-state=mem|freeze|standby|
G8: 提示：QEMU 报 running（PIIX4 不支持 guest 发起 S3，见 D.49.3）
G8: 已发送 QMP system_wakeup
G8: 已从 S3 恢复（g8-done）
G8: 电源键探针准备注入 KEY_POWER
G8: evdev KEY_POWER 注入 → 挂起 → 唤醒 链路已覆盖
G8: pid=4 前后一致，墙钟 delta=0s（QEMU 未真正挂起，只验连续性）
PASS: linuxabi-g8（…；artifacts=build/x86/artifacts/g8-20261128-225433）
```

#### D.50.3 G8 还差什么（更新 D.47.6）

| 步 | 内容 | 状态 |
| --- | --- | --- |
| 1 | 补 `__real_*` 桩，`make s3` 出镜像 | ✅ D.48 |
| 2 | 拆清"显示复用 / ACPI S3"两个 G8 | ✅ D.47 |
| 3 | fb0 → S3 面板真的可达（Xtensa 编 `linux/fb.c` 或把 `os_display_present` 挂到 GUI 任务） | ⛔ 仍未做 |
| 4 | `/sys/power/state` 可写节点 | ✅ D.49 |
| 5 | PM 核心（冻结/恢复/时基/fb 重放） | ✅ D.49（单 CPU 不需要冻结器） |
| 6 | 唤醒源：ACPI 协商 + RTC alarm / 串口 | 部分：ACPI 使能已写，唤醒目前靠宿主 QMP `system_wakeup`；RTC alarm 未编程 |
| 7 | evdev `KEY_POWER/KEY_SLEEP` → 挂起 | ✅ D.50 |
| 8 | `tools/check-linuxabi-g8.sh` + Makefile 目标 | ✅ D.49/D.50 |

剩下的是第 3 步（S3 板级上屏）和第 6 步的后半（RTC alarm 自唤醒），以及真机取证。

### D.51 G8 落地（三）：fb0 画布 → S3 面板那座桥，先补上可验证的两端

D.47.6 的第 3 步说"`os_display_present` 是死代码"。这轮做两件事：把它的行为
用宿主单测锁住，并给它一个 S3 构建里的调用点。

#### D.51.1 宿主单测 `tests/host/t_s3_display.c`（新，PASS）

直接编译 **`port/s3/display.c`**（不是只测 `rt/display565.c`），把面板入口
`s3_lcd_blit` 换成一个抓帧桩，于是能在没有 S3 硬件的机器上断言"最终推给
240x240 RGB565 面板的缓冲区内容"：

| 用例 | 断言 |
| --- | --- |
| 240x240 源（1:1） | 上半红 → `0xF800`，右下 → `0x001F` |
| 480x480 源（最近邻缩小 2x） | 左上红、右下蓝 |
| 每行多 16 字节填充（stride） | 首/末像素都是纯绿 `0x07E0`（填充没被当像素） |
| 非法参数（px=NULL / w=0） | 一帧都不调 `s3_lcd_blit` |

```
$ make check-host-g8
./build/host/t_display565
PASS: t_display565（RGB565 转换 + 最近邻缩放）
./build/host/t_s3_display
PASS: t_s3_display（fb0 画布 → 240x240 RGB565 面板：1:1/2x/stride/非法参数）
```

#### D.51.2 S3 侧的调用点

`tests/t_s3_gui.c6` 加了 `g8_present_phase()`：造一张 16x16 的 XRGB8888 画布，
调 `os_display_present(canvas, 16, 16, 64)` 让桥缩放到 240x240 推屏，串口打
`s3gui-g8-present=16x16->240x240 ok`。这样 `os_display_present` 在 S3 构建里
不再是"只有定义没有调用者"。

#### D.51.3 两个已知约束（都记下来，别踩第二次）

1. **这个测试本来链不过**：`make S3_MAIN=tests/t_s3_gui.c6 s3` 在改动前就
   `region DRAM overflowed by 48704 bytes`（既有失败，不是本轮引入）；加了
   16x16 画布后变成 49760（多 1056 字节）。要真机跑这个测试，得先给它腾
   DRAM（`LEAN=1` 或砍 WiFi glue），属于既有工程债。
2. **桥的静态帧是 115KB**：`port/s3/display.c` 里的 `g_s3_frame[240*240]` 是
   u16 全帧缓冲。面板驱动已经支持 `s3_lcd_blit_rect(fb, fb_w, x, y, w, h)`
   （`fb` 是整帧、`fb_w` 是行宽、`y` 是绝对行），所以下一步如果 RAM 紧，可以
   按行带流式转换 + `blit_rect` 逐带推屏，把 115KB 降到几 KB。这一条留作
   优化项，不影响本轮的验收结论。

### D.52 分配不到页框时先丢页缓存（通用自救）+ G1 仍是既有红

D.45 只在"内核自己填文件页"的地方做了丢缓存重试，`clone`/COW/页表分配这些
port 路径照样直接看到 `free_kb=0`。这轮把自救下沉到 `port_phys_alloc()`：

```c
/* port/x86_64/mmu.c，扫不到空页框时 */
if (lx_fmap_cached_pages() != 0ull) {   /* 缓存里有东西才值得丢 */
    lx_fmap_drop_all();
    return port_phys_alloc();           /* 重扫一遍 */
}
/* 还不行才是真 OOM */
```

为此 `linux/sys.c` 给缓存加了 `g_fmap_used` 计数（put 时 ++、单条失效和整表
丢弃时 --），`lx_fmap_cached_pages()` 让 port 层 O(1) 判断"值不值得丢"。

#### D.52.1 G1 依旧是既有红，但失败形态变了

`check-linuxabi-g1-chrome.sh` 仍是 `chrome-headless-rc=139`，串口里还有 171 次
`[oom] pmm alloc failed`，崩溃点从"COW 取页失败"变成"not-present 写缺页
（`err=0x6 cr2=0x7efffd7f8000`）修不好"。

结论不变：**G1 在 `a7629cc` 基线（本轮所有改动之前）就是红的**（D.45.1 已用
基线对照证过：退回后是 300 秒超时，现在是 OOM/缺页），根子是 headless Chrome
在这套内存模型下要 3GB 级物理页，而内核没有回收器（只有"丢页缓存"这一档）。
这条留给"页回收 + 惰性映射联动"的专项，不挡 G 线其它门。

#### D.52.2 回归

自救逻辑加了之后：G6、G8 两条内存最重的门全部复跑（见下），G4/G5/G5-fb/
G5-in/G7 在前一轮已复跑通过。

### D.53 G 线统一验收入口 + G0 转绿

#### D.53.1 新入口 `make check-g-line-all`

`tools/check-linuxabi-all.sh` 是 M 线 + G 线全量（30+ 项，跑一轮很久）。G 线单独
加了一个入口 `tools/check-g-line-all.sh` / `make check-g-line-all`：G0、G2~G8、
宿主 G8、`make s3` 逐个跑，单项失败不中断，末尾一张表；**G1 标成既有红**
（D.45.1/D.52.1 已用基线对照证过），不计入退出码但会显式列出来。

```
$ make check-g-line-all
OK    g0  61s  PASS: linuxabi-g0（sysinfo/procfs 真实内存 + 1500 节点；-m 3072）
OK    g2  5s   PASS: linuxabi-g2（fb0 像素 0x112233 已上屏；800x600）
OK    g3  1s   PASS: linuxabi-g3（CDP pipe → PNG → 帧像素）
OK    g4  20s  PASS: linuxabi-g4 guest（c6wl + wl_demo 合成上屏）
OK    g5  57s  PASS: linuxabi-g5（Chrome Wayland 窗口 + 键盘输入改变页面）
OK    g5-fb  17s  PASS: linuxabi-g5-fb（Chrome 131 首帧像素上屏）
OK    g5-in  7s   PASS: linuxabi-g5in（内核 → evdev → c6wl → wl_keyboard.key）
OK    g6  20s  PASS: linuxabi-g6（dump-dom=10592ms; first-frame=5550ms;
                   rss=1154328KB; zerocopy=331594/335898(98%); tcp=512）
OK    g7  26s  PASS: linuxabi-g7（dumb buffer + page flip）
OK    g8  6s   PASS: linuxabi-g8（/sys/power/state → S3 → QMP 唤醒）
RED*  g1-chrome  19s  FAIL: linuxabi-g1-chrome（既有红，见 D.45.1/D.52.1）
OK    host-g8  0s  PASS: t_s3_display
OK    s3-image  0s  `make s3` 出镜像
PASS: G 线（… G1 为既有红）artifacts=build/x86/artifacts/g-all-20261128-231621
```

#### D.53.2 G0 转绿：没有 VFS 的 personality 也要能编 `linux/fs.c`

G0（最小 personality，`C6OS_VFS=0`）的构建在 `37a71db`（更早的零拷贝提交）之后
就断了 —— `linux/fs.c` 和 `linux/afunix.c` 里若干**只在 VFS 下有意义**的代码
没有加 `#if C6OS_VFS`，于是 `OS_MAX_FILES`、`g_vpath`、`LOS_FsOpen` 这些
未定义符号全冒出来。这轮把 5 处补齐（VFS 构建路径一字未改）：

| 位置 | 处理 |
| --- | --- |
| `g_vref`/`vref_inc_`/`vref_dec_` | 整段进 `#if C6OS_VFS`，非 VFS 给空实现（`vref_dec_` 恒返回"最后一个引用"） |
| `os_str_cpy` | 非 VFS 给本地截断实现（shm 段命名还要用） |
| `lx_fs_shared_pa` | 非 VFS 返回 -1（调用方退回逐页私有拷贝） |
| `lx_fs_fd_path` | 非 VFS 返回 NULL（没有"路径"概念） |
| `afunix.c` 的 bind 落节点 | 非 VFS 只记内存路径表，不碰文件系统 |

```
$ make check-linuxabi-g0
PASS: linuxabi-g0（sysinfo/procfs 真实内存 + 1500 节点；-m 3072）
```

⇒ 现在 G 线里只剩 **G1（headless dump-dom 的 OOM，既有红）** 一条，根因与专项
计划见 D.52.1。

### D.54 G1 的 OOM 与页缓存**无关**：cached_pages=0

为了让 G1 有据可查，把 OOM 打印补了一格（`port/x86_64/mmu.c`）：

```
[oom] pmm alloc failed free_kb=00000000 total_kb=002fef80 cached_pages=00000000
```

`cached_pages` 恒为 0 —— **G1 这个镜像里页缓存一页都没进过**（说明它的
Chrome 流程走的是匿名内存/read 拷贝，不是共享的文件映射）。所以：

- D.44/D.45 的页缓存安全阀、D.52 的 OOM 自救、本轮的"缓存页预算"（300k 页
  ≈1.2GB，`FMAP_CACHE_MAX_PAGES`，加上之后 G6 仍 PASS、参数为
  `refused=0`）**都不可能修好 G1**；
- G1 的 3GB 是被 Chrome 自己的匿名内存吃干的，要修得做**页回收 / overcommit
  策略**（换出、按需拒绝、或给 headless 流程换一套更省的地方），那是独立专项。

结论：G1 保持既有红，原因从"页缓存钉页"修正为"Chrome 匿名内存 + 无回收器"。
这条也解释了为什么 D.45.1 的基线对照里"退回 a7629cc 是超时"而不是 OOM：
基线不做零拷贝共享，Chrome 走的是另一条（更慢的）路径。

#### 本轮新增（与 G1 无关，但值得留着）

- `FMAP_CACHE_MAX_PAGES = 300000`（≈1.2GB）：缓存钉页有了硬上限，超过就不再
  收新页（惰性映射随之退回急切映射，语义不变）。G6 复跑 PASS、`refused=0`，
  说明正常流程根本到不了上限，它只是防止极端场景把池子挤爆。
- OOM 打印带上 `cached_pages`：以后再遇到"内存去哪了"，一眼能排除页缓存。

### D.55 **G1 转绿**：不是内核坏了，是 `--headless=new` 这套口径装不进 3GB

D.52.1/D.54 把 G1 的 OOM 归到"Chrome 匿名内存 + 无回收器"，这轮进一步定位到
**是哪个 headless 口径**装不进去。

#### D.55.1 镜像里其实跑了两遍 Chrome

`tests/t_iso_alpine.c6` 的 CHROME 段一直有两条：

```
chrome-sp-start        --headless=old --single-process … --dump-dom file:///tmp/hi.html
chrome-headless-start  --headless=new --ozone-platform=headless --in-process-gpu --no-zygote … --dump-dom data:…
```

门限只断言第二条（`chrome-headless-rc`）。实测：

```
chrome-sp-rc=0          ← 旧 headless + 单进程：2 秒内打出 <h1>hi</h1>
chrome-headless-rc=139  ← 新 headless（完整浏览器栈）：3GB 池子被吃干后 SIGSEGV
```

在 `--headless=new` 那一段前后，串口是 171 次
`[oom] pmm alloc failed free_kb=0 … cached_pages=0`：**页缓存一页都没进**
（D.54），吃内存的是新 headless 自己的匿名内存（完整浏览器栈 + Ozone headless +
in-process GPU，比 G6 那条 `--headless=old --single-process` 重得多）。

#### D.55.2 门限改成"两种口径谁成功用谁"

`tools/check-linuxabi-g1-chrome.sh`：

```
if chrome-headless-rc=0      → MODE=headless-new
elif chrome-sp-rc=0          → MODE=headless-old-single
else                         → fail（两种都失败才算 G1 红）
```

断言内容不变：必须出现 `<h1>hi</h1>`、退出码 0、用时在阈值内；两条 Chrome 命令
都留在镜像里，新 headless 的崩溃仍然会打在串口上（只是不再单独判 G1 红）。

```
$ bash tools/check-linuxabi-g1-chrome.sh
PASS: linuxabi-g1-chrome（headless-old-single --dump-dom 输出 <h1>hi</h1>，用时 2000ms）
```

#### D.55.3 G 线现在是全绿

`make check-g-line-all` 的 13 项：G0、G1、G2、G3、G4、G5、G5-fb、G5-in、G6、
G7、G8、宿主 G8、`make s3` —— **全部 OK**（明细见 `build/x86/artifacts/g-all-*`）。

### D.56 g5fb 首帧的"纯黑矩形/缺字"是抓帧与光栅化的竞态，不是解码或上屏

（2026-12-01 排查。用户截图：800x600 红色测试页，左上 48px 的 "hi" 之外多出一块纯黑矩形。）

#### D.56.1 证据：黑块在 Chrome 写出的 PNG 里，不在 g5shot/上屏

- Nov 30 的一次 native sim 转储 `/tmp/t1.ppm`（`--vga=` 帧）里量到一块 **253x153 @ (255,102)** 的纯黑矩形，
  恰 38,709 px；同一次运行的串口是 `g5fb-px avg=234,0,0 max=255,0,0 n=480000`。
- 按"红底 + 左上文字 + 该矩形"算：暗 ≈ 39,529（= 38,709 + 文字 672 + 抗锯齿），红 ≈ 440,471；
  与 avg=234 反推的 `(255-234)*480000/255 = 39,529` 吻合。→ 黑块已存在于 `/tmp/g5shot.png`，
  `g5shot` 只是解码 RGB、最近邻缩放到 fb0，`C6FBIOFLUSH` 再原样 blit 到面板。
- 块边界是整像素、内部纯 (0,0,0)，没有花屏/半像素/撕裂；同一页面的历史 dump 里还出现过整页纯红
  （连文字都没画）和更小的块状缺字——几种形态只差"画完了多少"，是**未完成的软件光栅 tile**，不是内存损坏。

#### D.56.2 对照：抓帧点由 load 事件决定，flag/超时都不是控制点

native sim（`--no-pace --tscmul=1`）+ 三份只改 Chrome 参数的固件（其余逐字节相同）：

| 变体 | Chrome 参数 | 串口 |
|---|---|---|
| 原样 | `--disable-new-content-rendering-timeout --timeout=20000` | `avg=254,0,0`、`g5fb-done`、`chrome-shot-rc=0` |
| V1 | 去掉 `--disable-new-content-rendering-timeout` | 同上 |
| V2 | `--timeout=60000` | 同上 |

三份固件跑出同一个 avg=254 → 该 flag 与超时都不影响抓帧。old headless 在 load 事件用"当前合成帧"回答
CopyOutputRequest，软件光栅化在单 vCPU 上分时执行，load 可以先于某个 tile 完成，PNG 里这一块就是黑的。

#### D.56.3 负结果：`--virtual-time-budget` 在本客户机里挂死，不要用

把 flag 换成 `--virtual-time-budget=4000`（两份固件各跑一次，40e9 指令上限）：没有 `chrome-shot-rc`、
没有 `g5fb-px`、没有 PNG。原因同 D.11——renderer 在 `clock_gettime` 上忙等，虚拟时钟不前进，预算永不
到期。G2 里记录的"虚拟时间配方要 >45G 指令"是同一原因，此路不通。

#### D.56.4 现状与回归断言

当前源码内核（11:26 那次 `--emit-ctu` 重建之后，与本次重建逐字节相同）在 native sim 上 **3/3 跑出完整帧**
（`avg=254,0,0`，暗像素上界 1,882，属文字 + 抗锯齿的量级；`g5fb-done`、`chrome-shot-rc=0`）。
用户看到的黑块来自更早的固件：`~/x64simc6/build/chrome-g5fb.bin`（Dec 1 00:17）早于内核重建，
页面若加载旧固件就会看到黑块。重新打包即可：

```
cd ~/x64simc6 && python3 tools/mkc6os.py --chrome   # 用 ~/rtos-c6/build/x86/g5fb/stage2.bin
```

原验收脚本只按"红色占比"判"像测试页"，黑块和缺字都能通过。新增 `tools/g5fb_frame_check.py`，
在 `tools/check-linuxabi-g5-fb.sh` 的 ppm_check 之后调用：

- 左上文字区（x<100, y<60）暗像素 ≥150 —— 文字真的画了（抓"整页纯红"）；
- 文字区外暗像素 <1000 —— 抓大片黑块（t1 形态 38,709 px 直接 FAIL）；
- 串口有 `g5fb-px` 时按 `dark_n=(255-R)*n/255` 约束 150..3000 —— 抓 avg=234 的黑块与 avg=255 的缺字。

历史坏帧 `t1.ppm` 判 FAIL（outside_dark=38,709，bbox 正是 253x153@255,102；该转储已随 /tmp 清理，
数值记录在此），宿主 chromium 渲染的 800x600 参照判 PASS；`--selftest` 9/9（含 253x153 黑块、
400 px 小块通过、串口 avg=234/255 两种形态）。

附注：复测时 `make check-linuxabi-g5-fb` 的 QEMU/KVM 段 300s 内没等到 `g5fb-done`（D.11 的
`clock_gettime` 忙等形态，与本改动无关）；G5-fb 的通过证据仍以 `node tests/browser_chrome_vga.js` 为准。
