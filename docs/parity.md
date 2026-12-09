# 全 applet 逐字节对比（x64lang wasm vs 原生 busybox）

这是 `tools/x64lang-parity.mjs` 的 all-applet 分支：语料覆盖
`busybox:1.36.1-uclibc` 里的**每一个** applet（405 条，一条一个 applet），
不做静默跳过。通用 `run`/`suite` 接口、first-diff 报告归 harness；本目录
只负责 405 条语料、生成器、执行器和排除表。

## 1. 计数：404 + 1 = 405

`busybox --list` 在该镜像里输出 **404** 个 applet；多调用入口 `busybox`
自身也是可调用的 applet（`busybox --help`、`busybox echo hi`），但它不在
`--list` 里。因此语料固定为

```
404 个 --list applet + 1 个 busybox applet = 405
```

`gen-applets.mjs` 用 `busybox --list` 枚举并断言总数 405；测试同样断言
`applets.list` / `applets.json` 各 405 条且集合一致。

## 2. 语料格式

`tools/parity/applets.json`：数组，每条

```json
{"applet": "echo", "argv": ["echo", "hello"]}
{"applet": "more", "argv": ["more"], "stdinFile": "tools/parity/stdin/stdin-slurp.txt"}
{"applet": "ls", "argv": ["ls", "-l", "/fixture"], "files": {"/fixture/a.txt": "tools/parity/tree/a.txt"},
 "normalize": ["total-line"], "reason": "..."}
{"applet": "ping", "argv": ["ping", "--help"], "reason": "excluded: sends ICMP on the network"}
```

- `argv`: 去掉前导 busybox 的 applet argv。原生侧执行
  `docker run <image> busybox <argv>`，wasm 侧以
  `["/bin/busybox", ...argv]` exec，所以两侧 argv[0] 都是 `busybox`。
  少数 applet 的真实工作是短命令序列（`cp && stat`、`yes | head`），
  此时 `argv[0] == "sh"`。
- `stdinFile`: 固定 stdin 字节（xargs/more/od/sed/bc/dc/tee/tr/...）。
- `files`: 该 case 依赖的 fixture（绝对 guest 路径 → 仓库内路径）。
  **两侧始终持有完整的 `tools/parity/tree/`**，`files` 只声明依赖，
  不用于裁剪目录（否则 glob/`ls` 会在两侧看到不同目录）。
- `env`: 追加/覆盖默认环境。
- `normalize`: 已登记的规范化规则名（见 §5）；用了就必须写 `reason`。
- `reason`: 功能排除的理由，固定前缀 `excluded:`，便于统计。

## 3. 每个 applet 的策略

按顺序取第一个可用形式，**不跳过任何 applet**：

1. `CURATED` 表里的真实功能调用（优先）；
2. 否则 `<applet> --help`，前提是原生探测接受 help
   （输出含 `Usage:` 或 `No help available`，`probe.json` 为证）；
3. 都没有则生成器直接失败——不存在“没有 case 的 applet”。

`EXCLUDED` 表里的 applet（reboot/poweroff/halt/init/klogd/syslogd/kill、
mount/umount/chroot/pivot_root、mdev、watch/top/vi/less、所有网络类
telnetd/httpd/ftpd/udhcpd/ntpd/tc/ip/ifconfig/ping，以及设备/特权/内核
模块类）只跑 help/无参基线，并把“为什么功能形式被排除”写进 `reason`。
这些 case **仍然执行**，只是不执行危险功能；因此

```
applets 405, cases 405
```

### 3.1 flag-bearing 用例（`-h`/`-k`/`-l`/`-m` 才是重点的 applet）

`<applet> --help` 只能证明 applet 起得来、帮助能打印；它证明不了**这个二进制
接受同一个 flag**。用户可见的回归正是这种形状：`df -h` 在 Docker 里出人类可读
尺寸，在页面里出 usage 文本。所以以下几类 applet 的 curated 用例直接跑 flag：

| applet | 用例 | 说明 |
|---|---|---|
| `df` | `df -h` | `-h` 被编译掉（`CONFIG_FEATURE_HUMAN_READABLE` 关）时打印 usage，直接判负 |
| `du` | `du -h /fixture/a.txt` | 同上；尺寸列被 `du-size` 规范化 |
| `ls` | `ls -lh /fixture` | `-l` 与 `-h` 一起跑 |
| `free` | `free -m` | 块单位选择；数值被 `free-table` 规范化 |
| `id`/`uname`/`wc`/`stat`/`find` | `-u`/`-s`/`-l`/`-c`/`-maxdepth` | 已是口径固定的功能调用 |

`ps`/`top`/`uptime` 的输出完全是宿主进程表/开机时长状态，`top -b -n 1` 也不
稳定（pid/RSS/load 每次不同），因此保留 `excluded:` 理由，不做假用例；
`ps -o` 同理（pid/命令名是宿主状态）。`uname -a` 也不进语料：hostname、
kernel release、version 都是宿主状态，能逐字节比较的只有 `uname -s`/`-m`
（`-m` 由 `linux32` 用例覆盖）。`tools/x64lang-parity-applets.test.mjs`
用 `FLAG_CASES` 把上面这张表钉死：argv 漂移、或某个 flag 用例退回 `--help`，
测试直接失败。

## 4. 两侧怎么跑

- 原生：`docker run --rm --network none -i -w /work <image> sh -c 'exec "$@" 2>&1' sh busybox <argv>...`
  镜像里已预置同一棵 fixture 树（`tools/parity/tree.tar` 逻辑，uid/gid 0、
  mode/mtime 固定），容器内 `2>&1` 让合并流保持真实写序。
- wasm：`web/x64-alpine/web/adapter.mjs` 启动 guest，`ImageFs` overlay
  同一棵树，`cwd=/work`，同一 stdin/env；子进程隔离 + 超时。
