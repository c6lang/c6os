# 把本机目录挂到 wasm 客机（挂载点可改）

x64-alpine 页面（`web/x64-alpine/`）可以在浏览器里请用户选一个本机目录，并把**这个目录**
挂到 wasm Linux 客机的**任意一个挂载点**（默认 `/host`，HUD 里可以随时改）。客机里的
`ls`/`cat`/`echo >`/`mkdir`/`rm`/`stat`/`df` 都真正读写那个目录（File System Access API，
`showDirectoryPicker()`），文件不上传任何服务器。本文件说明实现、语义、挂载点规则、
性能取舍与验收方式。

相关文件（全部是本功能的实现面）：

| 文件 | 作用 |
| --- | --- |
| `web/x64-alpine/web/hostdir-fs.mjs` | SAB 协议、`HostFsBridge`、errno 映射、IndexedDB 目录句柄持久化 |
| `web/x64-alpine/web/hostdir-executor.mjs` | 页面主线程的异步后端：把 File System Access 调用变成 syscall 语义 |
| `web/x64-alpine/web/hostdir-mount.mjs` | 挂载表与 `MountedFs` 门面（包住 `ImageFs`，其余调用一律下放） |
| `web/x64-alpine/web/worker.js` | 用 `MountedFs` 当 `fs`，从 SAB 控制通道收 mount/unmount 命令 |
| `web/x64-alpine/web/page.js` | `showDirectoryPicker()`、执行器、HUD 按钮、`__C6OS.hostDir` |
| `web/x64-alpine/web/tty-host.mjs` | 唯一的 `onIdle` 钩子（见“线程模型”） |
| `web/x64-alpine/index.html` | HUD：挂载点输入框 / `打开本机目录…` / `更改挂载点` / `卸载` / 状态文字 |

## 线程模型（为什么非要 SAB）

客机 syscall 是**同步**的：`read`/`write`/`stat` 这些 `env` import 必须**当场**返回 i64，
而 File System Access API 是**异步**的（`await handle.getFile()`）。两者只能靠一个共享
`SharedArrayBuffer` 桥接：

```
页面主线程 (可以 await)                        客机 Worker (必须同步返回)
──────────────────────                         ────────────────────────
HostFsExecutor / HostDirBackend                 HostFsBridge.call()
   ▲  收到 postMessage 请求                        │ 把请求写进 SAB，Atomics.notify
   │  await 真实句柄调用（浏览器弹窗/磁盘 IO）        │ Atomics.wait 挂起（默认 20000 ms 超时）
   └── 把 errno / 字节 / JSON 写回 SAB ──────────► │ 醒来，按 errno 或数据返回 i64
```

SAB 布局（`HOSTFS`）：`Int32Array ctrl[16]` + 1 MiB payload。
`ctrl[0]=STATE, [1]=RESULT, [2]=PAYLOAD_LEN, [3]=SEQ, [4]=CMD, [5]=CMD_SEQ, [6]=CMD_ACK`。
同一时刻只有一个请求在飞；超时后桥接“快速失败”返回 `-EOPNOTSUPP`，客机看到诚实错误而不是死锁。

**关键结构约束**：客机跑起来之后，Worker 永远不会回到自己的事件循环（`rt.run()` 里 ash 卡在
`read(0)`，而 `read(0)` 是 `tty-host.mjs` 里一个 `Atomics.wait` 循环）。所以 **`postMessage`
在 boot 之后再也送不到 Worker**。因此“挂载/卸载”不是消息，而是**走同一个 SAB 的命令**：

* 页面创建 SAB（boot 之前），通过 `start` 消息交给 Worker，Worker 在 boot 里 `attachHostFs`；
* 页面把 `{cmd:'mount'|'unmount', point, name}` 写进 payload，`Atomics.store(CMD,1)`；
* Worker 在 `tty.onIdle`（`tty-host.mjs` 的 `read`/`pollWait` 等待循环里唯一一处“让出控制权”的地方）
  调 `pumpHostControl()` 取命令、挂载/卸载、把结果写回 payload 并 `CMD_ACK = seq`；
