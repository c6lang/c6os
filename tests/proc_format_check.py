#!/usr/bin/env python3
"""G5：按 Linux 的真实格式逐字段校验客户机 dump 出来的 /proc 文本。

用法：python3 tests/proc_format_check.py <serial-log>

客户机脚本（tests/t_iso_alpine.c6 的 C6OS_ALPINE_PROCFMT 分支）把每个文件
夹在 @@PROC-<NAME>-BEGIN@@ / @@PROC-<NAME>-END@@ 之间；这里按段解析。

断言口径来自 Linux 5.15/6.x 的 fs/proc：
  maps    : "%08lx-%08lx %4s %08lx %02x:%02x %lu %s\\n"（每行必须换行结尾）
  status  : 字段名 + ":" + 空白 + 值；Vm* 是 "N kB"，信号/能力是 16 位十六进制
  stat    : pid (comm) 之后 50 个字段（共 52）
  cpuinfo : 每个 processor 一段，字段 "key\\t: value"，段间空行
  task/   : 目录项是十进制 tid；<tid>/{comm,stat,status} 可读
  fd/     : 目录项是十进制 fd；readlink 有目标（pipe:[N] / socket:[N] / 路径）
  auxv    : (type,value) 对，AT_NULL(0,0) 结尾，含 AT_PAGESZ=4096
"""

import re
import sys

FAILS = []


def fail(msg):
    FAILS.append(msg)
    print("FAIL: %s" % msg)


def ok(name):
    print("ok: %s" % name)


# 串口是控制台 + 日志共用的通道：内核的调试行（[kpf] 页错误修复、[preempt]
# 调度统计、[lx] 退出信息）会插进 cat 的输出里；ls 在 tty 上还会带 ANSI
# 颜色。这两者都不是 /proc 文件的内容——真实程序读文件时看不到它们，
# 所以解析前先剥掉，避免把"串口噪声"误判成"格式错误"。
KLOG_RE = re.compile(r"^\[(?:kpf|preempt|lx)\][^\n]*\n?", re.M)
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def clean(body):
    return KLOG_RE.sub("", ANSI_RE.sub("", body))


def body_of(text, name):
    b = "@@PROC-%s-BEGIN@@" % name
    e = "@@PROC-%s-END@@" % name
    i = text.find(b)
    if i < 0:
        fail("%s: 缺 begin 标记（内核没有输出该文件，guest 命令失败）" % name)
        return None
    i += len(b)
    j = text.find(e, i)
    if j < 0:
        fail("%s: 缺 end 标记（guest 中途停了？）" % name)
        return None
    body = text[i:j]
    # echo 在标记后打了一个换行；cat/od 的正文从下一行开始。
    if body.startswith("\n"):
        body = body[1:]
    return clean(body)


# ---------------------------------------------------------------- maps -----

MAP_RE = re.compile(
    r"^(?P<start>[0-9a-f]{8,16})-(?P<end>[0-9a-f]{8,16}) "
    r"(?P<perms>[r-][w-][x-][ps]) "
    r"(?P<off>[0-9a-f]+) "
    r"(?P<maj>[0-9a-f]{2}):(?P<min>[0-9a-f]{2}) "
    r"(?P<ino>[0-9]+)"
    # 真实 Linux 的格式串是 "%08lx-%08lx %4s %08lx %02x:%02x %lu %s\n"：
    # 匿名映射没有路径但 inode 后面那个空格照打，行尾就是 "0 \n"。
    r"(?: +(?P<path>\S.*))? *$"
)


