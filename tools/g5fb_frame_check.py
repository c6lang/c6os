#!/usr/bin/env python3
"""g5fb 首帧完整性检查：红色测试页 + 左上黑色 "hi"。

现有 tools/ppm_check.py 只按红占比判断"像测试页"，抓不到两类坏帧：
  - 大块纯黑矩形（253x153 @255,102 这种没画完的 raster tile）；
  - 整页纯红、连 "hi" 都没画（截图早于文字 raster）。
本工具按"文字在位 + 文字区外无大片纯黑"检查 PPM screendump，并可选
用串口里的 `g5fb-px avg=R,G,B max=... n=...` 反推暗像素数交叉验证。

判据（对 800x600 标准红色测试页）：
  1) 纯黑/接近黑（每通道 <= --dark-tol，默认 40）像素总数 dark；
  2) 文字区 y<60 且 x<100 的暗像素 >= --min-text-dark（默认 150）；
  3) 文字区之外的暗像素 < --max-outside-dark（默认 1000，抓黑块）；
  4) 给了 --serial 且日志里有 g5fb-px 行时，按 dark_n=(255-R)*n/255
     估算，要求 --serial-min <= dark_n <= --serial-max（默认 150..3000，
     同时抓 avg=234 的大黑块和 avg=255 的整页纯红缺字）。

用法：
    python3 tools/g5fb_frame_check.py --ppm g5fb.ppm
    python3 tools/g5fb_frame_check.py --ppm g5fb.ppm --serial serial.log
    python3 tools/g5fb_frame_check.py --selftest

退出码：0 PASS，1 判据失败，2 解析/IO 错误。
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from qemu_gui import PPM, PPMError  # noqa: E402

TEXT_X = 100
TEXT_Y = 60
DEFAULT_DARK_TOL = 40
DEFAULT_MIN_TEXT_DARK = 150
DEFAULT_MAX_OUTSIDE_DARK = 1000
DEFAULT_SERIAL_MIN = 150
DEFAULT_SERIAL_MAX = 3000

_G5FB_PX = re.compile(
    r"g5fb-px\s+avg=(\d+),(\d+),(\d+)\s+max=(\d+),(\d+),(\d+)\s+n=(\d+)")


def analyze_ppm(p, dark_tol):
    """统计暗像素：文字区(y<60,x<100)内/外各多少，并给出区外暗像素包围盒。"""
    w, h = p.width, p.height
    px = p.pixels
    text_dark = 0
    outside_dark = 0
    minx, miny, maxx, maxy = w, h, -1, -1
    text_x = min(TEXT_X, w)
    for y in range(h):
        base = y * w * 3
        in_text_row = y < TEXT_Y
        for x in range(w):
            o = base + x * 3
            if px[o] <= dark_tol and px[o + 1] <= dark_tol and \
                    px[o + 2] <= dark_tol:
                if in_text_row and x < text_x:
                    text_dark += 1
                else:
                    outside_dark += 1
                    if x < minx:
                        minx = x
                    if x > maxx:
                        maxx = x
                    if y < miny:
                        miny = y
                    if y > maxy:
                        maxy = y
    bbox = None if maxx < 0 else (minx, miny, maxx, maxy)
    return {
        "width": w,
        "height": h,
        "dark": text_dark + outside_dark,
        "text_dark": text_dark,
        "outside_dark": outside_dark,
        "dark_bbox": bbox,
    }


def parse_serial(path):
    """返回日志里最后一条 g5fb-px 的解析结果；没有则 None。"""
    last = None
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for lineno, line in enumerate(f, 1):
            for m in _G5FB_PX.finditer(line):
                avg = tuple(int(m.group(i)) for i in (1, 2, 3))
                mx = tuple(int(m.group(i)) for i in (4, 5, 6))
                n = int(m.group(7))
                last = {
                    "lineno": lineno,
                    "avg": avg,
                    "max": mx,
                    "n": n,
                    # g5shot 打印的是整数均值；用红色通道反推暗像素数。
                    "dark_n": (255 - avg[0]) * n / 255.0,
                }
    return last


def check(ppm_path, serial_path, args):
    """跑全部判据；返回 (rc, problems, notes, stats)。"""
    problems = []
    notes = []
    try:
        p = PPM.read(ppm_path)
    except (PPMError, OSError) as e:
        print("g5fb-frame: %s" % e, file=sys.stderr)
        return 2, problems, notes, None

    st = analyze_ppm(p, args.dark_tol)
    if st["text_dark"] < args.min_text_dark:
        problems.append(
            "text_dark=%d < %d（文字区 y<%d,x<%d 没画上字）" %
            (st["text_dark"], args.min_text_dark, TEXT_Y, TEXT_X))
    if st["outside_dark"] >= args.max_outside_dark:
        problems.append(
            "outside_dark=%d >= %d（文字区外有 %s 的纯黑区域）" %
            (st["outside_dark"], args.max_outside_dark,
             "bbox=%s" % (st["dark_bbox"],) if st["dark_bbox"] else "成片暗像素"))

    if serial_path:
        try:
            s = parse_serial(serial_path)
        except OSError as e:
            print("g5fb-frame: %s" % e, file=sys.stderr)
            return 2, problems, notes, st
        if s is None:
            notes.append("serial: 日志里没有 g5fb-px 行，跳过串口估算")
        else:
            notes.append(
                "serial: g5fb-px avg=%d,%d,%d max=%d,%d,%d n=%d -> "
                "dark_n≈%.0f" % (s["avg"] + s["max"] + (s["n"], s["dark_n"])))
            if s["n"] <= 0:
                problems.append("serial: n=%d 非法" % s["n"])
            elif not (args.serial_min <= s["dark_n"] <= args.serial_max):
                problems.append(
                    "serial dark_n≈%.0f 超出 [%d,%d]"
                    "（avg=%d,0,0 n=%d，对应黑块或纯红缺字）" %
                    (s["dark_n"], args.serial_min, args.serial_max,
                     s["avg"][0], s["n"]))
    return (1 if problems else 0), problems, notes, st


def run(ppm_path, serial_path, args):
    rc, problems, notes, st = check(ppm_path, serial_path, args)
    if st is None:
        return rc
    if rc == 0:
        print("PASS: g5fb frame %dx%d dark=%d text=%d outside=%d" %
              (st["width"], st["height"], st["dark"], st["text_dark"],
               st["outside_dark"]))
    for note in notes:
        print(note)
    if rc != 0:
        for problem in problems:
            print("FAIL: %s" % problem)
        print("FAIL: g5fb 首帧不完整（%d 项判据失败）" % len(problems))
    return rc


def _write_ppm(path, width, height, rects=(), base=(255, 0, 0)):
    """写一张 P6 PPM：base 底色 + 若干纯黑矩形 (x,y,w,h)。"""
    px = bytearray(bytes(base) * (width * height))
    for (x0, y0, rw, rh) in rects:
        for y in range(y0, y0 + rh):
            off = (y * width + x0) * 3
            px[off:off + rw * 3] = b"\x00\x00\x00" * rw
    path.write_bytes(b"P6\n%d %d\n255\n" % (width, height) + bytes(px))


def _selftest():
    import pathlib
    import subprocess
    import tempfile

    script = os.path.abspath(__file__)
    stats = {"total": 0, "bad": 0}
    failures = []

    def run_case(name, ppm, want_rc, serial=None, out_sub=None,
                 err_sub=None):
        stats["total"] += 1
        argv = [sys.executable, script, "--ppm", str(ppm)]
        if serial is not None:
            argv += ["--serial", str(serial)]
        proc = subprocess.run(argv, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True)
        problems = []
        if proc.returncode != want_rc:
            problems.append("rc=%d want %d" % (proc.returncode, want_rc))
        if out_sub and out_sub not in proc.stdout:
            problems.append("stdout 缺 %r" % out_sub)
        if err_sub and err_sub not in proc.stderr:
            problems.append("stderr 缺 %r" % err_sub)
        if problems:
            stats["bad"] += 1
            failures.append("%s: %s; stdout=%r stderr=%r" %
                            (name, "; ".join(problems),
                             proc.stdout.strip(), proc.stderr.strip()))

    with tempfile.TemporaryDirectory(prefix="g5fb-frame-selftest-") as td:
        d = pathlib.Path(td)
        # 800x600 标准页：左上 "hi" 用两组黑矩形模拟（8x24 + 4x24 = 288 px）。
        text = [(10, 10, 8, 24), (26, 10, 4, 24)]
        block = [(255, 102, 253, 153)]           # 历史坏帧的 253x153 黑块

        good = d / "good.ppm"
        block_ppm = d / "block.ppm"
        all_red = d / "all-red.ppm"
        all_black = d / "all-black.ppm"
        speckle = d / "speckle.ppm"
        _write_ppm(good, 800, 600, text)
        _write_ppm(block_ppm, 800, 600, text + block)
        _write_ppm(all_red, 800, 600)
        _write_ppm(all_black, 800, 600, base=(0, 0, 0))
        _write_ppm(speckle, 800, 600, text + [(400, 300, 20, 20)])  # 400 px

        serial_ok = d / "serial-ok.log"
        serial_ok.write_text("boot...\ng5fb-px avg=254,0,0 max=255,0,0 "
                             "n=480000\ng5fb-done\n", encoding="utf-8")
        serial_block = d / "serial-block.log"
        serial_block.write_text("g5fb-px avg=234,0,0 max=255,0,0 n=480000\n",
                                encoding="utf-8")
        serial_red = d / "serial-red.log"
        serial_red.write_text("g5fb-px avg=255,0,0 max=255,0,0 n=480000\n",
                              encoding="utf-8")

        run_case("红底+小黑字", good, 0, out_sub="PASS")
        run_case("红底+253x153 黑块", block_ppm, 1,
                 out_sub="outside_dark")
        run_case("全红", all_red, 1, out_sub="text_dark")
        run_case("全黑", all_black, 1, out_sub="FAIL")
        run_case("文字外 400px 小块仍通过", speckle, 0, out_sub="PASS")
        run_case("好帧+串口 avg=254", good, 0, serial=serial_ok,
                 out_sub="dark_n≈1882")
        run_case("好帧+串口 avg=234", good, 1, serial=serial_block,
                 out_sub="serial dark_n")
        run_case("全红+串口 avg=255", all_red, 1, serial=serial_red,
                 out_sub="serial dark_n")
        run_case("文件缺失", d / "missing.ppm", 2, err_sub="g5fb-frame:")

    if failures:
        for line in failures:
            print("FAIL: g5fb_frame_check selftest %s" % line,
                  file=sys.stderr)
        print("FAIL: g5fb_frame_check selftest（%d/%d checks）" %
              (stats["total"] - stats["bad"], stats["total"]))
        return 1
    print("PASS: g5fb_frame_check selftest（%d/%d checks）" %
          (stats["total"], stats["total"]))
    return 0


def main():
    ap = argparse.ArgumentParser(
        description="g5fb 首帧完整性检查（红底测试页 + 左上黑字 + 无黑块）")
    ap.add_argument("--selftest", action="store_true",
                    help="运行内置合成 PPM 自测（不读外部文件）")
    ap.add_argument("--ppm", help="800x600 P6 PPM（VGA screendump）")
    ap.add_argument("--serial", help="可选：串口日志，解析 g5fb-px 行")
    ap.add_argument("--dark-tol", type=int, default=DEFAULT_DARK_TOL,
                    help="每通道 <= 该值算暗像素（默认 %d）" %
                    DEFAULT_DARK_TOL)
    ap.add_argument("--min-text-dark", type=int,
                    default=DEFAULT_MIN_TEXT_DARK,
                    help="文字区暗像素下限（默认 %d）" %
                    DEFAULT_MIN_TEXT_DARK)
    ap.add_argument("--max-outside-dark", type=int,
                    default=DEFAULT_MAX_OUTSIDE_DARK,
                    help="文字区外暗像素上限（默认 %d）" %
                    DEFAULT_MAX_OUTSIDE_DARK)
    ap.add_argument("--serial-min", type=int, default=DEFAULT_SERIAL_MIN,
                    help="串口暗像素估算下限（默认 %d）" % DEFAULT_SERIAL_MIN)
    ap.add_argument("--serial-max", type=int, default=DEFAULT_SERIAL_MAX,
                    help="串口暗像素估算上限（默认 %d）" % DEFAULT_SERIAL_MAX)
    a = ap.parse_args()

    if a.selftest:
        return _selftest()
    if not a.ppm:
        print("g5fb-frame: --ppm required", file=sys.stderr)
        return 2
    return run(a.ppm, a.serial, a)


if __name__ == "__main__":
    sys.exit(main())