* 页面用 `sendHostCommand()` 轮询 `CMD_ACK`（浏览器主线程不允许 `Atomics.wait`，所以是 15 ms 轮询，
  默认 20 s 超时）。只有拿到 ack，HUD 才显示“已挂载”。

`sendHostCommand()` 通过 `isBusy()`（执行器 `busy` 标志）避免在请求/回复正在用 payload 时写命令。
这条通道在 boot 之前也有效：`restoreHostDir()` 可以在 shell 出现前就申请挂载，命令会躺在 SAB 里，
Worker 建好 VFS 后先 `pumpHostControl()` 一次再启动客机。

## 挂载层

`MountedFs` 是**门面**，`ImageFs`（只读镜像 + tmpfs 覆盖）仍是默认后端：

* 最长前缀匹配的挂载表；`mount({point, bridge, name})` 把挂载点（缺失的父路径逐级建目录）
  作为目录节点注入 `inner.nodes`，所以 `ls /` 里能看到 `mnt`、`stat /mnt/usb` 正常；
* 其它所有 syscall 原样下放给 `ImageFs`（`vfs.mjs` 一行没改）。下放列表就是适配器 `withFs()` 的导入面（`web/x64-alpine/web/adapter.mjs` 的 `sysLink/sysMknod/sysChown/sysFchown/sysFsync` 等），**门面缺一个方法不是 errno，而是一个 TypeError**：适配器把它当成 host fault 报成客机 SIGSEGV（`_noteHostFault`），`git add` 在浏览器里 exit 139 就是这么来的。加方法时务必两边对齐；
* `unmount(point)` 摘掉注入节点，并保留“这里曾经是挂载点”的信息：之后该挂载点及其子路径
  一律 `-ENOENT`（不会悄悄穿透到镜像或 tmpfs）；
* 挂载点由页面/Worker 校验（下表），`/proc/mounts` 与 `statfs` 都跟着挂载表走。

## 挂载点规则（`validateMountPoint`）

改挂载点**不重新选目录、不重新申请权限**：同一个 `FileSystemDirectoryHandle` + 同一个桥接，
只把挂载表里的点从 A 挪到 B（一次 SAB 命令里先摘后挂，客机永远看不到两个点同时存在）。