def check_maps(text):
    body = body_of(text, "MAPS")
    if body is None:
        return
    if not body:
        fail("maps: 空文件")
        return
    if not body.endswith("\n"):
        fail("maps: 最后一行没有终止换行（Cat 会一直等不到 EOF 行）")
    lines = body.split("\n")
    if lines and lines[-1] == "":
        lines = lines[:-1]
    if not lines:
        fail("maps: 没有任何映射行")
        return
    prev_end = 0
    have_exec = False
    for n, line in enumerate(lines, 1):
        m = MAP_RE.match(line)
        if m is None:
            fail("maps 第 %d 行格式不对（期望 "
                 "'%%08lx-%%08lx %%4s %%08lx %%02x:%%02x %%lu %%s'）：%r"
                 % (n, line[:160]))
            continue
        s = int(m.group("start"), 16)
        e = int(m.group("end"), 16)
        off = int(m.group("off"), 16)
        ino = int(m.group("ino"))
        if e <= s:
            fail("maps 第 %d 行 end<=start（%x-%x）" % (n, s, e))
        if s < prev_end:
            fail("maps 第 %d 行与前一行重叠/乱序（%x < 上一行 end %x）"
                 % (n, s, prev_end))
        prev_end = max(prev_end, e)
        if off % 4096 != 0:
            fail("maps 第 %d 行 offset 不是页对齐（%#x）：%r" % (n, off, line))
        if ino == 0 and m.group("path") and not m.group("path").startswith("["):
            # 有真实路径的映射，inode 不该是 0
            fail("maps 第 %d 行有路径但 inode=0：%r" % (n, line))
        if m.group("perms")[2] == "x":
            have_exec = True
    if not have_exec:
        fail("maps: 没有任何可执行映射（缺少进程代码段，Chrome 找不到模块）")
    ok("maps（%d 行，格式/顺序/offset/inode）" % len(lines))


# -------------------------------------------------------------- status -----

STATUS_REQ = [
    "Name", "State", "Tgid", "Pid", "PPid", "Uid", "Gid",
    "VmSize", "VmRSS", "VmData", "VmStk", "VmExe", "VmLib",
    "Threads", "SigQ", "SigPnd", "ShdPnd", "SigBlk", "SigIgn", "SigCgt",
    "CapEff", "NoNewPrivs", "Seccomp",
]

HEX64 = re.compile(r"^[0-9a-f]{16}$")
DEC = re.compile(r"^\d+$")
VMKB = re.compile(r"^\d+ kB$")


def parse_status(body):
    d = {}
    for line in body.split("\n"):
        if not line:
            continue
        if ":" not in line:
            fail("status: 行里没有冒号：%r" % line)
            continue
        k, v = line.split(":", 1)
        d[k.strip()] = v.strip()
    return d


def check_status(text):
    body = body_of(text, "STATUS")
    if body is None:
        return
    d = parse_status(body)
    for k in STATUS_REQ:
        if k not in d:
            fail("status: 缺字段 %s:" % k)
    if "Name" in d and not d["Name"]:
        fail("status: Name 为空")
    if "State" in d and not re.match(r"^[RSDZTtWXKI]( \(|$)", d["State"]):
        fail("status: State 不是 'S (sleeping)' 这类格式：%r" % d["State"])
    for k in ("Tgid", "Pid", "PPid", "Threads"):
        if k in d and not DEC.match(d[k]):
            fail("status: %s 不是十进制：%r" % (k, d[k]))
    if "Threads" in d and DEC.match(d["Threads"]) and int(d["Threads"]) < 1:
        fail("status: Threads < 1")
    if d.get("Tgid") != d.get("Pid"):
        fail("status: 单线程进程的 Tgid(%r) 应等于 Pid(%r)"
             % (d.get("Tgid"), d.get("Pid")))
    for k in ("VmSize", "VmRSS", "VmData", "VmStk", "VmExe", "VmLib"):
        if k in d and not VMKB.match(d[k]):
            fail("status: %s 不是 'N kB'：%r" % (k, d[k]))
    if "SigQ" in d and not re.match(r"^\d+/\d+$", d["SigQ"]):
        fail("status: SigQ 不是 'N/M'：%r" % d["SigQ"])
    for k in ("SigPnd", "ShdPnd", "SigBlk", "SigIgn", "SigCgt", "CapEff"):
        if k in d and not HEX64.match(d[k]):
            fail("status: %s 不是 16 位十六进制：%r" % (k, d[k]))
    if "NoNewPrivs" in d and d["NoNewPrivs"] not in ("0", "1"):
        fail("status: NoNewPrivs 只能是 0/1：%r" % d["NoNewPrivs"])
    if "Seccomp" in d and d["Seccomp"] not in ("0", "1", "2"):
        fail("status: Seccomp 只能是 0/1/2：%r" % d["Seccomp"])
    for k in ("Uid", "Gid"):
        if k in d and not re.match(r"^\d+\t\d+\t\d+\t\d+$", d[k]):
            fail("status: %s 应是四个制表符分隔的数字：%r" % (k, d[k]))
    ok("status（%d 个字段）" % len(d))


# ---------------------------------------------------------------- stat -----

