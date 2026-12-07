#!/usr/bin/env python3
"""单次 open 抓串口：整轮不重开、不写 modem 控制线（除开完那一次受控复位）。

背景（真板实测，见本轮 /tmp/probe.py / /tmp/probe2.py）
=====================================================
ESP32-S3 内置 USB-Serial/JTAG 把 CDC 的 DTR/RTS 当 EN/GPIO0 用，主机侧任何
位翻转都可能被芯片解释成复位：

  · ``rst:0x15 (USB_UART_CHIP_RESET),boot:0x0 (DOWNLOAD)`` = 主机把 DTR+RTS
    一起断言 → EN 低 + GPIO0 低 → 复位进下载模式，固件永远跑不起来；
  · ``boot:0x8 (SPI_FAST_FLASH_BOOT)`` = DTR 释放（GPIO0 高）后 RTS 脉冲，
    正常启动（= esptool ``--after hard-reset`` 的序列）。

旧版 cap.py 一旦读到 EIO 就把 fd 关掉、下一轮再 open 新的 /dev/ttyACM*；
open() 时内核按 HUPCL 把 DTR/RTS 一起拉高 ⇒ 正在跑的 WPA2 握手被复位打断
（上一轮 /tmp/cap-x1.txt：L318 `[w2]m1` → L321 `rst:0x15 … DOWNLOAD`），
PBKDF2 还没算完就把刚收到的 ANonce/replay 丢了。

实测结论（决定本文件的设计）：
  1) 同一 tty 实例**已经初始化过**时再 open() 不会 raise DTR/RTS；
  2) 芯片复位（USB_UART_CHIP_RESET）**不会让 USB 重新枚举**：复位前后
     ``st_rdev`` 不变（a600）、同一个 fd 继续可读 ⇒ 一次 open 能扛住整轮；
  3) DTR=0 + RTS 脉冲 200ms ⇒ ``boot:0x8`` 正常启动，而且是热复位
     （DRAM 保留）⇒ 约 3~4s 就跑到 ``[z]9``/``[w2]m1``。

所以：
  · 整轮只 open 一次；读到 EIO/ENODEV 也**不** close/重开，继续读；
  · open 后清 HUPCL（close 时内核不再拉低 DTR/RTS）+ 释放 DTR/RTS，
    之后再不碰任何控制线；
  · ``--reset``：开完立刻做一次受控 hard-reset（要"从 boot 行开始抓"时用）；
  · ``--fallback-reset N``：跑到 N 秒还没见到 ``[w2]m1`` 才补一次受控复位
    （只在握手尚未开始时做，绝不打断已开始的握手）。
"""
import argparse
import errno
import fcntl
import glob
import os
import struct
import sys
import termios
import time

TIOCMBIC = 0x5417      # 清 modem 控制位 = 释放（deassert）
TIOCMBIS = 0x5416      # 置 modem 控制位 = 断言（assert，芯片侧低有效）
TIOCM_DTR = 0x002
TIOCM_RTS = 0x004

# 受控复位用 esptool esp_pylib.serial_reset.hard_reset(hold=0.2, post=0.2)
# 的同一组时序：只有 RTS 动，DTR 始终保持释放（GPIO0 高 → 正常启动）。
RESET_HOLD = 0.2
RESET_SETTLE = 0.2