| 输入 | code | 说明 |
| --- | --- | --- |
| `/mnt/usb` | `ok` | 归一化后的绝对路径 |
| ``（空） | `empty` | 空字符串 |
| `host` | `not-absolute` | 必须以 `/` 开头 |
| `/` | `root` | 不能挂在根上 |
| `/mnt/usb/` | `trailing-slash` | 不允许结尾 `/` |
| `/a//b` | `empty-segment` | 不允许空段 |
| `/a/../b`、`/./a` | `dot-segment` | 不允许 `.`/`..` 段 |
| 超过 255 字节 | `too-long` | |
| 控制字符/`\` 等 | `bad-char` | 只接受可打印 ASCII（不含空格以外空白） |
| `/host/sub`、`/mnt/usb/sub` | `nested` | 已有挂载点之内（含正在挂载的那个点）不能再挂；反过来“包含现有挂载点”的点也同样拒绝 |
| `/etc/hostname` | `image-file` | 该路径在只读镜像里是**文件** |
| `/etc`、`/bin`、`/usr` | `image-collision` | 该路径在镜像里是**非空目录** |

**为什么 `/etc` 是拒绝而不是“影子挂载”**：影子挂载要回答“被遮住的那些文件去哪了”
（`/etc/hostname`、`/etc/passwd`…），而只读镜像 + tmpfs 覆盖层没有“下层可见”的语义，
真做出来就是一个只在某些路径上短暂可见的镜像。这里选择**拒绝**（更安全的默认），
错误信息里点名会被遮住的内容并给出可用建议：

```
refusing to mount at /etc: the read-only image already has 36 entries there
(alpine-release, apk, busybox-paths.d, crontabs, fstab, group, ... (36 entries)),
and shadowing image content is not supported (the guest would lose /etc for the
whole session); pick an empty directory such as /mnt/usb
```

`/host` 永远算“保留”：即使当前没挂东西，`/host/sub` 也是 `nested`，
所以同一个路径在挂载前后得到同样的回答。空目录（镜像里不存在的路径，如 `/mnt/usb`、`/data`）
会被注入成一个新目录节点，卸载时再摘掉；卸载后该路径 `-ENOENT`。

## 挂载点是“真的挂载点”

* `/proc/mounts` 里有一行（`procfs.mjs` 的 `mountsText()` 调用可选的
  `runtime.fs.procMounts()` 钩子，结构没动）：

  ```
  rootfs / rootfs rw,relatime 0 0
  hostdir /mnt/usb hostdir rw,nosuid,nodev,relatime 0 0
  ```

  设备名固定是 `hostdir`（= fstype），**不含**主机路径或目录名。卸载后这行消失。
* `statfs`/`df`：挂在挂载点上的 `statfs` 报**这个挂载自己的容量**
  （`navigator.storage.estimate()`，取不到时给固定非零值），不是镜像的：

  ```
  # df /mnt/usb
  Filesystem           1024-blocks    Used Available Use% Mounted on
  hostdir                1048576         0   1048576   0% /mnt/usb
  ```

  为此 `stat`/`statx` 给挂载内的路径报**自己的 `st_dev`**（每个挂载一个，`0x1001` 起）。
  busybox 的 `df <path>`、`find -xdev`、`stat -c %d` 都是靠 `st_dev` 变化找挂载边界的；
  没有它 `df /mnt/usb` 会回答镜像 rootfs 那一行。

## 语义（钉死的行为）

| 操作 | 行为 |
| --- | --- |
| `open(O_CREAT)` | 父目录必须存在且是目录（`-ENOENT`/`-ENOTDIR`），不隐式建目录 |
| `O_EXCL` | 已存在 → `-EEXIST` |
| `O_TRUNC` | 写打开时把文件截成 0（后端 `createWritable()` 重新提交） |
| `O_APPEND` | 每次写都追加到**当前末尾**（base 文件长度 + 覆盖层），忽略 fd 偏移 |
| 定位写 | 写 `{type:'write', position, data}`，中间的空洞补 0，与 Linux 一致 |
| `read`/`pread64` | 用 `File.slice()` 只读需要的那一段，不整文件载入内存；每个 fd 有 256 KiB 预读窗口（见“性能”） |
| 读-写可见性 | 写打开期间，同一路径的读者能看到**未提交**的字节（见“覆盖层”），关闭时落盘 |
| `stat`/`statx` | `st_size` 来自 `File.size`+覆盖层，`st_mtime` 来自 `File.lastModified`，`st_mode` 是文档化的默认值：普通文件 `0100644`、目录 `0040755` |
| `getdents64` | `d_type` 正确（`DT_REG=8`、`DT_DIR=4`），`..` 在挂载点处指向挂载点的父目录 |
| `mkdir` | 一次一级，父目录必须先存在（与 `mkdir -p` 的多次 syscall 一致） |
| `unlink` / `AT_REMOVEDIR` | 目录非空 → `-ENOTEMPTY`；类型不符 → `-EISDIR`/`-ENOTDIR`；挂载根本身 → `-EPERM` |
| `rename` | 同挂载内：有 `FileSystemHandle.move()` 就直接 move（目标先删），没有就**流式复制 + 删源**；目标是非空目录 → `-ENOTEMPTY`；目录且无 `move()` → `-EOPNOTSUPP` |
| 跨挂载 `rename`（镜像↔本机目录） | `-EXDEV` |
| `utimensat`/`futimens` | **成功但不改任何东西**（API 没有时间戳写入；硬报错会让 `touch`、`tar -x` 无缘无故失败；`stat` 读到的始终是主机真实 mtime）。路径不存在仍如实 `-ENOENT`，所以 `touch` 能建文件 |
| `chmod`/`fchmod` | `-EOPNOTSUPP`（浏览器 API 没有权限位；`stat` 报上面那个默认 mode） |
| `symlink` | `-EOPNOTSUPP`（没有符号链接概念；不会伪造） |
| `link`/`linkat` | 镜像内**下放给 `ImageFs`**（真的建硬链接）；两端不在同一个后端 → `-EXDEV`；同一挂载内 → `-EOPNOTSUPP`（API 没有硬链接）。这一条曾经是门面的**缺口**：门面没有 `link()` 而适配器的 `sysLink()` 直接调它，于是 `TypeError` 被当成 host fault 报成客机 SIGSEGV——`git add` 每个对象都要 `finalize_object_file()` 硬链接，所以在浏览器里必崩（node 侧拿到的是裸 `ImageFs`，有 `link()`，所以 rc=0）。 |
| `mknod`/`mknodat` | 镜像内下放；挂载内 `-EOPNOTSUPP`（没有设备节点/FIFO） |
| `chown`/`fchown` | 镜像内下放；挂载内 `-EOPNOTSUPP`（浏览器不暴露属主） |
| `fsync`/`fdatasync` | 镜像内下放（`ImageFs` 说“已在表里，durable”）；挂载内 `0`——写已经在 `write()` 的桥接调用里落到主机文件上，`close()` 的 swap 提交只是把已经落盘的字节改名 |
| `statfs`/`fstatfs` | 挂载点上报**这个挂载自己的**容量：`navigator.storage.estimate()`，不可用时给一组固定的非零块数（不是镜像的） |
| `st_dev` | 挂载内的路径有自己的 `st_dev`（每个挂载一个），`df <path>`/`find -xdev` 因此能看到挂载边界 |
| 大文件 | 单次写最多 `MAX_WRITE_CHUNK`（256 KiB）一段；读按 `READAHEAD_BYTES`（256 KiB）预读；1 MiB 文件就是按需切片 |

### 覆盖层（未提交写）

`createWritable({keepExistingData:true})` 是**交换文件**语义：关闭之前 `getFile()` 还是旧内容。
所以后端为每个正在写的路径维护一个会话 `{size, overlay}`：

* 写：记进覆盖层（超过 `OVERLAY_CAP` = 8 MiB 就先提交一次，避免无限吃内存）；
* 读：base 文件的对应区间 + 覆盖层合并，读者立刻看到刚写的字节；
* 关闭最后一个写 fd 时 `flush`：把会话提交成真实文件；`unmount`/`close` 也会 flush。

### errno 映射

`NotFoundError→ENOENT`、`NotAllowedError/SecurityError/NoModificationAllowedError→EACCES`、
`TypeMismatchError→EISDIR/ENOTDIR`（按操作类型取，见 `_fallback`）、
`QuotaExceededError→ENOSPC`、`InvalidModificationError→EPERM`（rename 目标非空时单独转 `ENOTEMPTY`）、
`InvalidStateError→EBADF`、`AbortError/NotReadableError→EIO`、`DataError/SyntaxError→EINVAL`、
`NotSupportedError→EOPNOTSUPP`。

## 安全边界

* **只能碰用户授过权的那一个目录**：所有路径都在挂载层归一化，再交给后端 `splitRel()`（拒绝 `..`
  段、绝对路径、空段），后端只拿相对路径去 `getDirectoryHandle`/`getFileHandle`。`/host/../escape.txt`
  在 VFS 层就归一到 `/escape.txt`（镜像，只读），根本到不了后端；`/host/a/../../escape.txt` 同理。
* **句柄与主机路径不进客机**：客机看到的只有挂载点下的相对路径；`FileSystemDirectoryHandle`
  只存在于页面主线程，跨 SAB 的只有相对路径 + 字节 + errno。
* **权限随页面生命周期**：`{handle, point}` **一起**存 IndexedDB（库 `c6os-hostdir`，
  store `handles`，键 `last`，记录 `{handle, point, savedAt}`；旧的“只存句柄”的记录读成 `/host`）。
  重新加载后 `restoreHostDir()` 用 `queryPermission()` 复查：`granted` 就直接挂回**原来的挂载点**
  （HUD 输入框与终端提示都报那个真实路径）；`prompt` 时只显示“上次是 <point>，点一下重新授权”，
  点击 `打开本机目录…` 时先对已存句柄 `requestPermission()`（在用户手势里），拿不到才弹选择器。
  **没权限就不挂载**，那个挂载点不存在。
* **卸载立刻生效**：命令在 Worker 的空闲钩子里执行，执行时不可能有请求在飞；随后 `-ENOENT`。
* 页面不会向任何服务器上传文件内容（与 `upload image` 一样是纯本地路径）。

## UI

HUD 里（`web/x64-alpine/index.html`）：

* **挂载点输入框**（`#hostdir-point`，`<input type=text>`，默认 `/host`，宽 14ch）。
  边打边校验：不合法的点立刻在状态行变红并给出原因（code 见上表），合法则红字消失。
  `Enter` = 没挂载时选目录、已挂载时移动挂载点；