- 两侧 stdin **都是管道**：原生侧 `docker run -i` 的 stdin 就是一根管道；
  wasm 侧把 case 的字节交给 `createRuntime({ stdin })`，adapter 用内核自己的
  `pipe2(293)` 造一根内存管道、`dup2` 到初始进程的 fd 0，再写进去并在写完时
  关掉写端（读到末尾是 EOF）。内核管道只有 4 KiB（`WASM_PIPE_SIZE`），更大的
  stdin 由 adapter 在 guest 每次 `read`/`poll` 时续写，写完整份才关写端
  （fork 出来的子进程继承的写端也一起关，否则 `writers` 不为 0、读不到 EOF）。
  `isatty()` 由内核按**描述符的对象种类**回答
  （`abi/wasm-linux/wasm_syscall.c6`：`OBJ_STDIN`/`OBJ_TTY` 的 TCGETS 成功，
  管道的返回 `-ENOTTY`；`fstat(0)` 是 `S_IFIFO`），所以不装这根管道时 guest
  会以为自己在交互式终端里跑——见 §9.2。
- 比较：合并后的 stdout+stderr 字节 + 退出码。guest 控制台只有一条写
  通道，合并流就是可比的最严格对象。
- `/work` 为空目录（两侧），`/tmp` 两侧可写，fixture 在 `/fixture`。
- 固定环境：`PATH=/bin:/usr/bin:/sbin:/usr/sbin`、`TERM=dumb`
  （关掉 `ls` 的 tty 颜色）、`TZ=UTC`、`COLUMNS=80`（help 换行一致）。

## 5. 规范化（只有登记过的）

| 规则 | 作用 | 理由 |
|---|---|---|
| `total-line` | `ls -l` 的 `total N` → `total <N>` | guest ImageFs 与原生 overlayfs 的块记账不同，属文件系统属性，不是程序行为；每个文件的 mode/size/mtime 都已钉死 |
| `df-table` | 保留首行（`df -h` 的表头），表体折叠为一行 `<rows>` | 表体是宿主容量与挂载表（docker 宿主几百行、guest 一行 `rootfs`），属机器状态；**表头**才是 `-h` 被接受并选中人类可读格式的证据。guest 拒绝 `-h` 时首行变成 usage 文本，直接判负 |
| `free-table` | 数字 → `<N>`，列间空白折叠为一个空格 | 数值是宿主内存状态，列宽随位数变化；`total/used/free/shared/buff/cache/available` 标签、列数与行数必须逐字节一致 |
| `du-size` | 只替换 `du` 行首的尺寸列（`<size>\t<path>`）→ `<size>` | 已分配块记账是文件系统属性（ImageFs vs overlayfs）；`-h` 是否被接受、路径与行数仍逐字节比较，usage 文本不会被这条规则抹掉 |

除时间/pid/随机数这类本就不可复现的字节外不允许规范化；mtime、size、
权限都靠 fixture 的固定 epoch（1700000000）和固定 mode 做到两侧相同，
没有“差不多”的判定。

## 6. 排除表（功能形式不执行，help 基线仍执行）

<!-- generated from tools/parity/applets.json; keep in sync with gen-applets.mjs -->

