# wasm-alpine-image

用仓库里**已经构建好**的 wasm32-linux 产物，拼出一个可被
`tools/wasm-linux/linux-host.mjs` 直接挂在 Node 上跑的 BusyBox/Alpine
基础镜像。构建过程不联网、不重新编译 wasm，只做复制、建 symlink 和写
manifest。

## 输入产物

| 路径 | 用途 | 说明 |
| --- | --- | --- |
| `build/wasm-linux/sh-async.wasm` | `bin/busybox` | BusyBox v1.38.0，含 ash 和 43 个 applet，Asyncify |
| `build/wasm-linux/make-recipe-async.wasm` | `bin/make`（可选） | GNU make 的 Asyncify 版本；存在才复制 |

`build/wasm-alpine-v4/subset/*.wasm`（coreutils 子集）没有放进镜像：applet
名称和 BusyBox 冲突，基础镜像优先用 BusyBox。

## 镜像布局

```
build/wasm-alpine-image/image/
├── bin/
│   ├── busybox                 # sh-async.wasm, mode 755
│   ├── make                    # 可选, make-recipe-async.wasm, mode 755
│   ├── ash -> busybox          # 43 个相对 symlink
│   ├── awk -> busybox
│   ├── cat -> busybox
│   ├── ...                     # clear cut date df dmesg du env find free
│   │                           # gzip kill less mount ps sleep tar top
│   │                           # uptime which xargs
│   │                           # 以及原来的 echo false grep head ls mkdir
│   │                           # printf pwd rm sed sh sort stat tail touch
│   │                           # tr true uname vi wc
├── etc/
│   ├── profile                 # PATH=/bin:/usr/bin, PS1='\w \$ '
│   ├── passwd                  # root (+ user)
│   ├── hostname                # c6os-wasm
│   └── resolv.conf
├── dev/null                    # 普通空文件, mode 666
├── home/user/
├── root/
├── proc/                       # 空目录；/proc 内容由 linux-host 的 procfs 虚拟提供
├── tmp/
├── var/tmp/
├── usr/bin/
└── image.json                  # manifest（不登记自己）
```

`proc/` 在磁盘上只是空目录，不再是镜像里的 symlink。Guest 的 `/proc` 由
`tools/wasm-linux/linux-host.mjs` 的 `createProcfs()` 按**当前 guest 进程表**
动态生成（`/proc/<pid>/stat|status|cmdline|comm|maps|exe|cwd|root`、
`/proc/meminfo`、`/proc/uptime`、`/proc/loadavg`、`/proc/version` 等）；
ash 的 `execve("/proc/self/exe")`、`ps`、`top`、`free` 都由此解析，没有静态
写死的进程行或内存数字。

## image.json

```json
{
  "version": 1,
  "builtFrom": ["build/wasm-linux/sh-async.wasm",
                 "build/wasm-linux/make-recipe-async.wasm"],
  "files": [
    {"path": "bin/busybox", "mode": "755", "size": 1009631, "sha256": "..."}
  ],
  "symlinks": [
    {"path": "bin/ash", "target": "busybox"}
  ]
}
```

- `files` / `symlinks` 均按路径排序；`mode` 是 `stat %a` 的八进制字符串；
  `sha256` 由 `sha256sum` 生成；没有时间戳，重复构建结果稳定。
- `builtFrom` 是仓库相对路径（输入在仓库外时保留绝对路径）。

## 复现与验证

```sh
bash tools/wasm-alpine-image/build-image.sh
# 末行: wasm-alpine-image-built

node tools/wasm-alpine-image/check-image.mjs
# 末行: PASS: wasm-linux Alpine image
```

可选环境变量：

- `WASM_ALPINE_BUILD_DIR`：换输出目录（默认 `build/wasm-alpine-image`）。
- `WASM_LINUX_BUILD_DIR` / `WASM_LINUX_SH` / `WASM_LINUX_MAKE`：指定输入。
- `WASM_ALPINE_SKIP_BUILD=1`：`check-image.mjs` 不重跑构建，直接校验现有镜像。