* `打开本机目录…`（`#hostdir-open`，真 `<button>`，因为 `showDirectoryPicker()` 需要用户手势）；
* `更改挂载点`（`#hostdir-remount`，只在已挂载时出现）：把**当前这个**目录挪到输入框里的点，
  **不重新选目录、不重新申请权限**（同一句柄、同一桥接，一次 SAB 命令内先摘后挂）；
* `卸载`（`#hostdir-unmount`，只在已挂载时出现）；
* 状态文字（`#hostdir-status`，已挂载时 `· /mnt/usb ← <目录名>`；出错时显示原因并变红）。

自动化入口（`window.__C6OS.hostDir`）：`supported()`、`status()`、`mountHandle(handle,{point})`、
`unmount()`、`remount(point)`、`validate(point)`。`validate()` 只做语法 + 保留名（`/host`、当前点、
Worker 报上来的挂载点）；**镜像树的权威校验在 Worker 里**（`image-collision`/`image-file`），
所以 HUD 的即时反馈不会误报，最终结论以 Worker 的回答为准。

失败/不可用时在 HUD 与终端里给**明确**信息：`fileSystemAccessSupported()` 为假（Firefox/Safari、
非安全上下文）说明该浏览器没有这个 API；用户取消选择器不当成错误；句柄没权限时说明需要重新授权。