| applet | reason |
|---|---|
| `acpid` | touches ACPI power/thermal state |
| `add-shell` | rewrites /etc/shells |
| `addgroup` | rewrites /etc/group |
| `adduser` | rewrites /etc/passwd |
| `adjtimex` | reads/sets the kernel clock discipline |
| `arp` | reads/writes the host ARP table |
| `arping` | sends ARP frames on the host network |
| `beep` | drives the console beeper |
| `blkdiscard` | discards blocks on a real block device |
| `blockdev` | ioctls a real block device |
| `brctl` | configures host network bridges |
| `chattr` | changes filesystem attributes (needs a real fs) |
| `chpasswd` | rewrites the system password database |
| `chroot` | changes the process root |
| `chvt` | switches the host virtual console |
| `crond` | runs the host cron daemon |
| `crontab` | installs cron jobs on the host |
| `deallocvt` | frees host virtual consoles |
| `delgroup` | rewrites /etc/group |
| `deluser` | rewrites /etc/passwd |
| `depmod` | writes kernel module dependency maps |
| `devmem` | reads/writes physical memory |
| `dmesg` | reads the host kernel log |
| `dnsdomainname` | resolves the host DNS domain |
| `dumpkmap` | reads the host keyboard map |
| `dumpleases` | reads the DHCP lease database |
| `eject` | ejects host removable media |
| `fakeidentd` | listens on the network |
| `fbset` | configures the framebuffer console |
| `fbsplash` | draws on the framebuffer console |
| `fdflush` | flushes a floppy device |
| `fdformat` | formats a floppy device |
| `fdisk` | edits a real partition table |
| `findfs` | scans real block devices |
| `freeramdisk` | frees a real ramdisk |
| `fsck` | checks a real filesystem |
| `fsfreeze` | freezes a real filesystem |
| `fstrim` | trims a real block device |
| `ftpget` | transfers over the network |
| `ftpput` | transfers over the network |
| `fuser` | inspects/signals host processes |
| `getty` | opens a login tty |
| `halt` | would halt the host |
| `hostid` | reports a host-derived id (environment-specific) |
| `hostname` | reports/sets the host name (environment-specific) |
| `httpd` | listens on the network |
| `hwclock` | reads/sets the host RTC |
| `i2cdetect` | probes real I2C devices |
| `i2cdump` | reads real I2C devices |
| `i2cget` | reads real I2C devices |
| `i2cset` | writes real I2C devices |
| `i2ctransfer` | transfers on real I2C buses |
| `ifconfig` | configures host network interfaces |
| `ifdown` | takes host interfaces down |
| `ifup` | brings host interfaces up |
| `inetd` | runs the host inetd daemon |
| `init` | would run as the host PID 1 init |
| `insmod` | loads kernel modules |
| `ip` | configures host networking |
| `ipaddr` | configures host addresses |
| `iplink` | configures host links |
| `iproute` | configures host routes |
| `iprule` | configures host routing rules |
| `iptunnel` | configures host tunnels |
| `kbd_mode` | changes the console keyboard mode |
| `kill` | signals real host/guest processes |
| `killall` | signals real host/guest processes |
| `klogd` | runs the kernel log daemon |
| `last` | reads the host wtmp |
| `less` | interactive pager (needs a tty) |
| `linuxrc` | init/loader path, would re-exec init |
| `loadfont` | loads a console font |
| `loadkmap` | loads a console keymap |
| `logger` | writes to the host syslog |
| `login` | opens an interactive login |
| `losetup` | attaches real loop devices |
| `lpd` | runs the printer daemon |
| `lpq` | queries the host print queue |
| `lpr` | submits to the host print queue |
| `lsmod` | reads the host module table |
| `lspci` | probes real PCI devices |
| `lsusb` | probes real USB devices |
| `makedevs` | creates device nodes |
| `mdev` | runs the hotplug device manager |
| `mesg` | changes the tty write permission |
| `microcom` | drives a serial port |
| `mkdosfs` | formats a real filesystem |
| `mke2fs` | formats a real filesystem |
| `mkfs.minix` | formats a real filesystem |
| `mkfs.vfat` | formats a real filesystem |
| `mknod` | creates device nodes |
| `mkswap` | writes a real swap area |
| `modprobe` | loads kernel modules |
| `mount` | mounts filesystems |
| `mt` | drives a real tape device |
| `nameif` | renames host network interfaces |
| `nc` | transfers over the network |
| `netstat` | reports host network state |
| `nproc` | reports host CPU count (environment-specific) |
| `nsenter` | enters host namespaces |
| `nslookup` | queries DNS |
| `ntpd` | runs the NTP daemon |
| `openvt` | opens a host virtual console |
| `passwd` | rewrites the system password database |
| `pgrep` | inspects host processes |
| `ping` | sends ICMP on the network |
| `ping6` | sends ICMPv6 on the network |
| `pivot_root` | changes the process root |
| `pkill` | signals real host/guest processes |
| `popmaildir` | retrieves mail over the network |
| `poweroff` | would power off the host |
| `ps` | reports a host process table, not program behaviour |
| `raidautorun` | starts real RAID arrays |
| `rdate` | sets the host clock over the network |
| `readprofile` | reads the host kernel profile |
| `reboot` | would reboot the host |
| `remove-shell` | rewrites /etc/shells |
| `reset` | resets the terminal |
| `resize` | ioctls the tty window size |
| `rmmod` | unloads kernel modules |
| `route` | configures host routes |
| `rtcwake` | arms the host RTC alarm |
| `run-init` | init/loader path, would re-exec init |
| `run-parts` | runs host scripts |
| `runlevel` | reports host init state |
| `runsv` | runs the service supervisor |
| `runsvdir` | runs the service supervisor |
| `rx` | receives over a serial port |
| `script` | needs a tty and writes a typescript |
| `setconsole` | changes the console device |
| `setfont` | loads a console font |
| `setkeycodes` | writes the console keymap |
| `setlogcons` | changes the console log level |
| `setserial` | configures a serial port |
| `showkey` | interactive keyboard reader |
| `slattach` | attaches a network line discipline |
| `ssl_client` | speaks TLS over the network |
| `start-stop-daemon` | starts/stops host daemons |
| `stty` | changes tty line settings |
| `su` | switches users |
| `sulogin` | opens an interactive superuser login |
| `sv` | controls the service supervisor |
| `svc` | controls the service supervisor |
| `svlogd` | runs the service logger |
| `swapoff` | disables real swap |
| `swapon` | enables real swap |
| `switch_root` | changes the process root |
| `sysctl` | reads/writes kernel parameters |
| `syslogd` | runs the host syslog daemon |
| `tc` | configures host traffic control |
| `tcpsvd` | listens on the network |
| `telnet` | opens a network tty |
| `telnetd` | listens on the network |
| `tftp` | transfers over the network |
| `tftpd` | listens on the network |
| `time` | reports wall-clock time (environment-specific) |
| `top` | interactive process monitor (needs a tty) |
| `traceroute` | probes the network |
| `traceroute6` | probes the network |
| `tty` | reports the host tty name |
| `ttysize` | reports the tty size |
| `tunctl` | creates host tun devices |
| `ubiattach` | attaches real UBI devices |
| `ubidetach` | detaches real UBI devices |
| `ubimkvol` | creates real UBI volumes |
| `ubirename` | renames real UBI volumes |
| `ubirmvol` | removes real UBI volumes |
| `ubirsvol` | resizes real UBI volumes |
| `ubiupdatevol` | writes real UBI volumes |
| `udhcpc` | runs the DHCP client on the network |
| `udhcpd` | runs the DHCP server on the network |
| `uevent` | reads the kernel uevent socket |
| `umount` | unmounts filesystems |
| `unshare` | creates host namespaces |
| `uptime` | reports wall-clock uptime (environment-specific) |
| `vconfig` | configures host VLANs |
| `vi` | interactive editor (needs a tty) |
| `vlock` | locks the console |
| `watch` | re-runs a command on a tty forever |
| `watchdog` | drives the hardware watchdog |
| `wget` | transfers over the network |
| `who` | reads the host utmp |
| `whois` | queries the network |
| `zcip` | configures a network address |

## 7. 运行

独立执行（本仓库已带 harness 时可换成下一节的两行接线）：

```
node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc \
  --out build/parity/guest.wasm --firmware build/parity/guest.c6img.gz   # 构建一次
node tools/parity/all-applets.mjs --backend ir \
  --guest build/parity/guest.wasm --firmware build/parity/guest.c6img.gz
```