def check_stat(text):
    body = body_of(text, "STAT")
    if body is None:
        return
    line = body.rstrip("\n")
    if "\n" in line:
        fail("stat: 不止一行：%r" % line)
        return
    p = line.find(" (")
    q = line.rfind(")")
    if p < 0 or q < p:
        fail("stat: 没有 'pid (comm)' 前缀：%r" % line)
        return
    pid = line[:p]
    comm = line[p + 2:q]
    toks = line[q + 1:].split()
    if not DEC.match(pid):
        fail("stat: pid 不是十进制：%r" % pid)
    if not comm:
        fail("stat: comm 为空")
    if len(toks) < 50:
        fail("stat: comm 之后只有 %d 个字段，Linux 是 50 个（共 52 字段）"
             % len(toks))
    elif toks[0] not in "RSDZTtWXKI":
        fail("stat: state 字段非法：%r" % toks[0])
    elif not DEC.match(toks[1]):
        fail("stat: ppid 字段不是十进制：%r" % toks[1])
    else:
        ok("stat（%d 字段）" % (len(toks) + 2))


def check_comm(text):
    body = body_of(text, "COMM")
    if body is None:
        return
    name = body.rstrip("\n")
    if "\n" in name:
        fail("comm: 不止一行")
    elif not name:
        fail("comm: 空")
    elif len(name) > 15:
        fail("comm: 超过 15 字符（TASK_COMM_LEN）：%r" % name)
    else:
        ok("comm（%r）" % name)


def check_cmdline(text):
    body = body_of(text, "CMDLINE")
    if body is None:
        return
    hx = re.findall(r"(?<![0-9a-f])[0-9a-f]{2}(?![0-9a-f])", body)
    data = bytes(int(x, 16) for x in hx)
    if not data:
        fail("cmdline: od 没有任何字节（文件不可读或为空）")
        return
    if data[0] == 0:
        fail("cmdline: argv[0] 为空")
    if not data.endswith(b"\x00"):
        fail("cmdline: 没有以 NUL 结尾：%r" % data[-32:])
    args = data.split(b"\x00")
    if args and args[-1] == b"":
        args = args[:-1]
    if len(args) < 2:
        fail("cmdline: 只有 %d 个参数（期望 cat 的 argv[0]+文件路径）：%r"
             % (len(args), data))
    elif not args[0]:
        fail("cmdline: argv[0] 是空串")
    else:
        ok("cmdline（%r）" % data[:120])


# ---------------------------------------------------------------- auxv -----

def check_auxv(text):
    body = body_of(text, "AUXV")
    if body is None:
        return
    hx = re.findall(r"(?<![0-9a-f])[0-9a-f]{2}(?![0-9a-f])", body)
    data = bytes(int(x, 16) for x in hx)
    if len(data) < 16:
        fail("auxv: 只有 %d 字节（至少 AT_NULL 对）" % len(data))
        return
    if len(data) % 16 != 0:
        fail("auxv: 不是 16 字节对的整数倍（%d）" % len(data))
        return
    pairs = [data[i:i + 16] for i in range(0, len(data), 16)]
    got = {}
    for pr in pairs:
        t = int.from_bytes(pr[:8], "little")
        v = int.from_bytes(pr[8:], "little")
        got[t] = v
    if got.get(0) is None:
        fail("auxv: 缺 AT_NULL(0,0) 结尾")
    if got.get(6) != 4096:
        fail("auxv: AT_PAGESZ(6)=%r，应为 4096" % got.get(6))
    ok("auxv（%d 对，AT_PAGESZ=%s）" % (len(pairs), got.get(6)))


# --------------------------------------------------------------- smaps -----

SMAPS_HEADER = re.compile(
    r"^[0-9a-f]{8,16}-[0-9a-f]{8,16} [r-][w-][x-][ps] "
    r"[0-9a-f]+ [0-9a-f]{2}:[0-9a-f]{2} [0-9]+(?: .*)?$"
)
SMAPS_FIELDS = ["Size", "KernelPageSize", "MMUPageSize", "Rss", "Pss",
                "Shared_Clean", "Shared_Dirty", "Private_Clean",
                "Private_Dirty", "Referenced", "Anonymous", "Swap", "Locked"]


