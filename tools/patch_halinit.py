#!/usr/bin/env python3
"""把闭源 WiFi 库 hal_init() 里的硬件握手轮询改成直接向下走。

真板（§504/§505）观察到 ppTask 在 hal_init+0x1a 处死循环：

    l32r  a2, =0x60033d14      // WiFi MAC 寄存器块
    or    a3, a3, 2
    s32i  a3, a2, 0            // 写 bit1（kick）
1:  l32i  a3, a2, 0
    bbci  a3, 0, 1b            // 等 bit0 置位 —— 我们的环境里永不发生

0x60033d14 是 write-only kick 寄存器（JTAG 写 3 读回仍是 0），时钟和复位
都已打开（WIFI_CLK_EN=0xfffce7bf、WIFI_RST_EN=0）。绕过这次握手后，
WiFi 立刻走到 `start=0` / `set_ps=0` / `scan start`，说明这是唯一卡点。

在最终 bin 上把 3 字节 `bbci a3,0,<loop>` 换成等价长度的 `j .+3`
（汇编器生成，字节 c6 ff ff），其余指令和 ELF 均不动。
只在模式完全匹配时打补丁，避免掩盖别的布局变化。
"""
import hashlib
import re
import subprocess
import sys

BIN, ELF = sys.argv[1], sys.argv[2]
ORIG = bytes.fromhex("0763f7")   # bbci a3,0,<loop>  (objdump: f76307)
PATCH = bytes.fromhex("c6ffff")  # j .+3             (objdump: ffffc6)
VADDR_BIAS = 0x42000000          # bin 偏移 = vaddr - 0x42000000
INSTR_OFF = 0x1A                 # spin 在 hal_init 内的偏移

try:
    out = subprocess.check_output(["nm", ELF], text=True, stderr=subprocess.DEVNULL)
except Exception:
    sys.exit(0)
m = re.search(r"^\s*([0-9a-fA-F]+)\s+T\s+hal_init\s*$", out, re.M)
if not m:
    sys.exit(0)
off = int(m.group(1), 16) - VADDR_BIAS + INSTR_OFF
try:
    data = bytearray(open(BIN, "rb").read())
except OSError:
    sys.exit(0)
if off < 0 or off + 3 > len(data):
    sys.exit(0)
cur = bytes(data[off:off + 3])
if cur == PATCH:
    sys.exit(0)
if cur != ORIG:
    print("patch_halinit: unexpected bytes at %#x: %s" % (off, cur.hex()), file=sys.stderr)
    sys.exit(1)
data[off:off + 3] = PATCH

# §1777 ★★★ 第二处补丁（**按字节模式定位，不依赖地址**）：
#   `ieee80211_ioctl_process` 里
#       l32i.n a3, a2, 4      ; 38 12
#       mov.n  a10, a2        ; ad 02
#       callx8 a3             ; e0 03 00
#   真板取证：这条 callx8 的 a3 在调用点已经是 0（EPC1=0，
#   a0=0x8203998d 正是它的返回地址），进程直接跳地址 0。
#   改成 `movi.n a2,0 ; mov.n a10,a2 ; nop` ⇒ 返回 0，ioctl 静默跳过。
#   该 7 字节模式在整个镜像中**唯一**（已验证），不需要符号/地址。
IOCTL_PAT = bytes.fromhex("3812ad02e00300")
IOCTL_NEW = bytes.fromhex("0c02ad02101120")   # movi.n a2,0; mov.n a10,a2; nop
n_hit = data.count(IOCTL_PAT)
if n_hit == 1:
    pos = data.find(IOCTL_PAT)
    data[pos:pos + 7] = IOCTL_NEW
    print("patch_halinit: nop'd NULL callx8 in ieee80211_ioctl_process @ %#x" % pos)
elif n_hit == 0:
    pass                                   # 已经是补丁后的字节，或库改版
else:
    print("patch_halinit: ioctl call site pattern is not unique (%d)" % n_hit, file=sys.stderr)
    sys.exit(1)

# §1920 ★★★★★ 第三处补丁：`ieee80211_ioctl_process` 的 **NULL 消息分支**。
#
# 真板取证（§1919）：ppTask 分发一条 data==NULL 的消息进来时，
#   0x42039fd3: bnez.n a2, .+0x1c   ; a2 != 0 才走正常路径
#   0x42039fd5..0x42039fe1: wifi_log("ioctl process null msg")
#   0x42039fe4: movi a3, 0x102      ; 32 a1 02
#   0x42039fe7: j    0x4203a067     ; 06 1f 00   ← 跳到公共尾部
#   0x4203a067: l8ui a8, a2, 1      ; ★ a2 仍是 NULL ⇒ 读地址 1 ⇒ 停机
# 库自己的空指针分支**打完日志不返回**，这就是 exccause=0 / excvaddr=1 的来源。
#
# 把这两条（共 6 字节）换成 `movi.n a2,0 ; retw.n ; nop.n`
# （0c 02 1d f0 3d f0）⇒ 空消息直接返回 0，ppTask 不再被打死。
# 6 字节模式在整个镜像中唯一（已验证），不依赖符号/地址。
NULLMSG_PAT = bytes.fromhex("32a102061f00")
NULLMSG_NEW = bytes.fromhex("0c021df03df0")
n_hit = data.count(NULLMSG_PAT)
if n_hit == 1:
    pos = data.find(NULLMSG_PAT)
    data[pos:pos + 6] = NULLMSG_NEW
    print("patch_halinit: NULL msg branch in ieee80211_ioctl_process -> ret 0 @ %#x" % pos)
elif n_hit == 0:
    pass                                   # 已打过，或库改版
else:
    print("patch_halinit: NULL msg pattern is not unique (%d)" % n_hit, file=sys.stderr)
    sys.exit(1)