`build/` 是 gitignore 的，所以产物带 provenance stamp
（`guest.wasm.stamp.json`，见 §9.1）：不给 `--guest` 时 `all-applets.mjs`
每次运行前拿**当前** x64lang 和 stamp 比，不一致就重跑上面那条构建命令
（`--no-build` 改成报错并打印该命令）。换 x64lang 之后不重建，跑出来的是
另一个程序的结果。

选项：`--jobs N`（默认 4）、`--timeout-ms N`（默认 20000，超时记
`FAILED-TIMEOUT`，是失败不是跳过）、`--filter RE`、`--json FILE`、
`--dry-run`、`--list`、`--repro`（打印单个 applet 两侧完整输出）。

harness 接线（`tools/x64lang-parity.mjs` 里两行，见
`tools/parity/HARNESS.md`）：

```js
import { handleAllApplets } from './parity/harness-dispatch.mjs';
if (await handleAllApplets(process.argv.slice(2))) return;   // 放在 main() 最前面
// 然后：node tools/x64lang-parity.mjs suite --all-applets --backend ir
```

退出码：0 = 全部逐字节一致且排除都有理由；1 = 任何 mismatch /
`FAILED-TIMEOUT` / 无理由排除；2 = 用法或环境错误（缺 guest/docker）。

汇总行固定为：

```
applets 405, cases 405, byte-identical N, mismatched M, excluded K (reasons: ...)
```

`--backend direct` 跑默认后端（§9）。失败不只计数：每条 MISMATCH 先用
`classifyFailure()` 归到根因（emitter 的 `bad guest address`/`guest trap`
诊断优先于退出码，其次 `host-enosys`/`exit-code`/`behaviour`/`harness`），
汇总行打印

```
[all-applets] cause <根因>: N — c× <地址或 reason>, ...
```

`--json` 的 `causes` 字段带同样的分组和每个 applet 的名字，所以一份 JSON
就能排出 x64lang 的修复顺序。

## 8. 已知差异（真实运行记录）

2026-12-06 在本机跑 `--backend ir`（`jobs=4`、超时 20 s）：

```
applets 405, cases 405, byte-identical 375, mismatched 29, FAILED-TIMEOUT 1, excluded 186
```

证据：`build/parity/results-ir.json`（`--json`）。用的 wasm guest 是
`/tmp/fxb/out/guest.wasm`（sha256 `25460b5a…a166d`，2026-12-06 14:21
构建，46 364 231 B，`/bin/busybox` lift 自 `busybox:1.36.1-uclibc`
`sha256:7dbefae33a21…`，firmware `guest.c6img.gz` sha256 `20a40f9f…1361`）。
这是本机现成的全 405 applet guest；用当前 x64lang 重新构建 harness 时
数字可能变化，但下面每条都是可复现的真实差异（未在本次任务里修
x64lang/runtime）。

### 8.1 x64lang lift 后 guest trap（12 条）

`rc 132`，guest 控制台输出 `x64lang: guest trap at 0x… reason …`。
最小复现就是 `argv` 本身（`--repro --filter '^<applet>$'`）：

| applet | argv | trap |
|---|---|---|
| `awk` | `awk -f /fixture/tiny.awk /fixture/nums.txt` | `0x49b265` reason 8 (guest return address mismatch) |
| `bc` | `bc`（stdin `2+3\n`） | `0x40e3d7` reason 8 |
| `dc` | `dc`（stdin `2 3 + p\n`） | `0x40c3df` reason 8 |
| `dd` | `sh -c 'dd if=/fixture/bin.dat of=/tmp/d bs=4 count=2 2>/dev/null && cat /tmp/d'` | `0x4d76c6` reason 1 (fell off the end of a lifted function) |
| `find` | `find /fixture -maxdepth 1 -name a.txt` | `0x4a6697` reason 8 |
| `hush` | `hush -c 'echo hush-$((2*3))'` | `0x460826` reason 8 |
| `md5sum` | `md5sum /fixture/a.txt` | `0x4ac5bb` reason 4 (unknown control-flow target) |
| `od` | `od -An -tx1`（stdin） | `0x48fb86` reason 4 |
| `seq` | `seq 1 5` | `0x4d76c6` reason 1 |
| `sort` | `sort /fixture/unsorted.txt` | `0x492419` reason 8 |
| `stat` | `stat -c '%n %s %a %Y' /fixture/a.txt` | `0x49300e` reason 8 |
| `tar` | `tar tf /fixture/fixture.tar` | `0x4889a0` reason 4 |

### 8.2 c6os syscall/ABI 缺口（ENOSYS / I-O error，14 条）

guest 侧报 `Function not implemented`（`-ENOSYS`）或 I/O 错误，原生侧正常：

| applet | 差异（native → wasm） | 缺的 syscall |
|---|---|---|
| `chgrp` | `0` → `chgrp: /tmp/g: Function not implemented` | `chown(2)` 族 |
| `chown` | `0:0` → `chown: /tmp/o: Function not implemented` | `chown(2)` |
| `fsync` | `ok` → `fsync: /tmp/f: Function not implemented` | `fsync(2)` |
| `link` | `2`（hardlink 数） → `link: … Function not implemented` | `link(2)` |
| `ln` | `/fixture/a.txt` → rc 1（无输出） | `symlink(2)`/`readlink(2)` |
| `readlink` | `a.txt` → rc 1（无输出） | `readlink(2)` |
| `realpath` | `/fixture/a.txt` → `realpath: … Function not implemented` | `readlink(2)`/`stat` |
| `mkfifo` | `fifo` → `mkfifo: /tmp/p: Function not implemented` | `mknod(2)` |
| `nice` | 空 → `nice: setpriority(4): Function not implemented` | `setpriority(2)` |
| `linux32` | `i686` → `linux32: personality(0x8): Function not implemented` | `personality(2)` |
| `rmdir` | `gone` → `rmdir: '/tmp/d2': Function not implemented` | `rmdir(2)`/`unlinkat` |
| `touch` | `ok` → `touch: /tmp/t`（rc 1） | `utimensat(2)` |
| `uniq` | `aaa/bbb/ccc` → `uniq: /fixture/dup.txt: I/O error` | 读/`lseek` 路径 |
| `zcat` | `alpha/beta` → `zcat: read error: Resource temporarily unavailable` | 读路径 `-EAGAIN` |