def check_smaps(text):
    body = body_of(text, "SMAPS")
    if body is None:
        return
    if not body:
        fail("smaps: 空文件")
        return
    lines = body.rstrip("\n").split("\n") if body.rstrip("\n") else []
    maps = 0
    cur_keys = set()
    for i, line in enumerate(lines):
        if SMAPS_HEADER.match(line):
            if maps > 0:
                missing = [k for k in ("Size", "Rss", "Pss", "VmFlags")
                           if k not in cur_keys]
                if missing:
                    fail("smaps: 上一段缺字段 %s" % ",".join(missing))
            maps += 1
            cur_keys = set()
            if i + 1 >= len(lines):
                fail("smaps: 映射头后面没有字段（文件被截断）")
        elif ":" in line:
            k = line.split(":", 1)[0].strip()
            cur_keys.add(k)
    if maps > 0:
        missing = [k for k in ("Size", "Rss", "Pss", "VmFlags")
                   if k not in cur_keys]
        if missing:
            fail("smaps: 最后一段缺字段 %s" % ",".join(missing))
    if maps == 0:
        fail("smaps: 没有任何映射段")
        return
    ok("smaps（%d 段）" % maps)


# ------------------------------------------------------------- cpuinfo -----

CPU_KEYS = ["processor", "vendor_id", "model name", "cpu MHz", "cpu family",
            "model", "stepping", "physical id", "siblings", "core id",
            "apicid", "flags"]


def check_cpuinfo(text):
    body = body_of(text, "CPUINFO")
    if body is None:
        return
    blocks = [b for b in body.split("\n\n") if b.strip()]
    if not blocks:
        fail("cpuinfo: 空文件")
        return
    need_flags = ["lm", "sse2", "cx16", "fpu", "tsc", "msr", "pae", "cx8",
                  "apic", "cmov", "pat", "sse", "fxsr", "syscall", "nx"]
    for idx, blk in enumerate(blocks):
        d = {}
        for line in blk.split("\n"):
            if ":" in line:
                k, v = line.split(":", 1)
                d[k.strip()] = v.strip()
        for k in CPU_KEYS:
            if k not in d:
                fail("cpuinfo: processor %d 缺字段 %r" % (idx, k))
        if d.get("processor") != str(idx):
            fail("cpuinfo: 第 %d 段的 processor 是 %r" % (idx, d.get("processor")))
        if "flags" in d:
            toks = set(d["flags"].split())
            miss = [f for f in need_flags if f not in toks]
            if miss:
                fail("cpuinfo: processor %d 的 flags 缺 %s"
                     % (idx, ",".join(miss)))
        for k in ("siblings", "core id", "physical id", "apicid",
                  "cpu family", "model", "stepping"):
            if k in d and not DEC.match(d[k]):
                fail("cpuinfo: processor %d 的 %s 不是十进制：%r"
                     % (idx, k, d[k]))
    ok("cpuinfo（%d 个 processor）" % len(blocks))


# ------------------------------------------------------------- meminfo -----

MEM_KEYS = ["MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached",
            "SwapTotal", "SwapFree"]


def check_meminfo(text):
    body = body_of(text, "MEMINFO")
    if body is None:
        return
    d = {}
    for line in body.split("\n"):
        if ":" in line:
            k, v = line.split(":", 1)
            d[k.strip()] = v.strip()
    for k in MEM_KEYS:
        if k not in d:
            fail("meminfo: 缺字段 %s:" % k)
        elif not VMKB.match(d[k]):
            fail("meminfo: %s 不是 'N kB'：%r" % (k, d[k]))
    try:
        total = int(d["MemTotal"].split()[0])
        free = int(d["MemFree"].split()[0])
        avail = int(d["MemAvailable"].split()[0])
        if total <= 0:
            fail("meminfo: MemTotal 为 0")
        if free > total:
            fail("meminfo: MemFree(%d) > MemTotal(%d)" % (free, total))
        if avail > total:
            fail("meminfo: MemAvailable(%d) > MemTotal(%d)" % (avail, total))
    except (KeyError, IndexError, ValueError):
        pass
    ok("meminfo（%d 个字段）" % len(d))


# ------------------------------------------------------------- version -----

def check_version(text):
    body = body_of(text, "VERSION")
    if body is None:
        return
    line = body.rstrip("\n")
    if not line.startswith("Linux version "):
        fail("version: 不是 'Linux version ...' 开头：%r" % line[:80])
    elif " (" not in line:
        fail("version: 缺 ' (builder ...)'：%r" % line[:120])
    else:
        ok("version（%r）" % line[:90])


# ------------------------------------------------------- task / fd dirs -----