class Capture:
    def __init__(self):
        self.fd = -1
        self.path = ''
        self.out = bytearray()
        self.t0 = time.time()
        self.fb_after = 0.0        # --fallback-reset 秒数（0=关闭）
        self.fb_done = False

    # ---- 输出 -----------------------------------------------------------
    def note(self, msg):
        """往日志流里插一行带 [cap] 前缀的标记（与串口数据保持先后顺序）。"""
        self.out += ('\n[cap] %s (t=%.2fs)\n' % (msg, time.time() - self.t0)).encode()

    # ---- 控制线 ---------------------------------------------------------
    def _set(self, bit, on):
        try:
            fcntl.ioctl(self.fd,
                        TIOCMBIS if on else TIOCMBIC,
                        struct.pack('i', bit))
        except OSError:
            pass

    def lines(self, dtr, rts):
        """dtr/rts=True 表示**断言**该线（芯片侧低有效）。"""
        self._set(TIOCM_DTR, dtr)
        self._set(TIOCM_RTS, rts)

    def hard_reset(self, why):
        """DTR 释放（GPIO0 高）+ RTS 脉冲 200ms → 芯片正常启动。"""
        self.note('hard-reset: DTR=0 RTS pulse %dms (%s)'
                  % (int(RESET_HOLD * 1000), why))
        self.lines(dtr=False, rts=True)      # EN 低
        time.sleep(RESET_HOLD)
        self.lines(dtr=False, rts=False)     # EN 高 → boot
        time.sleep(RESET_SETTLE)

    # ---- 打开 -----------------------------------------------------------
    def open(self, path):
        """打开一个 tty 并把它配成 raw、无 HUPCL、DTR/RTS 释放。整轮只调一次。"""
        fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        a = termios.tcgetattr(fd)
        a[0] = 0                                          # iflag
        a[1] = 0                                          # oflag
        a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL   # ★ 无 HUPCL
        a[3] = 0                                          # lflag
        a[4] = a[5] = termios.B115200
        termios.tcsetattr(fd, termios.TCSANOW, a)
        self.fd = fd
        self.path = path
        self.lines(dtr=False, rts=False)
        self.note('open %s ok rdev=%x (raw 115200 -hupcl DTR=0 RTS=0, single open)'
                  % (path, os.fstat(fd).st_rdev))
        return fd

    # ---- 读 -------------------------------------------------------------
    def _maybe_fb(self):
        """--fallback-reset：握手还没开始才补一次受控复位（空档期也要检查，
        不能只在有数据到达时检查，否则串口一安静就永远不触发）。"""
        if self.fb_after <= 0 or self.fb_done:
            return
        if time.time() - self.t0 < self.fb_after:
            return
        self.fb_done = True
        if b'[w2]m1' not in self.out and b'[z]9' not in self.out:
            self.hard_reset('no [w2]m1 after %.0fs' % self.fb_after)

    def pump(self, end):
        """读满到 end（epoch 秒）。任何读错误都只记一次，**不 close、不重开**。"""
        errs = 0
        dumped_reset = False
        while time.time() < end:
            try:
                d = os.read(self.fd, 4096)
            except BlockingIOError:
                self._maybe_fb()
                time.sleep(0.01)
                continue
            except OSError as e:
                errs += 1
                if errs <= 3:
                    self.note('read err %s (kept fd, no reopen)' % e)
                time.sleep(0.05)
                continue
            if not d:
                self._maybe_fb()
                time.sleep(0.01)
                continue
            self.out += d
            # 兜底：如果芯片停在下载模式，受控复位一次（只做一次）
            if not dumped_reset and b'waiting for download' in d:
                dumped_reset = True
                self.hard_reset('chip was in DOWNLOAD mode')
            self._maybe_fb()
        self.note('capture end')

    def write(self, path):
        data = bytes(self.out)
        if path:
            with open(path, 'wb') as f:
                f.write(data)
        else:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()


def pick_port(explicit):
    """返回候选节点列表（不要为了试探而 open/close：带 HUPCL 的 close 会把
    DTR/RTS 拉低 = 给芯片一个复位脉冲）。"""
    if explicit:
        return [explicit]
    return sorted(glob.glob('/dev/ttyACM*'))


def main():
    ap = argparse.ArgumentParser(description='single-open ESP32-S3 USB-JTAG capture')
    ap.add_argument('-t', type=float, default=15.0, help='抓包秒数')
    ap.add_argument('-p', '--port', default='', help='tty 节点（默认自动选 /dev/ttyACM*）')
    ap.add_argument('-o', '--out', default='', help='输出文件（默认 stdout）')
    ap.add_argument('--reset', action='store_true',
                    help='open 后立刻做一次受控 hard-reset（正常启动，不重枚举）')
    ap.add_argument('--fallback-reset', type=float, default=0.0,
                    help='跑到 N 秒还没 [w2]m1 才补一次受控复位（0=关闭）')
    a = ap.parse_args()

    path = pick_port(a.port)
    if not path:
        sys.stderr.write('no /dev/ttyACM* found\n')
        return 2

    cap = Capture()
    cap.fb_after = a.fallback_reset
    end = time.time() + a.t
    opened = False
    for p in path:
        try:
            cap.open(p)
            opened = True
            break
        except OSError as e:
            sys.stderr.write('open %s failed: %s\n' % (p, e))
    if not opened:
        return 2
    if a.reset:
        cap.hard_reset('--reset')
    cap.pump(end)
    try:
        os.close(cap.fd)
    except OSError:
        pass
    cap.write(a.out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