`ls -l /fixture`（首个差异 @549）是同一组缺口的组合：符号链接行变成
`ls: /fixture/link: cannot read link: Function not implemented`，
hardlink 的 link count guest 报 1（原生 2），另有 `total N` 块记账差
（已用 `total-line` 规范化）。属实时差异，不隐藏。

### 8.3 runtime 语义差异（3 条）

| applet | 差异 | 最小复现 |
|---|---|---|
| `uname` | `uname -s` native `Linux\n`，guest 输出空行（sysname 没填） | `busybox uname -s` |
| `yes` | native `y\ny\n`；guest 先向 stderr 打 `yes: Resource temporarily unavailable` 再输出两行 | `sh -c 'yes \| head -n 2'` |
| `mktemp` | **FAILED-TIMEOUT**（20 s）：`sh -c 'f=$(mktemp); test -f "$f" && echo ok'` 在命令替换里挂死；直接 `mktemp` 正常（`/tmp/tmp.PgVLpj`） | `sh -c 'f=$(mktemp); echo got-$f'` |

这 30 条全部计入 `mismatched`/`FAILED-TIMEOUT`，不规范化、不跳过；
剩余 375 条为逐字节一致（`byte-identical 375`）。

## 9. direct 后端基线（2026-12-06）

默认后端（`--backend direct`，x64lang `--soft-mmu --lift-all`）的第一份全量
基线，提交 `c247a63`，本机 `jobs=8`、超时 20 s：

```
applets 405, cases 405, byte-identical 27, mismatched 378, excluded 186
```

guest 用 `build/parity/guest.wasm`（`--argv busybox`，39 514 956 B）与
`build/parity/guest.c6img.gz`；**一个 guest 跑完 405 条**——一次 direct 模块
只烘一个 argv，adapter 用 `__w_win_table` 找回 scratch 行与栈行，按运行时
argv/envp 重建 emitter 那张 `[argc][argv][envp][auxv]` 镜像
（`directProcessImage`/`parseDirectBakedImage`）。`tools/x64lang-parity.test.mjs`
用真实 guest 反向验证：重建出的指针块与字符串逐字节等于 emitter 烘进去的
镜像；不是按 applet 打的补丁。

规范化策略见 §5（这次测量时只有 `total-line`；`df-table`/`free-table`/`du-size` 是后来为 §3.1 的 flag-bearing 用例登记的），不按 applet 加规范器，不比较
"大致相同"。27 条绿里带 stdin 的 5 条（`dos2unix`/`more`/`rev`/`tee`/`tr`）、
非零退出码（`false`=1）、envp 重写（`printenv` 30 B）与文件读
（`cat`/`tac`/`tail`/`fold`/`paste`）都对，说明窗口翻译、stdin、退出码映射
本身是对的。

378 条失败按根因分组（`--json` 的 `causes`，每个 applet 都在里面）：

| 根因 | 条数 | 说明 |
|---|---|---|
| `bad guest address 0x7fffff00fff8 w0x8` | 303 | 全是 usage/help 文本路径（语料里就是 `<applet> --help`）：在栈行底边 `0x7fffff010000`（WSoft 栈行基址）往下 8 B 取 8 B，即 rsp 落在基址本身。把 `--argv ar` 直接烘进 guest 并关掉 adapter 的镜像重写，同样的 trap → emitter 侧，已登记 A11 |
| `bad guest address 0x5c w0x4`（%fs/TLS） | 29 | `printf`/`seq`/`expr`/`bc`/`od`/`md5sum`… 读 `%fs:0x5c` 的 TLS 变量，但 guest 从不 `arch_prctl(ARCH_SET_FS)`（TLS 窗口 64 B 全 0）；下一个前沿，已登记 B7 |
| `guest trap … reason 2` | 22 | `0x4035c2` 除法错误（A2）：`id`/`cp`/`mv`/`chmod`/`sh`… |
| `guest trap … reason 4` | 8 | `0x40280e`（7 条：`cksum`/`cmp`/`date`/`head`/`nl`/`uniq`/`wc`）、`0x4af8a6`（`dc`） |
| `bad guest address 0x0 / 0x8 / 0x10` | 13 | NULL 附近或结构字段：`grep`/`sed`（0x0 w4）、`gzip`/`xargs`/`nice`…（0x0 w1）、`find`/`ls`（0x8 w8）、`xxd`（0x10 w8） |
| host 栈耗尽 | 1 | `awk` 的 lifted 递归不返回（`RangeError`） |
| 同 rc 不同字节 | 2 | `comm` 多一个 `\t`、`unix2dos` 少 `\r`；控制字符本身经 adapter 原样到达（`echo -e 'a\rb\tc'` 逐字节正确），所以也是 emitter 侧 |

这 378 条一条都不规范化、不跳过；27 条全绿之前 `--backend direct` 不能作为
405/405 的验收。宿主侧这一轮修的是：运行时 argv/envp 重建（因此不必为 405
条各构建一次）、`stats().traps` 采集并按根因分组（`--json` 的 `causes`）、
`--wasm-only`/`--native-only` 真正只跑一侧、`DIRECT_PRETRANSLATED` 与
emitter 的 `WM_SYS_PTR` 表逐项比对（有 x64lang 源码时自动对表）。

### 9.1 那份 303 条不是 emitter 的锅：guest 是**旧 lift**

