> **已归档（2026-12-07）**：本文件描述的是top 长跑 OOM（mremap / 部分 munmap）的修复笔记，无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# top 长跑 OOM 修复（mremap / 部分 munmap / VA 复用）

## 现象

页面 `top` 运行到 18 屏后打印 `top: out of memory`，`top -b -n 100` 在
第 18 屏附近退出（rc 1）。插桩：`mmap` 133 次 ×126,976 B、**247/247
`munmap` 返回 -EINVAL**、0 次 `brk`；c6os 内核只派发 `mmap(9)`，没有
`munmap(11)`/`mremap(25)`。

## 根因

1. `wasm/x64_runtime.c` 的 mmap 是 16 MiB 窗口内 bump 分配；`munmap` 只接受
   与表项**起始地址和长度都相等**的整段释放，且释放后**不复用** VA。
2. BusyBox `top` 每次刷新保留 7 个 126,976 B 映射（原生 strace 同形状：50 次
   `mmap(126976)`、0 次 `munmap(…,65536)`），100 次刷新约需 45 MiB 活 VA，
   窗口必然耗尽。
3. 内核不派发 `munmap`，guest 的释放请求到不了 runtime；runtime 也没有
   `mremap`。

## 修复（`tools/x64lang/patches/mremap.patch`）

- `x64_runtime.c` 新增 `mremap`（25）：原地扩/缩、`MREMAP_MAYMOVE` 搬迁并
  拷贝、`FIXED`/未知 flags `-EINVAL`、`-EFAULT`/`-ENOMEM` 对齐 Linux。
- `munmap` 支持部分释放：头部裁剪、尾部裁剪、中间切分；失败不半应用。
- `munmap` 释放的 VA 进入排序合并的 first-fit 空闲表（`X64_MAX_FREE=256`），
  优先于 bump 高水位复用，复用区间清零。
- 新增 `x64_rt_map_stat` 计数器 0–13（不改 MMU stat 索引 0–50）。
- `patch-layout.py` 把 lifted 模块的 mmap 窗口从 16 MiB 加宽到 256 MiB
  （base `0x10000000`，rt 仍在 `0x06000000`，不重叠）。

## 验收（复跑记录）

- `node /tmp/top-oom-debug/repro.mjs --guest /tmp/oom-fix/busybox-oomfix.wasm --mode batch --n 100`
  → **exit 0、36 屏、无 OOM**，`mmaps 143 / munmaps 269`，bump 18.2 MiB /
  256 MiB，`mmap_enomem 0`，MMU unmaps 2745 页。
- `--mode interactive --keys 150` → 无 OOM、rc 0，窗口用 8.6 %
  (23,199,744 / 268,431,360)。
- `sort /bin/busybox`（203 mremaps、15 moves、复用 4.3 MiB）、
  `grep -v zzzz /bin/busybox` 均 rc 0，无 OOM。
- 差分 probe（split/trim/mremap/60 次 map-unmap）与真实 Linux 逐字节一致。
- 页面回归：`check-top-ifconfig-node`、`tests/x4d/test-x4d`、
  `test-proc-tables`、`smoke-shell-agent-node`、`smoke-pipe2-node`、
  `check-full-applets-node` 全 PASS。

## 剩余（host 侧，另行修复）

第 36 屏停在 **host fd 缺陷**：`web/x64-alpine/web/vfs.mjs` 单调
`nextFd++`、从不复用已关闭 fd，guest 打开 `/proc` 到 fd≥256 后内核回
`-EBADF`，BusyBox 的 `/proc` 扫描失败并打印
`top: no process info in /proc`（exit 0）。修复目标：fd 复用后
`top -b -n 100` 达 100 屏。

## 产物

- patch：`tools/x64lang/patches/mremap.patch`（830 行，runtime + x64lang
  docs；`patch -p2` 干净）。
- guest：`/tmp/oom-fix/busybox-oomfix.wasm`，10,590,806 B，
  sha256 `a9638d2a21daf242c20af30e7aa9784ced03c1635f2e0aeeac4da45845104c78`
  （窗口加宽 + `-Oz` + asyncify）；最终发布 guest 还需合并 tab/argv/bind。