## 性能：颗粒度、缓存与实测数字

跨 SAB 的一次往返在 Node 里约 **100 µs**（浏览器里同一量级），所以**一次 syscall 一次往返**
是绝对不行的。三条硬规则：

1. **读不是一字节一次**：每个 fd 有 `READAHEAD_BYTES = 256 KiB` 预读窗口，第一次读时把 256 KiB
   一次性取回（`File.slice()`），之后 64 次 4 KiB `read()` 都不碰桥接。写按
   `MAX_WRITE_CHUNK = 256 KiB` 一段，和读对称。
2. **目录列表缓存**（`MountedFs.dirents`，按目录）：`getdents64` 拿到的 `{name, kind, size, mtimeMs}`
   直接留着，随后 `ls -l` 对每个条目发的 `lstat` **在本进程内回答**，不再过桥。
   一个 generation 计数器 `metaEpoch` 统管失效，失效点写死为：
   * 客机自己改了这个挂载（`write`、`O_TRUNC`、写 fd 关闭时的 flush、`creat`、`mkdir`、
     `unlink`、`rename`）→ `metaEpoch++` 并清空全部列表；
   * 挂载/卸载/改挂载点 → 同上（`_bumpMeta()`）；
   * 主机侧（另一个 App 改了同一个目录）**看不见**，直到上面任一事件或显式 `refresh`
     （页面在挂载/改点/卸载时调 `executor.backend.refresh()`，清掉执行器的三层缓存）。
   * 负面结果**永不缓存**：查不到就老实问主机，所以外部新建的文件不会因为“上次没找到”而被藏住。