上面 303 条 `bad guest address 0x7fffff00fff8` 后来查明是**产物陈旧**，不是
direct 后端还在犯的错：`build/parity/guest.wasm` 是 gitignore 的构建产物，
它由**旧的 x64lang** lift 出来（早于 x64lang `54747b8`「guest 间接跳转经
funcref 表分发」）。用同一个 ELF、同一个 `--argv`、同一个 adapter 重新 lift
一次，405 条里 **27 → 366** 逐字节一致，303 条全部消失，剩下 39 条是另外几
个已登记的缺口（`reason 4` 的 30 条、host `-ENOSYS` 5 条、坏地址 2 条、同 rc
不同字节 2 条）。差异可以量化：新旧产物只差 685 B，正好是 survey 报的
`cfgs_indirect=180` 个间接跳转点各多几条指令。

接着把 direct 模块的 `clone`/`fork`/`vfork`/`execve`/`wait4` 接进 adapter 的
X4d 进程桥（direct 只导入 `linux.syscall`，这些号原先落到通用 switch 上返回
`-ENOSYS`，`sh -c 'cp a b && cat b'` 直接死在 "can't fork"），语料升到
**384/405**：5 条 `-ENOSYS`、坏地址 2 条、行为差异 2 条都消失，`seq` 的浮点
用例也随 x87 修复转绿。剩下 **21 条全部是 `reason 4`**，且都是同一个机制：
`setjmp`/`longjmp` 的目标是**另一个函数内部的 block**（11 条 `0x4582e0`、7 条
`0x40280e`、2 条 `0x4af8a6`、1 条 `0x49b4b0`），即 x64lang 侧 pending-pc /
interior-block 重入（gap register B5），宿主侧没有剩余工作。

所以 `build/parity/guest.wasm` 现在带一张 provenance stamp
（`guest.wasm.stamp.json`：x64lang 的 sha256 + 版本、产物的 sha256、backend
与烘入的 argv），`tools/x64-docker-guest.mjs` 写它，
`tools/parity/all-applets.mjs` 在跑之前比对**当前** x64lang 的 stamp：不一致
就按 §7 的命令重建（`--no-build` 则直接报错并打印那条命令）。一个 direct
guest 就是编译器的输出，换一版 x64lang 就是另一个程序——把旧产物当成
emitter 缺陷来记账，代价是 303 条假失败。

### 9.2 2026-12-07：405/405，最后 3 条都在宿主侧

命令同 §7，`--backend direct --jobs 8`，本机 x64lang 见 §9：

```
applets 405, cases 405, byte-identical 405, mismatched 0, excluded 186
```

改之前同一条命令是 `byte-identical 402, mismatched 3`，`--json` 的
`causes` 是 `behaviour 2`（同 rc、字节不同）+ `harness 1`（没有 wasm 结果）。
三条都不是 emitter 的问题，也没有加规范化、没有按 applet 打补丁：

| applet | 改之前（native → wasm） | 根因 | 修在哪 |
|---|---|---|---|
| `bc`（stdin `2+3\n`） | `5\n` → `bc 1.36.1\nAdapted from https://github.com/gavinhoward/bc\nOriginal code (c) 2018 Gavin D. Howard and contributors\n2+3\n5\n`（2 B → 119 B，首个差异 @0） | guest 的 fd 0 是**控制台**，`isatty(0)` 为真，busybox bc 于是打 banner 并回显脚本；原生侧 stdin 是 `docker run -i` 的管道 | `createRuntime({ stdin })`：adapter 用内核 `pipe2`+`dup2` 把一条**真管道**装到初始进程的 fd 0（§4） |
| `dc`（stdin `2 3 + p\n`） | `5\n` → `2 3 + p\n5\n`（2 B → 10 B，首个差异 @0） | 同上（dc 没有 banner，但同样回显输入） | 同上 |
| `nohup`（`sh -c 'nohup echo nohup-ok > /tmp/n && cat /tmp/n'`） | `nohup-ok\n`（rc 0） → 无输出、rc `null`，trap `Assignment to constant variable.` | `_hostWait4` 里 `const child` 被 `child = child.replacedBy` 重新赋值：fork 出来又 execve 过、需要不止一次 step 的子进程一定踩到；宿主把 TypeError 记成 `host-fault` + SIGSEGV，guest 直接死掉，父进程拿不到子进程状态 | `_hostWait4`：`let child`（真赋值，不是 try/catch） |

证据（bc/dc 不是"看起来像"终端，而是**就是**终端行为）：把同一个镜像挂到
容器 tty 上跑一遍（`script -qec 'docker run --rm -it … bc'`，输入 `2+3\n`），
bc 打 banner、把脚本回显一遍、再打 `5`，正是改之前 wasm 侧那 119 B 的内容
（容器 tty 的 ONLCR 把 `\n` 写成 `\r\n`；`script` 自己还会把输入回显一遍，
那属于外层 pty，不是 guest 输出）；dc 同样回显 `2 3 + p` 再打 `5`。用 `-i`
（管道）跑只有 `5\n`。改完之后 wasm 侧也是 `5\n`，两侧
`sh -c 'test -t 0 && echo stdin-tty || echo stdin-pipe'` 都打 `stdin-pipe`
（stdout 仍是控制台，`test -t 1` 两侧不同：语料里没有依赖它的 case，
`TERM=dumb` 也关掉了颜色）。

`nohup` 的 TypeError 栈（`--wasm-case` + 打印 `_noteHostFault` 的 `err.stack`）：

```
TypeError: Assignment to constant variable.
    at Runtime._hostWait4 (web/x64-alpine/web/adapter.mjs)
    at sysWait4Direct (web/x64-alpine/web/adapter.mjs)
    at dispatchInner (web/x64-alpine/web/adapter.mjs)
```

这三条都在 `web/x64-alpine/web/adapter.mjs`（+ harness 传 `stdin`），
x64lang 侧一行没改；改完 405 条一条不规范化、不跳过。