`check-image.mjs` 做五件事：按 manifest 校验每个文件的 mode/size/sha256
与每个 symlink 的解析结果；确认镜像里每个 wasm 只 import `linux.*`
（无 `env.*` / `wasi_*`）且导出 `_start` + memory；用
`linux-host.mjs` 的 `runWasm` 跑 shell 和独立 applet；核对
`busybox --list` 的 43-applet 集合；再跑 `ps`、`top -b -n 1`、`free`、
`date`、`uptime`、`dmesg` 并读取 `/proc/self/stat` + `/proc/meminfo`，要求
出现真实 pid 1 行、`Mem:`/`CPU:`/`PID PPID` 标题行、真实时钟/启动时间、
带时间戳的内核日志行和正的 `MemTotal`。

## 已验证的 applet（43 个）

```
ash awk cat clear cut date df dmesg du echo env false find free grep gzip
head kill less ls mkdir mount printf ps pwd rm sed sh sleep sort stat tail
tar top touch tr true uname uptime vi wc which xargs
```

check 主命令在 `cwd=/bin` 下执行：

```
echo ALPINE-WASM-OK
echo $(awk 'BEGIN { print 6 * 7 }')
pwd
ls /bin
cat /etc/hostname
echo IMAGE-DONE
```

要求 rc=0，stdout 含 `ALPINE-WASM-OK` / `42` / `/bin` / `c6os-wasm`，stderr
不含 `RuntimeError`。另外单独执行 `bin/ls /bin` 和
`bin/head -n 3 /etc/passwd`（用 `-n 3`，不用旧的 `-3`）。

## 边界与已知限制

- **是 BusyBox/Alpine 基础镜像，不是 apk/动态链接/完整包集**：没有
  `/lib`、`/usr/lib`、musl 共享库、apk 数据库，也没有 shell 之外的
  Alpine 工具。coreutils 子集没有并入。`ps`/`top`/`free` 能工作，是因为
  `linux-host.mjs` 提供按 guest 进程表生成的 procfs；它们不是静态文本，
  但也不是 Linux 内核 procfs 的全量字段。
- **`/proc` 是有限的虚拟视图**：只实现本镜像用到的 `/proc/<pid>/*`、`/proc/
  {meminfo,uptime,loadavg,version,stat,mounts}`；写操作返回 `EROFS`，未知
  路径返回 `ENOENT`。没有 `/proc/sys`、`/proc/net`、cgroup 等。
- **不是浏览器实现**：只在 Node 的 `linux-host.mjs` 上验证；浏览器
  worker、内存 VFS、xterm 等属于其他工作，不在这里。
- **没有网络/DNS**：`resolv.conf` 只是占位，host 未接通 DNS。
- **`dev/null` 是普通空文件**：读是 EOF；写入不会真正丢弃（会落盘），
  因为 `mknod` 需要特权，而 VFS 直接映射宿主目录。
- **ash 的算术展开被关掉**：固定产物是 `CONFIG_FEATURE_SH_MATH` unset，
  `$((6*7))` 会报 `syntax error: support for $((arith)) is disabled`。
  check 因此用 `awk 'BEGIN { print 6 * 7 }'` 计算 42（真实的 fork/exec +
  运算，不是硬编码）。若换用开启该选项的 BusyBox 重新构建，可改回
  `$((6*7))`。
- **ash 最后一条命令的 EV_EXIT 路径**：在这个 Asyncify 产物上，`-c` 脚本
  的最后一条命令若是 `pwd` 这类 NOFORK applet，可能在退出时 trap；在主
  脚本末尾补一条 builtin `echo` 即可避开，check 已这样做。
- `bin/make` 是可选的；不存在时 manifest 里就没有它，check 会自动接受。