3. **执行器三层缓存**（页面侧，避免重复的句柄遍历）：路径→目录句柄（`treeGen`）、
   路径→`File` 快照（`metaGen`）、路径→`stat`。同样是 generation 计数器 + 同样的失效点。

**接受的陈旧窗口**：主机上别的程序改了文件，客机在“下一次自己改动 / 重挂载 / 显式 refresh”
之前看到的是旧 `size`/`mtime` 和旧目录内容。这是有意的取舍——一个挂载点不该为了正确性
把每个 `lstat` 都变回一次 100 µs 的往返；需要立刻同步的场景由 `refresh` 覆盖。

### 实测（`node web/x64-alpine/tests/check-hostdir-node.mjs`，每次运行都打印）

| 指标 | 预算 | 实测 |
| --- | --- | --- |
| (a) 小文件 `open+read(4 KiB)+close` p50 / p95 | ≤ 2 ms | **200.6 µs / 290.3 µs**（热缓存 p50 139.3 µs） |
| (b) 10 000 次连续 4 KiB 读 | ≥ 50 MB/s | **421 MB/s**（40 MiB / 99 ms），157 次桥接 = 260 892 B/次 |
| (c) 2000 条目全树遍历，桥接时间 | ≤ 100 ms | **48.5 ms**（23 次桥接，0.011 次/条目，21 次列表 + 2040 次缓存命中） |
| (c') 同一棵树，客机墙钟 | — | 312.8 ms（其余是客机自己的 syscall/VFS 开销） |
| (c'') `ls -l` 一个 100 条目目录 | ≤ 4 次桥接 | **3 次**（159 ms 墙钟） |
| (d) 64 MiB 写 | — | **92.7 MB/s**（690.6 ms，257 次桥接），读回 **190.9 MB/s**，sha256 一致 |
| (e) 已挂载但 400 ms 不用 | 0 流量 | **0 次桥接 / 0 个请求** |
| (f) `lstat` 挂载 vs 内存镜像 p50/p95 | — | 107.1/138.8 µs vs 15.1/33.3 µs |
| (f) `open` 挂载 vs 镜像 p50/p95 | — | 97.3/128.9 µs vs 11.5/29.0 µs |
| (f) `getdents64` 挂载 vs 镜像 p50/p95 | — | 323.7/439.9 µs vs 147.1/362.1 µs |
| (f) `lstat` 命中列表缓存 | — | **14.4 µs**（0 次桥接，与镜像的 14.0 µs 持平） |

## 验收

```sh
# 1. Node 端（无浏览器）：mock FileSystemDirectoryHandle（真 /tmp 目录，交换文件语义），
#    执行器跑在 worker_threads 里，客机跑在主线程 —— 与页面完全相同的模块边界。
node web/x64-alpine/tests/check-hostdir-node.mjs

# 2. 真浏览器（headless Chromium + OPFS）：页面把一个真实 FileSystemDirectoryHandle
#    （navigator.storage.getDirectory() 的目录）交给与按钮相同的入口 __C6OS.hostDir.mountHandle。
node tools/wasm-browser/check-hostdir-opfs.mjs

# 3. 回归
node web/x64-alpine/tests/check-shell-netfs-node.mjs
node web/x64-alpine/tests/check-vfs-fd-node.mjs
node web/x64-alpine/tests/check-pty-node.mjs
GUEST=$PWD/web/x64-alpine/build/busybox-sh-uya.wasm node web/x64-alpine/tests/check-ping-node.mjs
node tools/wasm-browser/check-pages-alpine.mjs
```

Node 测试四个 case（`basic` / `nomove` / `mountpoint` / `perf`）覆盖：

* **语义**：`ls`、`printf > ` / `>` / `>>`、`sed -i`（临时文件 + rename）、`rm`、`mkdir -p`、
  `wc -c`、深偏移读（`sed -n 19999p`）、`stat -t`、`df`、`find`、`touch`、`tar -cf`、
  fd 3 并发写读、1 MiB 二进制整体读（客机自己算 sha 与 Node 对齐）、`/host/../escape.txt` 不可写、
  `stat` 的 size/mtime/mode、`getdents64` 的 `d_type`、定位写留洞、`O_EXCL`/`O_TRUNC`/`O_APPEND`、
  两个读者看到同样的字节、读者能看到未提交写、`unlink`/`AT_REMOVEDIR`、
  `symlink`/`chmod`/`utimensat` 的 errno、跨挂载 rename `EXDEV`、卸载后
  `stat`/`lookup`/`ls /` 全消失、没有 `FileSystemHandle.move()` 时的复制回退；
* **挂载点**（`mountpoint` case）：挂在 `/mnt/usb` 后客机在 `/mnt/usb` 看到文件、`/host` 是
  `-ENOENT`（`ls /host` 报 No such file or directory）、`/proc/mounts` 有那一行、
  `df /mnt/usb` 报挂载自己的容量；`/`、`/a/../b`、`/a//b`、`/host/sub`、`/etc`、`/etc/hostname`、
  `host`、`/mnt/usb/`、`/mnt/usb/sub2` **九个点各自得到上表那个 code**（含消息文本断言）；
  同一个句柄改挂到 `/data`（不重选、不重授权）：`/mnt/usb` 立刻 `-ENOENT`、`/data` 里还是那批文件、
  `/proc/mounts` 只剩 `/data`、新点 mode `040755`、`/mnt` 回到空目录；卸载后全消失；
* **性能**（`perf` case）：上表每一项都是断言 + 打印。读预读、写分块、列表缓存的颗粒度
  （`ls -l` 100 条目 3 次桥接、2000 条目遍历 23 次桥接）都是写死的硬断言。

Chromium 测试另证：HUD 五个元素（输入框默认 `/host`、`更改挂载点` 初始隐藏）、`mountHandle` 走通、
在 HUD 里把点改成 `/mnt/usb` 并按 `更改挂载点` 后客机在 `/mnt/usb` 读写、`/host` 变 ENOENT、
`/proc/mounts` 与 `df` 跟着改、`remount('/etc')` 被 `image-collision` 拒绝且**旧挂载还在**、
HUD 显示拒绝原因且输入框回填 `/mnt/usb`、六个非法点的 code、客机读写 OPFS 真文件、
`rm` 后 `getFileHandle` 抛 `NotFoundError`、卸载后 `ls /mnt/usb` 报 ENOENT 且拒绝信息被清掉、
IndexedDB 里存的是 `{handle, point:'/data'}`、**真 `Page.reload()` 之后自动挂回 `/data`**
（输入框、HUD、`/proc/mounts`、客机 `ls /data` 全部对上）、桥接零超时。

## 已知边界（不是本功能引入的）

* 客机是 47-applet BusyBox：没有 `mv`/`ln`/`chmod`/`rmdir`/`dd`/`sha256sum` 这些 applet，
  所以这些语义在 Node 测试里用**同样的 VFS 调用**直接验证（页面和测试走同一批 syscall）。
* 这个 BusyBox 的 `ls` 编译时没有 `-R`（`ls: unrecognized option: R`），所以性能用例里
  “2000 条目全树遍历”用 `find /mnt/usb/perf`（同样是 opendir + 每条目 lstat 的形状），
  单个目录的 `ls -l` 也单独测了一份。
* `rmdir(2)`（syscall 84）在 c6os/adapter 里本来就没有实现：tmpfs 上 `rm -r` 一个目录同样返回
  `-ENOSYS`。所以客机里删目录目前不可用（与挂载无关）；挂载内的目录删除已经在 VFS 级验证
  （`unlink(..., AT_REMOVEDIR)` 返回 0）。
* 没有权限位、没有符号链接、没有硬链接：见上面 errno 表，全部如实报错而不是假装成功。