管道不是一次性的（语料里的 stdin 都很小，这里单独验一下大输入）：12600 B
（> 内核 `WASM_PIPE_SIZE` 4 KiB）喂给 `sh -c 'wc -c; md5sum'`，两侧输出都是
`12600\nd41d8cd98f00b204e9800998ecf8427e  -\n`，`cmp` 逐字节相同——adapter
在 guest 每次 `read`/`poll` 时续写，写完整份再关写端。

### 9.3 2026-12-09：`test -t` 的真相是宿主在撒谎，不是 lift 常量

用户报的：`/2` 容器里 `sh -c 'test -t 1; echo C=$?' > /tmp/t1` 打 `C=0`
（`docker run --rm alpine:3.22-uya` 是 `1`），`ls / > file` 按终端宽度排成
多列。上一版 `tests/check-pipe-not-pty-node.mjs` 的注释把它记成「lift 期常量：
guest 一个 TCGETS 都不发」——**这条结论是错的**，错在只找了 TCGETS：

- musl 的 `isatty` 用的不是 TCGETS，而是 **TIOCGWINSZ**。反汇编
  `lib/ld-musl-x86_64.so.1` 的 `isatty+0x6a1cf`：
  `b8 10 00 00 00 mov $0x10,%eax`（SYS_ioctl）、
  `be 13 54 00 00 mov $0x5413,%esi`（TIOCGWINSZ）、`0f 05 syscall`、
  末尾 `83 c0 01 add $0x1,%eax`（返回 `!rc`）。所以搜 TCGETS 当然一条也没有，
  guest 其实每次都发了探测（adapter 的 `sysIoctl` 日志：
  `[ioctl] fd=1 req=0x5413`）。
- 撒谎的是宿主：`adapter.mjs` 的 winsize 兜底在**问 fd 表之前**就对任何描述符
  回一份合成几何，`abi/wasm-linux/wasm_syscall.c6` 的 TIOCGWINSZ 同样「对文件 /
  socket / 管道也照样回答」（注释给的理由是"早期 BusyBox 的 isatty 探测靠它"，
  实测方向反了）。

两边都改：adapter 先在内核问 TCGETS（只有 OBJ_TTY/OBJ_STDIN 成功），失败就原样
把 `-ENOTTY`/`-EBADF` 交回去；内核 TIOCGWINSZ/TIOCSWINSZ 对非终端对象一律
`-ENOTTY`（`make build/wasm-load/c6os.wasm` 重建，工具链可复现：改前一字节不差
地重编出 556,732 B / `a6f943da…`）。新增 `tests/check-isatty-node.mjs` 钉住：
报告里那段脚本的 transcript 与 `docker run -t` 逐字节相同（`A=0 B=0 C=0 D=1
E=1 F=1 G=1` 加单列 `ls`），0/1/2 上 `isatty` 为真、普通文件与 `/dev/null`
上 `ioctl` 为 `-ENOTTY`、已关闭 fd 上 `-EBADF`，内核 ABI 直接调用同样答案。
lifter 一行没改（guest 侧本来就忠实：同一个 guest 在宿主改对之后立刻给出
`C=1`）。`tty`（D 行）仍是 `not a tty`/rc 1：它走 `ttyname(0)`，而这个 guest
没有 `/proc/self/fd`，readlink 直接 ENOENT——procfs 的缺口，与本条无关。

## 10. 文件

- `tools/parity/gen-applets.mjs` — 生成器（`--refresh` 重新枚举/探测，
  `--check` 做逐字节漂移检查）
- `tools/parity/applets.json` — 405 条语料（提交）
- `tools/parity/applets.list` / `probe.json` — 枚举与 help 探测缓存（提交，
  让默认生成和测试无需 docker）
- `tools/parity/tree/`、`tree.json`、`stdin/` — fixture 树与清单
- `tools/parity/all-applets.mjs` — 执行器（编号、并行、超时、汇总）
- `tools/parity/harness-dispatch.mjs` — harness 两行接线
- `tools/x64lang-parity-applets.test.mjs` — schema/计数/幂等/`--list`/dry-run 测试

## 11. 通用 harness：`tools/x64lang-parity.mjs`

除上面的 405 applet 语料外，还有一个面向任意 ELF/镜像的对比工具，作为
`docs/x64lang-backend-default.md` §6 的验收器。它把同一个程序在原生 x86-64
和 wasm guest 里各跑一次，逐字节比较 stdout、stderr、退出码——没有容差、
不裁剪、"差不多"即失败；不一致时打印首个差异偏移和两侧各 32 字节。

三种调用：

```
node tools/x64lang-parity.mjs run --elf ./a.out [--args a b ...]
node tools/x64lang-parity.mjs run --image busybox:1.36.1-uclibc --cmd "busybox echo hello"
node tools/x64lang-parity.mjs suite --corpus tools/parity/corpus.json [--filter elf-] [--jobs 2]
```

关键语义：

- guest 侧走页面同一条链路（x64lang → wasm-ld → adapter `tty`/console），
  比较的是 adapter 真正收到的、带 fd 标记的字节，所以"内容对、流错"也算失败；
- 原生侧先在宿主直接执行，宿主拒绝时才回退 `docker run --rm`，并打印实际用的
  路径；
- 两侧环境与 stdin 完全相同：`PATH`/`ENV` 固定，fixture/ELF 用例还核对 guest
  自己的 environ 与声明一致，不一致报 `ENV_DRIFT`；
- `corpus.json`（version 1）每条有 `fixture|elf|image` 之一、完整 `argv`（含
  `argv[0]`）、可选 `stdin/env/cwd/cflags`、`compare`（`stdout/stderr/rc` 的
  子集）与 `skip` 理由；
- 规范化只允许 `time`/`pid`/`duration` 三种，且必须写理由并按 §5 审批；
  裸字符串、未知 kind、过短理由、未知键一律拒绝，绿跑会打印实际放宽了什么；
