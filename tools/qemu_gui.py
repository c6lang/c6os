#!/usr/bin/env python3
"""QEMU GUI 测试封装（只用 Python 标准库）。

文档契约见 docs/linux-abi-gui-chrome.md §7.4。提供两层接口：

  from qemu_gui import Qemu, ppm_read

  q = Qemu(vga="std", display="none", m=3072, cpu="max",
           monitor="/tmp/c6qmp", serial_log="/tmp/c6ser.log")
  q.boot("build/x86/alpine/chrome/chrome.iso", timeout=120)
  q.wait_serial("C6READY", timeout=60)
  q.sendkey("a")
  q.screendump("/tmp/c6screen.ppm")
  p = ppm_read("/tmp/c6screen.ppm")
  assert p.pixel(400, 300) == (0x12, 0x34, 0x56)
  q.kill()

命令行入口（便于 shell 脚本直接调用）：

  python3 tools/qemu_gui.py --selftest
  python3 tools/qemu_gui.py wait-serial --file LOG --match g5-ready --timeout 300
  python3 tools/qemu_gui.py monitor --socket /tmp/c6qmp --screendump /tmp/a.ppm
  python3 tools/qemu_gui.py ppm --file /tmp/a.ppm --pixel 400,300 --info
"""

import argparse
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

__all__ = ["Qemu", "QemuError", "QemuTimeout", "QemuEarlyExit",
           "PPM", "PPMError", "ppm_read"]


# ---------------------------------------------------------------------------
# PPM(P6) 解析
# ---------------------------------------------------------------------------

class PPMError(ValueError):
    """PPM 文件格式错误。"""


def _ppm_token(data, pos):
    """从 data[pos:] 读一个 PPM 头 token；支持 # 注释与任意空白。"""
    n = len(data)
    while True:
        while pos < n and data[pos:pos + 1].isspace():
            pos += 1
        if pos < n and data[pos:pos + 1] == b"#":
            while pos < n and data[pos:pos + 1] not in (b"\n", b"\r"):
                pos += 1
            continue
        break
    if pos >= n:
        raise PPMError("unexpected EOF in PPM header")
    start = pos
    while pos < n:
        ch = data[pos:pos + 1]
        if ch.isspace() or ch == b"#":
            break
        pos += 1
    if pos == start:
        raise PPMError("empty PPM header token")
    return data[start:pos], pos