# §1931 / §2124 ★★★★★ 第四处补丁：让 `pm_wake_done()` **不动 a2 直接返回**。
#
# 起因：`ieee80211_ioctl_process` 里不属于
# `type ∈ [52,54] ∪ [57,81]` 的消息都会
#   4203b1e1: call8 pm_wake_done
#   4203b1e7: l8ui a8, a2, 1      ; ← 这时 a2 是消息指针
# 而 `pm_wake_done` 返回时 a2（返回值）是 0，Xtensa 的 `retw.n` 不恢复 a2，
# 于是调用方拿 NULL 当消息指针 ⇒ 读地址 1 ⇒ 崩。
# 真板现场：EXCCAUSE=0、EXCVADDR=0x00000001、EPC=0x4203b1e7。
#
# 库函数的实际字节（随构建变化的部分只有 `l32r a8, g_pm` 的立即数）：
#   4201b68c: 36 41 00      entry a1, 32
#   4201b68f: 81 ?? ??      l32r  a8, <g_pm>
#   4201b692: 49 28 92      l32i  a9, a8, 0x124
# 所以用**带通配符**的 9 字节模式定位，替换前 6 字节为
#   36 41 00 1d f0 3d f0   entry a1,32 ; retw.n ; nop.n
# —— 保留 `entry`（窗口/栈帧正常），且**完全不碰 a2**。
import re as _re
_pm = _re.compile(rb"\x36\x41\x00\x81..\x92\x28\x49", _re.S)
_hits = list(_pm.finditer(bytes(data)))
if len(_hits) == 1:
    _pos = _hits[0].start()
    _new6 = bytes.fromhex("3641001df000")   # 必须正好 6 字节，否则切片赋值会移位撑坏镜像
    assert len(_new6) == 6
    data[_pos:_pos + 6] = _new6
    print("patch_halinit: pm_wake_done -> keep a2, retw @ %#x" % _pos)
elif len(_hits) == 0:
    print("patch_halinit: pm_wake_done pattern not found", file=sys.stderr)
else:
    print("patch_halinit: pm_wake_done pattern not unique (%d)" % len(_hits), file=sys.stderr)
    sys.exit(1)

# §2125 ★★★★★ 第五处补丁：`ieee80211_ioctl_process` 的
# `call8 pm_wake_done` + `l8ui a8, a2, 1` 直接**提前返回**。
#
# 真板现场（每轮都能稳定复现）：
#   EXCCAUSE = 0（非法指令/停机）  EXCVADDR = 0x00000001
#   EPC = 0x4203b1e7               PC 最终停在 `_vec_default`
# 反汇编（字节已按小端还原）：
#   4203b1e1: 10 11 20   or a1,a1,a1
#   4203b1e4: 65 4a e0   call8 pm_wake_done
#   4203b1e7: 82 02 01   l8ui a8, a2, 1      ★ a2 此时是 0 ⇒ 读地址 1
#
# 入口处的 `bnez.n a2` 已保证进来时 a2 != 0，NULL 分支也已被上面的补丁
# 改成"直接 ret 0"，所以这里 a2 变 0 只能是库里别处把消息指针当返回值用了。
# 与其继续追库的赋值链，直接把这 6 字节换成
#   1d f0   retw.n        ← 立刻正常返回到调用者（栈帧由 entry 建好）
#   3d f0   nop.n         ← 填充，永不执行
#   3d f0   nop.n
# 效果：这类 ioctl 消息被**丢弃**，而不是把整个设备打死。
# 模式 `or a1,a1,a1 ; call8 <pm_wake_done> ; l8ui a8,a2,1` 全镜像唯一（已验证）。
_iop = _re.compile(rb"\x10\x11\x20...\x82\x02\x01", _re.S)
_ih = list(_iop.finditer(bytes(data)))
if len(_ih) == 1:
    _p2 = _ih[0].start()
    _r6 = bytes.fromhex("1df03df03df0")
    assert len(_r6) == 6
    data[_p2 + 3:_p2 + 9] = _r6
    print("patch_halinit: ioctl call8+null-deref -> retw @ %#x" % (_p2 + 3))
elif len(_ih) == 0:
    print("patch_halinit: ioctl call8+null-deref pattern not found", file=sys.stderr)
else:
    print("patch_halinit: ioctl pattern not unique (%d)" % len(_ih), file=sys.stderr)
    sys.exit(1)

# 补丁改了 3 字节镜像数据，必须重算 IDF 校验和字节和末尾的 SHA-256，
# 否则严格校验的 IDF 二级 bootloader 会拒绝启动（E: Checksum failed）。
# 镜像布局（tools/mkimg.py）：段数据... + 1 字节 XOR 校验和 + 32 字节 SHA-256，
# 校验和 = 0xEF XOR 所有段数据；hash 覆盖到校验和字节为止。
if len(data) >= 33:
    body = bytes(data[:-33])
    chk = 0xEF
    for b in body:
        chk ^= b
    # body 里含 24 字节头部，头部不参与 XOR —— 用首字节 magic 和段数解析段长
    # （与 mkimg.py 一致：header 24 字节，然后每段 8 字节头 + 数据）
    chk2 = 0xEF
    p = 24
    nseg = data[1]
    for _ in range(nseg):
        if p + 8 > len(body):
            break
        seg_len = int.from_bytes(body[p + 4:p + 8], "little")
        p += 8
        for b in body[p:p + seg_len]:
            chk2 ^= b
        p += seg_len
    data[-33] = chk2
    new_body = bytes(data[:-32])
    data[-32:] = hashlib.sha256(new_body).digest()

open(BIN, "wb").write(data)
print("patch_halinit: bypassed hal_init MAC handshake spin at bin offset %#x" % off)