- `run` 只在 PASS 时返回 0；`suite` 打印每条一行并以 `N/M byte-identical`
  收尾；`--filter` 无匹配是用法错误（退出 2），避免拼错看起来像通过；
- 构建按内容缓存在 `~/.cache/x64lang-parity`（`fixtures/`、`guests/`），
  guest 以 ELF 字节/镜像 id + backend + `--opt` 为键。

它的 fixture 语料在 `tools/parity/corpus.json` + `tools/parity/fixtures/`
（hello/alu/x87/sse/string/fileread/errpath/failexit，测试时 `gcc -static`
编译，不提交二进制），镜像用例覆盖 §6.2 的 busybox 子集；`tools/x64lang-parity.test.mjs`
的 21 条测试覆盖 schema、首个差异/hexdump、规范化拒绝、CLI 与 hermetic 用例，
并已注册进 `tools/ci/run-node-suites.mjs`（镜像腿用
`X64LANG_PARITY_NO_IMAGE=1` 做成 opt-in，冷编译一次约 20 分钟）。

进度（2026-12-06）：405 applet 语料从 375 提升到 **393/405**（syscall/ABI
一类已修，18/18 目标 applet 转绿、零回归）；剩余 12 条是 x64lang lift 的
reason 1/4/8 trap，属 `docs/x64lang-gap-register.md` 的 A/B 类，仍为红。

direct 后端（默认）的另一条基线见 §9：2026-12-06 首测 **27/405**（378 条
全部落在 x64lang 的 lift/运行时缺口上，按根因登记进
`docs/x64lang-gap-register.md` 的 A11/B7），同日换成当前 x64lang 重新 lift
后 366 → 384；2026-12-07 的当前数字是 **405/405**（`--backend direct
--jobs 8`，`byte-identical 405, mismatched 0`），最后 3 条（`bc`/`dc` 的
stdin 管道、`nohup` 的 wait4）是宿主侧修复，见 §9.2。

### 11.1 每条 case 的后端能力（2026-12-07 实测）

`corpus.json` 里的 `backends` / `backendsReason` 是**实测出来的能力声明**，
不是历史备注：换一版 x64lang 就要重跑一遍。2026-12-07 用 x64lang `cdabf9a`
（`build/x64lang`）把每条 case 逐个放到 `--backend=direct` 上跑：

| case | 输入 | direct | IR | 语料声明 |
|---|---|---|---|---|
| `elf-hello`、`elf-streams` | `-nostdlib -no-pie` | PASS 逐字节一致 | PASS | 两侧都跑（不写 `backends`） |
| `elf-alu`、`elf-sse`、`elf-string`、`elf-fileread`、`elf-failexit`、`elf-err-args`、`elf-err-missing-file` | `gcc -static`（静态 glibc） | **BUILD 失败**：`jump target is neither a block of this function nor a lifted function` | PASS | `backends: ["ir"]`（7 条） |
| `elf-x87` | 同上 | **BUILD 失败**（同上） | **FAIL**：`guest trap at 0x4016d5 reason 3`（`de f9` `fdivrp %st,%st(1)`，既有 B1 x87 缺口） | `backends: ["ir"]`（1 条；两侧都红，声明只记录它允许在哪跑） |

`elf-x87` 在 IR 上红是**既有**缺口（`docs/x64lang-gap-register.md` B1 的
`de` `fsubr/fdivr` 一项），不是本次改动引入的：这里如实记录，不藏，也不在本轮修。

direct 的失败发生在**构建期**，所以没有 guest、没有 trap 地址、也没有 syscall
可报：`--survey` 对这 7 个 ELF 都报 `refused=99`（plan 里的函数总数随 fixture
而异：alu/x87/sse 818、string 821、failexit 819、errpath 825、fileread 869），
第一条拒绝都是 `incssp`（`f3 48 0f ae ea`，地址随 fixture 而异：`0x46e8d5`
alu / `0x46e855` x87 与 sse / `0x46ebd5` string / `0x4752c5` fileread /
`0x46ea65` failexit / `0x46eb45` errpath）。这不是 fixture 的问题：一行
`puts("hi")` 的静态 glibc 程序同样在 direct 上构建失败，同一条报错。

`xgetbv`（`0f 01 d0`）**不再是理由**：x64lang `500e4bc` 已建模它
（`XCR0 = 0x3`，`ECX != 0` 报 reason 5，见 x64lang `docs/semantics.md` §2.10），
静态 glibc 的 IFUNC 解析器因此在模型上确定地选 SSE 路径。实测：x64lang 自己的
`tests/fixtures/xgetbv.c` 用
`gcc -nostdlib -static -no-pie -O1 -fcf-protection=none` 编出来后，经本 harness
`run --elf <elf> --backend=direct` 得到 `PASS byte-identical (stdout, stderr, rc)`
（20 B stdout，native 与 wasm 都是 rc=0）。所以那 8 条的 `backendsReason`
已从「direct 不 lift xgetbv」改成上面这条**当前**的构建期阻塞；语料里不再留
任何一条与实测相反的能力断言。

复现（每条 case 一行，`--filter` 与 `--json` 同样可用）：

```
X64LANG_BIN=<x64lang> node tools/x64lang-parity.mjs run --elf <static-elf> --backend=direct
x64lang <static-elf> --backend=direct --survey          # refused=/refusal_first=
```

在**带声明**的语料上跑 `suite --backend direct` 时，这 8 条以行尾
`[ir: <理由>]` 的形式把声明打出来，并汇总成
`(8 case(s) ran on a declared backend; see the bracketed reason)`；
单条 `run` 打印的是 `backend  ir (declared: <理由>)`。声明是可见的，
不是静默回退（2026-12-07 实测：这条命令给出 9/10，唯一的红是上面
`elf-x87` 的 IR trap）。