class PPM:
    """解析后的 P6 PPM。像素统一按 8 位/通道保存。"""

    def __init__(self, width, height, maxval, pixels):
        self.width = int(width)
        self.height = int(height)
        self.maxval = int(maxval)
        self.pixels = bytes(pixels)
        want = self.width * self.height * 3
        if len(self.pixels) < want:
            raise PPMError("PPM truncated: got %d bytes, want %d" %
                           (len(self.pixels), want))
        self.pixels = self.pixels[:want]

    @classmethod
    def read(cls, path):
        with open(path, "rb") as f:
            data = f.read()
        return cls.from_bytes(data)

    @classmethod
    def from_bytes(cls, data):
        magic, pos = _ppm_token(data, 0)
        if magic != b"P6":
            raise PPMError("not a P6 PPM (magic=%r)" % magic)
        try:
            w, pos = _ppm_token(data, pos)
            h, pos = _ppm_token(data, pos)
            maxv, pos = _ppm_token(data, pos)
            width = int(w)
            height = int(h)
            maxval = int(maxv)
        except ValueError as exc:
            raise PPMError("bad PPM header: %s" % exc)
        if width <= 0 or height <= 0 or maxval <= 0 or maxval > 65535:
            raise PPMError("bad PPM dimensions/maxval: %dx%d maxval=%d" %
                           (width, height, maxval))
        # 规范：maxval 后恰好一个空白字符（CRLF 算一个）紧接像素数据。
        if pos >= len(data) or not data[pos:pos + 1].isspace():
            raise PPMError("missing whitespace after maxval")
        if data[pos:pos + 2] == b"\r\n":
            pos += 2
        else:
            pos += 1
        raw = data[pos:]
        channels = 3
        sample_bytes = 1 if maxval < 256 else 2
        need = width * height * channels * sample_bytes
        if len(raw) < need:
            raise PPMError("PPM truncated: got %d bytes, want %d" %
                           (len(raw), need))
        raw = raw[:need]
        if sample_bytes == 2:
            out = bytearray(width * height * 3)
            j = 0
            for i in range(0, len(raw), 2):
                v = (raw[i] << 8) | raw[i + 1]
                out[j] = (v * 255 + maxval // 2) // maxval
                j += 1
            raw = bytes(out)
        return cls(width, height, maxval, raw)

    def pixel(self, x, y):
        x = int(x)
        y = int(y)
        if not (0 <= x < self.width and 0 <= y < self.height):
            raise IndexError("pixel %d,%d outside %dx%d" %
                             (x, y, self.width, self.height))
        off = (y * self.width + x) * 3
        return (self.pixels[off], self.pixels[off + 1], self.pixels[off + 2])

    def is_nonblank(self, tol=0):
        """至少一个像素与左上角像素不同（容差 tol）。"""
        base = self.pixel(0, 0)
        if len(self.pixels) < 3:
            return False
        for i in range(0, len(self.pixels), 3):
            p = (self.pixels[i], self.pixels[i + 1], self.pixels[i + 2])
            if any(abs(p[j] - base[j]) > tol for j in range(3)):
                return True
        return False

    def region_nonblank_ratio(self, x, y, w, h, tol=8):
        """区域内与区域左上角像素不同的像素比例。"""
        x = int(x)
        y = int(y)
        w = int(w)
        h = int(h)
        if w <= 0 or h <= 0:
            raise ValueError("empty region")
        if x < 0 or y < 0 or x + w > self.width or y + h > self.height:
            raise ValueError("region %d,%d %dx%d outside %dx%d" %
                             (x, y, w, h, self.width, self.height))
        base = self.pixel(x, y)
        diff = 0
        total = w * h
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                p = self.pixel(xx, yy)
                if any(abs(p[i] - base[i]) > tol for i in range(3)):
                    diff += 1
        return diff / float(total)

    def region_color_ratio(self, x, y, w, h, rgb, tol=8):
        """区域内与给定颜色接近的像素比例。"""
        x = int(x)
        y = int(y)
        w = int(w)
        h = int(h)
        if w <= 0 or h <= 0:
            raise ValueError("empty region")
        if x < 0 or y < 0 or x + w > self.width or y + h > self.height:
            raise ValueError("region %d,%d %dx%d outside %dx%d" %
                             (x, y, w, h, self.width, self.height))
        want = tuple(rgb)
        hit = 0
        total = w * h
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                p = self.pixel(xx, yy)
                if all(abs(p[i] - want[i]) <= tol for i in range(3)):
                    hit += 1
        return hit / float(total)

    def diff_count(self, other, rect=None, tol=0):
        """与另一张同尺寸 PPM 比较，返回差异像素数。"""
        if not isinstance(other, PPM):
            raise TypeError("other must be PPM")
        if (self.width, self.height) != (other.width, other.height):
            raise PPMError("PPM size mismatch: %dx%d vs %dx%d" %
                           (self.width, self.height, other.width, other.height))
        if rect is None:
            x, y, w, h = 0, 0, self.width, self.height
        else:
            x, y, w, h = [int(v) for v in rect]
        if x < 0 or y < 0 or x + w > self.width or y + h > self.height:
            raise ValueError("diff rect outside image")
        count = 0
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                a = self.pixel(xx, yy)
                b = other.pixel(xx, yy)
                if any(abs(a[i] - b[i]) > tol for i in range(3)):
                    count += 1
        return count


def ppm_read(path):
    """读 P6 PPM（文档 §7.4 的接口名）。"""
    return PPM.read(path)


# ---------------------------------------------------------------------------
# QEMU 封装
# ---------------------------------------------------------------------------

class QemuError(RuntimeError):
    pass


class QemuTimeout(QemuError):
    pass


class QemuEarlyExit(QemuError):
    pass


class Qemu:
    """一个 QEMU 实例。

    只封装 GUI 测试需要的部分：VBE 显示（-vga std -display none）、
    unix monitor、串口文件、screendump/sendkey。默认参数遵循文档 §8：
    -m 3072 -cpu max -vga std -display none。
    """

    def __init__(self, qemu=None, vga="std", display="none", m=3072, cpu="max",
                 monitor=None, serial_log=None, machine=None, accel=None,
                 extra_args=None, cwd=None, env=None, qemu_log=None):
        self.qemu = qemu or os.environ.get("QEMU_BIN") or "qemu-system-x86_64"
        self.vga = vga
        self.display = display
        self.m = int(m)
        self.cpu = cpu
        self.machine = machine
        self.accel = accel
        self.extra_args = list(extra_args or [])
        self.cwd = cwd
        self.env = env
        self.monitor = monitor or os.path.join(
            tempfile.gettempdir(), "c6qmp-%d-%d.sock" % (os.getpid(), id(self)))
        self.serial_log = serial_log or os.path.join(
            tempfile.gettempdir(), "c6ser-%d-%d.log" % (os.getpid(), id(self)))
        self.qemu_log = qemu_log or (
            self.serial_log + ".qemu.log" if serial_log else
            os.path.join(tempfile.gettempdir(), "c6qemu-%d.out" % os.getpid()))
        self.proc = None
        self._qemu_log_f = None
        self._serial_pos = 0
        self._owns_monitor = monitor is None
        self._owns_serial = serial_log is None

    # -- 启动 ---------------------------------------------------------
    def build_argv(self, iso=None, disk=None, fw_cfg=None, boot=None,
                   extra_args=None):
        args = [self.qemu]
        if self.machine:
            args += ["-M", str(self.machine)]
        if self.accel:
            args += ["-accel", str(self.accel)]
        if self.cpu:
            args += ["-cpu", str(self.cpu)]
        args += ["-m", str(self.m)]
        if iso:
            args += ["-cdrom", str(iso), "-boot", boot or "d"]
        elif disk:
            args += ["-drive", "format=raw,file=%s,if=ide" % disk,
                     "-boot", boot or "c"]
        if fw_cfg:
            args += ["-fw_cfg", "name=opt/c6rootfs,file=%s" % fw_cfg]
        args += ["-vga", self.vga, "-display", self.display,
                 "-monitor", "unix:%s,server,nowait" % self.monitor,
                 "-serial", "file:%s" % self.serial_log,
                 "-no-reboot"]
        args += self.extra_args
        args += list(extra_args or [])
        return args

    def start(self, iso=None, disk=None, fw_cfg=None, boot=None,
              extra_args=None, wait_timeout=20.0):
        if self.proc is not None and self.proc.poll() is None:
            raise QemuError("QEMU already running (pid=%d)" % self.proc.pid)
        argv = self.build_argv(iso=iso, disk=disk, fw_cfg=fw_cfg, boot=boot,
                               extra_args=extra_args)
        try:
            self._qemu_log_f = open(self.qemu_log, "wb")
        except OSError as exc:
            raise QemuError("cannot open QEMU log %s: %s" %
                            (self.qemu_log, exc))
        try:
            self.proc = subprocess.Popen(
                argv, stdout=self._qemu_log_f, stderr=subprocess.STDOUT,
                cwd=self.cwd, env=self.env)
        except FileNotFoundError:
            raise QemuError("找不到 QEMU：%s" % self.qemu)
        deadline = time.time() + wait_timeout
        while time.time() < deadline:
            if os.path.exists(self.monitor):
                return self
            rc = self.proc.poll()
            if rc is not None:
                raise QemuError("QEMU 提前退出 rc=%s（日志 %s）" %
                                (rc, self.qemu_log))
            time.sleep(0.05)
        raise QemuTimeout("等待 QEMU monitor socket 超时：%s" % self.monitor)

    def boot(self, image, timeout=120, fw_cfg=None, extra_args=None):
        """按扩展名判断 ISO / 磁盘镜像并启动。"""
        if str(image).lower().endswith(".iso"):
            return self.start(iso=image, fw_cfg=fw_cfg,
                              extra_args=extra_args, wait_timeout=timeout)
        return self.start(disk=image, extra_args=extra_args,
                          wait_timeout=timeout)

    # -- monitor ------------------------------------------------------
    def _connect_monitor(self, timeout=10.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.settimeout(max(0.1, deadline - time.time()))
                s.connect(self.monitor)
                s.settimeout(None)
                return s
            except OSError as exc:
                last = exc
                try:
                    s.close()
                except Exception:
                    pass
                time.sleep(0.05)
        raise QemuError("连不上 QEMU monitor %s: %s" % (self.monitor, last))

    @staticmethod
    def _read_until(sock, marker, timeout):
        buf = bytearray()
        deadline = time.time() + timeout
        while time.time() < deadline:
            sock.settimeout(max(0.05, deadline - time.time()))
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            if marker and marker in buf:
                break
        return bytes(buf)

    def monitor_cmd(self, cmd, timeout=10.0, want_prompt=True):
        s = self._connect_monitor(timeout=timeout)
        try:
            # QEMU 连接后先发 banner + (qemu) 提示符。
            self._read_until(s, b"(qemu)", timeout)
            s.sendall(cmd.encode("utf-8", "replace") + b"\n")
            if not want_prompt or cmd.strip() == "quit":
                try:
                    return self._read_until(s, b"", min(timeout, 1.0)).decode(
                        "utf-8", "replace")
                finally:
                    pass
            resp = self._read_until(s, b"(qemu)", timeout)
            return resp.decode("utf-8", "replace")
        finally:
            s.close()

    def sendkey(self, key):
        if not re.match(r"^[A-Za-z0-9_+.-]+$", key):
            raise ValueError("非法 QEMU sendkey 键名：%r" % key)
        self.monitor_cmd("sendkey %s" % key)

    def screendump(self, path, retries=3, timeout=5.0):
        path = os.path.abspath(path)
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        last = None
        for _ in range(retries):
            try:
                self.monitor_cmd("screendump %s" % path)
            except QemuError as exc:
                last = exc
                time.sleep(0.2)
                continue
            deadline = time.time() + timeout
            while time.time() < deadline:
                if os.path.exists(path) and os.path.getsize(path) > 16:
                    return path
                time.sleep(0.05)
            last = QemuTimeout("screendump 文件未生成：%s" % path)
        raise last if last else QemuTimeout("screendump 失败")

    # -- 串口 ---------------------------------------------------------
    def wait_serial_any(self, patterns, timeout=60.0, fail_on=None,
                        poll=0.1, pid=None):
        """等待串口日志出现 patterns 中任一正则；返回 (pattern, line)。

        fail_on 优先匹配，命中即抛 QemuEarlyExit。pid 用于确认 QEMU 仍存活。
        """
        if isinstance(patterns, (str, bytes)):
            patterns = [patterns]
        pats = [re.compile(p if isinstance(p, bytes) else p.encode()
                           if isinstance(p, str) else p, re.M)
                for p in patterns]
        fails = []
        if fail_on:
            if isinstance(fail_on, (str, bytes)):
                fail_on = [fail_on]
            fails = [re.compile(p if isinstance(p, bytes) else p.encode()
                                if isinstance(p, str) else p, re.M)
                     for p in fail_on]
        deadline = time.time() + timeout
        buf = bytearray()
        while time.time() < deadline:
            try:
                with open(self.serial_log, "rb") as f:
                    f.seek(self._serial_pos)
                    chunk = f.read()
                    self._serial_pos = f.tell()
            except FileNotFoundError:
                chunk = b""
            if chunk:
                buf += chunk
                for fp in fails:
                    m = fp.search(bytes(buf))
                    if m:
                        line = self._line_of(bytes(buf), m.start())
                        raise QemuEarlyExit("串口命中失败标记 %r: %s" %
                                            (fp.pattern.decode("utf-8", "replace"),
                                             line))
                for i, p in enumerate(pats):
                    m = p.search(bytes(buf))
                    if m:
                        line = self._line_of(bytes(buf), m.start())
                        return patterns[i], line
            if self.proc is not None and self.proc.poll() is not None:
                raise QemuError("QEMU 已退出 rc=%s" % self.proc.returncode)
            if pid is not None:
                try:
                    os.kill(int(pid), 0)
                except OSError:
                    raise QemuError("QEMU 进程 %s 已退出" % pid)
            time.sleep(poll)
        raise QemuTimeout("等待串口超时 %.0fs（patterns=%r）" %
                          (timeout, patterns))

    def wait_serial(self, pattern, timeout=60.0, fail_on=None, poll=0.1,
                    pid=None):
        return self.wait_serial_any([pattern], timeout=timeout,
                                    fail_on=fail_on, poll=poll, pid=pid)[1]

    @staticmethod
    def _line_of(buf, pos):
        start = buf.rfind(b"\n", 0, pos) + 1
        end = buf.find(b"\n", pos)
        if end < 0:
            end = len(buf)
        return buf[start:end].decode("utf-8", "replace").strip()

    def serial_text(self):
        try:
            with open(self.serial_log, "r", errors="replace") as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def tail(self, n=30):
        lines = self.serial_text().splitlines()
        return "\n".join(lines[-n:])

    # -- 生命周期 -----------------------------------------------------
    def is_running(self):
        return self.proc is not None and self.proc.poll() is None

    def kill(self):
        if self.proc is not None and self.proc.poll() is None:
            try:
                self.proc.send_signal(signal.SIGTERM)
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                    self.proc.wait(timeout=3)
                except Exception:
                    pass
        if self._qemu_log_f is not None:
            try:
                self._qemu_log_f.close()
            except Exception:
                pass
            self._qemu_log_f = None
        if self._owns_monitor:
            try:
                os.unlink(self.monitor)
            except FileNotFoundError:
                pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.kill()
        return False


# ---------------------------------------------------------------------------
# 自测（纯解析 / 假 monitor）
# ---------------------------------------------------------------------------

def _selftest():
    checks = []
    failures = []

    def check(name, fn):
        try:
            fn()
            checks.append(name)
        except Exception as exc:  # noqa: BLE001 - selftest 要汇总所有失败
            failures.append((name, exc))

    # 1) 基本 3x2 像素
    def t_basic():
        data = b"P6\n3 2\n255\n" + bytes([
            1, 2, 3,  4, 5, 6,  7, 8, 9,
            10, 11, 12,  13, 14, 15,  16, 17, 18])
        p = PPM.from_bytes(data)
        assert (p.width, p.height, p.maxval) == (3, 2, 255)
        assert p.pixel(0, 0) == (1, 2, 3)
        assert p.pixel(2, 1) == (16, 17, 18)
    check("ppm-basic", t_basic)

    # 2) 注释与 CRLF
    def t_comment():
        data = b"P6\r\n# a comment\r\n2 1\r\n255\r\n" + bytes([9, 8, 7, 6, 5, 4])
        p = PPM.from_bytes(data)
        assert p.pixel(1, 0) == (6, 5, 4)
    check("ppm-comment", t_comment)

    # 3) 16-bit maxval 缩放
    def t_16bit():
        data = b"P6\n1 1\n65535\n" + bytes([0xFF, 0xFF, 0x80, 0x00, 0x00, 0x00])
        p = PPM.from_bytes(data)
        assert p.pixel(0, 0) == (255, 128, 0), p.pixel(0, 0)
    check("ppm-16bit", t_16bit)

    # 4) 坏 magic
    def t_bad_magic():
        try:
            PPM.from_bytes(b"P3\n1 1\n255\n" + bytes(3))
        except PPMError:
            return
        raise AssertionError("P3 should be rejected")
    check("ppm-bad-magic", t_bad_magic)

    # 5) 截断
    def t_truncated():
        try:
            PPM.from_bytes(b"P6\n2 2\n255\n" + bytes(5))
        except PPMError:
            return
        raise AssertionError("truncated PPM should be rejected")
    check("ppm-truncated", t_truncated)

    # 6) region_nonblank / region_color
    def t_regions():
        vals = []
        for i in range(4 * 3):
            vals += [255, 0, 0] if i % 2 else [0, 0, 0]
        p = PPM.from_bytes(b"P6\n4 3\n255\n" + bytes(vals))
        assert p.region_nonblank_ratio(0, 0, 4, 3, 0) > 0.4
        assert p.region_color_ratio(0, 0, 4, 3, (255, 0, 0), 0) == 0.5
        assert not p.is_nonblank(0) is False  # 有红有黑 -> nonblank True
        assert p.is_nonblank() is True
    check("ppm-regions", t_regions)

    # 7) diff
    def t_diff():
        a = PPM.from_bytes(b"P6\n2 1\n255\n" + bytes([0, 0, 0, 1, 1, 1]))
        b = PPM.from_bytes(b"P6\n2 1\n255\n" + bytes([0, 0, 0, 2, 2, 2]))
        assert a.diff_count(b) == 1
        assert a.diff_count(b, rect=(0, 0, 1, 1)) == 0
    check("ppm-diff", t_diff)

    # 8) QEMU 参数
    def t_argv():
        q = Qemu(vga="std", display="none", m=3072, cpu="max",
                 monitor="/tmp/x.sock", serial_log="/tmp/x.log",
                 accel="kvm")
        argv = q.build_argv(iso="a.iso", fw_cfg="rootfs.img")
        joined = " ".join(argv)
        assert "-vga std" in joined
        assert "-display none" in joined
        assert "-accel kvm" in joined
        assert "-cpu max" in joined
        assert "name=opt/c6rootfs,file=rootfs.img" in joined
        assert "-serial file:/tmp/x.log" in joined
    check("qemu-argv", t_argv)

    # 9) wait_serial（日志追加）
    def t_wait_serial():
        path = tempfile.mktemp(prefix="c6qg-ser-", suffix=".log")
        open(path, "wb").close()
        q = Qemu(serial_log=path, monitor=tempfile.mktemp(prefix="c6qg-mon-"))
        stop = threading.Event()

        def writer():
            time.sleep(0.15)
            with open(path, "ab") as f:
                f.write(b"boot...\ng5-ready\n")
        t = threading.Thread(target=writer)
        t.start()
        line = q.wait_serial("g5-ready", timeout=3)
        stop.set()
        t.join()
        assert line == "g5-ready", line
        os.unlink(path)
    check("wait-serial", t_wait_serial)

    # 10) monitor_cmd 对假 QEMU monitor 工作
    def t_monitor():
        path = tempfile.mktemp(prefix="c6qg-mon-", suffix=".sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        srv.listen(1)
        seen = []

        def server():
            conn, _ = srv.accept()
            conn.sendall(b"QEMU fake monitor\r\n(qemu) ")
            buf = b""
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
                if b"\n" in buf:
                    cmd, _, buf = buf.partition(b"\n")
                    seen.append(cmd.decode().strip())
                    conn.sendall(b"(qemu) ")
            conn.close()

        t = threading.Thread(target=server, daemon=True)
        t.start()
        q = Qemu(monitor=path, serial_log=tempfile.mktemp(prefix="c6qg-ser-"))
        q.monitor_cmd("screendump /tmp/a.ppm", timeout=2)
        time.sleep(0.05)
        srv.close()
        os.unlink(path)
        assert "screendump /tmp/a.ppm" in seen, seen
    check("monitor-cmd", t_monitor)

    if failures:
        for name, exc in failures:
            print("FAIL: qemu_gui selftest %s: %s" % (name, exc), file=sys.stderr)
        print("FAIL: qemu_gui selftest（%d/%d）" %
              (len(checks), len(checks) + len(failures)))
        return 1
    print("PASS: qemu_gui selftest（%d/%d checks）" % (len(checks), len(checks)))
    return 0


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _cli_wait_serial(args):
    q = Qemu(serial_log=args.file, monitor=args.socket or
             tempfile.mktemp(prefix="c6qg-mon-", suffix=".sock"))
    patterns = args.match or ["C6READY"]
    fail_on = args.fail_on or None
    try:
        _, line = q.wait_serial_any(patterns, timeout=args.timeout,
                                    fail_on=fail_on, pid=args.pid)
    except QemuEarlyExit as exc:
        print("FAIL: %s" % exc, file=sys.stderr)
        return 2
    except (QemuTimeout, QemuError) as exc:
        print("FAIL: %s" % exc, file=sys.stderr)
        return 3
    print(line)
    return 0


def _cli_monitor(args):
    q = Qemu(monitor=args.socket,
             serial_log=args.serial_log or tempfile.mktemp(prefix="c6qg-ser-"))
    if args.command:
        for cmd in args.command:
            print(q.monitor_cmd(cmd).strip())
    if args.sendkey:
        for key in args.sendkey:
            q.sendkey(key)
    if args.screendump:
        print(q.screendump(args.screendump))
    if args.quit:
        try:
            q.monitor_cmd("quit", timeout=1.0)
        except Exception:
            pass
    return 0


def _cli_qmp(args):
    """向 QMP socket 发一条 execute（先握手 qmp_capabilities）。"""
    import socket as _sock

    def rd(f):
        line = f.readline()
        if not line:
            raise SystemExit("qmp: 连接被关闭")
        return line.strip()

    sk = _sock.socket(_sock.AF_UNIX, _sock.SOCK_STREAM)
    sk.settimeout(args.timeout)
    sk.connect(args.socket)
    f = sk.makefile("rwb")
    greet = rd(f)
    print(greet)
    f.write(b'{"execute":"qmp_capabilities"}\n')
    f.flush()
    while True:
        line = rd(f)
        print(line)
        if b'"return"' in line:
            break
    cmd = '{"execute":"%s"}' % args.execute
    f.write((cmd + "\n").encode())
    f.flush()
    while True:
        line = rd(f)
        print(line)
        if b'"return"' in line or b'"error"' in line:
            break
    sk.close()
    return 0


def _cli_ppm(args):
    p = PPM.read(args.file)
    if args.info:
        print("P6 %dx%d maxval=%d" % (p.width, p.height, p.maxval))
    if args.pixel:
        for spec in args.pixel:
            x, y = [int(v) for v in spec.split(",")[:2]]
            print("%d,%d=%d,%d,%d" % ((x, y) + p.pixel(x, y)))
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv == ["--selftest"]:
        return _selftest()

    ap = argparse.ArgumentParser(description="QEMU GUI 测试封装")
    ap.add_argument("--selftest", action="store_true", help="运行纯解析自测")
    sub = ap.add_subparsers(dest="cmd")

    p = sub.add_parser("selftest", help="运行纯解析自测")
    p.set_defaults(func=lambda a: _selftest())

    p = sub.add_parser("wait-serial", help="等待串口日志出现标记")
    p.add_argument("--file", required=True)
    p.add_argument("--match", action="append", default=[])
    p.add_argument("--fail-on", action="append", default=[])
    p.add_argument("--timeout", type=float, default=60.0)
    p.add_argument("--socket")
    p.add_argument("--pid", type=int)
    p.set_defaults(func=_cli_wait_serial)

    p = sub.add_parser("monitor", help="向 QEMU monitor 发命令")
    p.add_argument("--socket", required=True)
    p.add_argument("--command", action="append", default=[])
    p.add_argument("--sendkey", action="append", default=[])
    p.add_argument("--screendump")
    p.add_argument("--serial-log")
    p.add_argument("--quit", action="store_true")
    p.set_defaults(func=_cli_monitor)

    p = sub.add_parser("qmp", help="向 QMP socket 发 execute")
    p.add_argument("--socket", required=True)
    p.add_argument("--execute", required=True)
    p.add_argument("--timeout", type=float, default=10.0)
    p.set_defaults(func=_cli_qmp)

    p = sub.add_parser("ppm", help="检查 PPM 像素")
    p.add_argument("--file", required=True)
    p.add_argument("--pixel", action="append", default=[])
    p.add_argument("--info", action="store_true")
    p.set_defaults(func=_cli_ppm)

    args = ap.parse_args(argv)
    if args.selftest:
        return _selftest()
    if not getattr(args, "func", None):
        ap.print_help()
        return 2
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