def check_task(text):
    body = body_of(text, "TASKDIR")
    if body is None:
        return
    names = [x for x in body.split() if x]
    if not names:
        fail("task: /proc/$$/task 目录为空（Chrome 用它枚举线程）")
        return
    for n in names:
        if not DEC.match(n):
            fail("task: 目录项不是十进制 tid：%r" % n)
    detail = body_of(text, "TASKDETAIL")
    if detail is None:
        return
    ids = [ln[len("TASKID:"):].strip()
           for ln in detail.split("\n") if ln.startswith("TASKID:")]
    if len(ids) != len(names):
        fail("task: 目录列了 %d 个 tid，实际能 glob 到 %d 个"
             % (len(names), len(ids)))
    for p in ids:
        if not re.match(r"^/proc/\d+/task/\d+$", p):
            fail("task: 展开出来的路径不具体（不能是 self/*）：%r" % p)
    low = detail
    for need in ("Name:", "State:", "Tgid:"):
        if need not in low:
            fail("task: /proc/<pid>/task/<tid>/status 读不出 %r" % need)
    ok("task（%d 个线程）" % len(names))


FD_LINK_RE = re.compile(
    r"^(/|pipe:\[\d+\]$|socket:\[\d+\]$|anon_inode:|/dev/|/proc/)")


def check_fd(text):
    body = body_of(text, "FDDIR")
    if body is None:
        return
    # ls -l 每行一个 fd；至少 0/1/2 三个
    if not body.strip():
        fail("fd: /proc/$$/fd 目录为空")
        return
    detail = body_of(text, "FDLINK")
    if detail is None:
        return
    links = [ln[len("FDLINK:"):].strip()
             for ln in detail.split("\n") if ln.startswith("FDLINK:")]
    if not links:
        fail("fd: 没有任何 fd 条目可以 readlink")
        return
    for p in links:
        if not re.match(r"^/proc/\d+/fd/\d+$", p):
            fail("fd: 展开出来的路径不具体：%r" % p)
    targets = []
    cur = None
    for ln in detail.split("\n"):
        if ln.startswith("FDLINK:"):
            cur = ln[len("FDLINK:"):].strip()
            targets.append((cur, ""))
        elif ln:
            if targets:
                targets[-1] = (targets[-1][0], ln.strip())
    bad = 0
    for p, t in targets:
        if not t:
            fail("fd: readlink(%s) 为空（Linux 至少有 tty/pipe/socket 目标）" % p)
            bad += 1
        elif not FD_LINK_RE.match(t):
            fail("fd: readlink(%s)=%r 不像 Linux 目标（路径/pipe:[N]/socket:[N]）"
                 % (p, t))
            bad += 1
    if bad == 0:
        ok("fd（%d 个 fd，readlink 目标正常）" % len(links))


def check_syskernel(text):
    body = body_of(text, "SYSKERNEL")
    if body is None:
        return
    lines = [x for x in body.split("\n") if x]
    names = ["randomize_va_space", "pid_max", "threads-max", "ns_last_pid"]
    if len(lines) < len(names):
        fail("sys/kernel: 只读到 %d 行（期望 %d 个文件）"
             % (len(lines), len(names)))
        return
    for n, ln in zip(names, lines):
        if not DEC.match(ln.strip()):
            fail("sys/kernel/%s: 不是十进制数值：%r" % (n, ln))
    ok("sys/kernel（randomize_va_space=%s, pid_max=%s, threads-max=%s）"
       % tuple(x.strip() for x in lines[:3]))


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    with open(sys.argv[1], "r", encoding="utf-8", errors="replace") as fh:
        text = fh.read()
    if "procfmt-alive" not in text:
        fail("串口日志里没有 procfmt-alive（guest 没起来/脚本没执行）")
    if "procfmt-done" not in text:
        fail("串口日志里没有 procfmt-done（脚本没跑到底）")
    check_maps(text)
    check_status(text)
    check_stat(text)
    check_comm(text)
    check_cmdline(text)
    check_auxv(text)
    check_smaps(text)
    check_cpuinfo(text)
    check_meminfo(text)
    check_version(text)
    check_task(text)
    check_fd(text)
    check_syskernel(text)
    if FAILS:
        print("")
        print("FAIL: proc-format（%d 项）" % len(FAILS))
        return 1
    print("")
    print("PASS: proc-format（maps/status/task/cpuinfo/meminfo/auxv/smaps/fd）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
