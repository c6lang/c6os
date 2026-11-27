#!/usr/bin/env python3
"""校验 P6 PPM：尺寸 + 像素/区域/差异。

兼容旧接口（check-linuxabi-g3/g4 使用）：
  python3 tools/ppm_check.py --file x.ppm --nonblank \
      --pixel 400,300,0,255,0,2

文档 §7.7 新增接口：
  --image 与 --file 等价
  --pixel 400,300=#00ff00[,tol]
  --region x,y,w,h,min_nonblank_ratio[,tol]
  --region-color x,y,w,h,r,g,b,min_ratio[,tol]
  --diff 另一张.ppm [--diff-rect x,y,w,h] [--diff-min-pixels N] [--diff-tol T]

退出码：0 PASS，1 断言失败，2 解析/IO 错误。
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from qemu_gui import PPM, PPMError  # noqa: E402

_HEX6 = re.compile(r"#([0-9a-fA-F]{6})")
_HEX8 = re.compile(r"#([0-9a-fA-F]{8})")
_HEX3 = re.compile(r"#([0-9a-fA-F]{3})")


def _parse_hex(spec):
    m = _HEX6.fullmatch(spec)
    if m:
        h = m.group(1)
        return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    m = _HEX8.fullmatch(spec)
    if m:
        h = m.group(1)
        return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    m = _HEX3.fullmatch(spec)
    if m:
        h = m.group(1)
        return tuple(int(c * 2, 16) for c in h)
    raise ValueError("bad hex color %r" % spec)


def _parse_pixel(spec):
    """返回 (x,y,r,g,b,tol)。支持旧 x,y,r,g,b[,tol] 与新 x,y=#RRGGBB[,tol]。"""
    m = re.fullmatch(r"(\d+),(\d+)=(#[0-9a-fA-F]+)(?:,(\d+))?", spec)
    if m:
        x, y = int(m.group(1)), int(m.group(2))
        r, g, b = _parse_hex(m.group(3))
        tol = int(m.group(4)) if m.group(4) is not None else 2
        return x, y, r, g, b, tol
    parts = [int(v) for v in spec.split(",")]
    if len(parts) < 5 or len(parts) > 6:
        raise ValueError("bad --pixel spec %r" % spec)
    x, y, r, g, b = parts[:5]
    tol = parts[5] if len(parts) > 5 else 2
    return x, y, r, g, b, tol


def _parse_region(spec, color):
    parts = spec.split(",")
    try:
        if color:
            if len(parts) < 8 or len(parts) > 9:
                raise ValueError("bad --region-color spec %r" % spec)
            x, y, w, h, r, g, b = [int(v) for v in parts[:7]]
            ratio = float(parts[7])
            tol = int(parts[8]) if len(parts) > 8 else 8
            return (x, y, w, h, (r, g, b),
                    ratio / 100.0 if ratio > 1 else ratio, tol)
        if len(parts) < 5 or len(parts) > 6:
            raise ValueError("bad --region spec %r" % spec)
        x, y, w, h = [int(v) for v in parts[:4]]
        ratio = float(parts[4])
        tol = int(parts[5]) if len(parts) > 5 else 8
        return x, y, w, h, None, ratio / 100.0 if ratio > 1 else ratio, tol
    except ValueError as exc:
        if "bad --region" in str(exc):
            raise
        raise ValueError("bad region spec %r: %s" % (spec, exc))


def _selftest():
    """内置自测：临时目录合成 PPM，逐条调用 CLI 并断言 0/1/2 退出码。"""
    import pathlib
    import subprocess
    import tempfile

    script = os.path.abspath(__file__)
    stats = {"total": 0, "bad": 0}
    failures = []

    def write_ppm(path, width, height, pixel_fn, magic=b"P6"):
        data = bytearray()
        for y in range(height):
            for x in range(width):
                data.extend(pixel_fn(x, y))
        path.write_bytes(magic + b"\n%d %d\n255\n" % (width, height) +
                         bytes(data))

    def run(name, args, want_rc, out_sub=None, err_sub=None):
        stats["total"] += 1
        proc = subprocess.run([sys.executable, script] + args,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True)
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

    with tempfile.TemporaryDirectory(prefix="ppm-check-selftest-") as td:
        d = pathlib.Path(td)

        def base_px(x, y):
            return (255, 0, 0) if x < 3 else (0, 255, 0)

        def changed_px(x, y):
            return (0, 0, 255) if x < 2 and y < 2 else base_px(x, y)

        def blank_px(x, y):
            return (10, 20, 30)

        base = d / "base.ppm"
        changed = d / "changed.ppm"
        blank = d / "blank.ppm"
        bad = d / "bad.ppm"
        trunc = d / "trunc.ppm"
        write_ppm(base, 6, 4, base_px)
        write_ppm(changed, 6, 4, changed_px)
        write_ppm(blank, 6, 4, blank_px)
        write_ppm(bad, 6, 4, base_px, magic=b"P5")
        trunc.write_bytes(b"P6\n6 4\n255\n" + b"\x00" * 10)

        B = str(base)
        C = str(changed)
        BL = str(blank)

        # 基础/别名 + 旧 pixel 格式 + hex pixel 格式
        run("nonblank 通过", ["--file", B, "--nonblank"], 0)
        run("--image 别名", ["--image", B, "--pixel", "0,0,255,0,0,0"], 0)
        run("旧 pixel 格式", ["--file", B, "--pixel", "0,0,255,0,0,5"], 0)
        run("hex pixel 格式", ["--file", B, "--pixel", "0,0=#ff0000,0"], 0)
        run("pixel 不符", ["--file", B, "--pixel", "0,0,0,255,0,0"], 1)

        # min-w/min-h
        run("min-w/min-h 通过", ["--file", B, "--min-w", "6", "--min-h", "4"], 0)
        run("min-w 失败", ["--file", B, "--min-w", "7"], 1)
        run("min-h 失败", ["--file", B, "--min-h", "5"], 1)

        # --region / --region-color
        run("region 通过", ["--file", B, "--region", "0,0,6,4,0.4,0"], 0)
        run("region 失败", ["--file", B, "--region", "0,0,3,4,0.4,0"], 1)
        run("region-color 通过",
            ["--file", B, "--region-color", "0,0,3,4,255,0,0,0.9,0"], 0)
        run("region-color 失败",
            ["--file", B, "--region-color", "0,0,3,4,0,255,0,0.9,0"], 1)

        # --nonblank
        run("nonblank 失败", ["--file", BL, "--nonblank"], 1)

        # --diff / --diff-rect / --diff-min-pixels / --diff-tol
        run("diff-rect 通过",
            ["--file", C, "--diff", B, "--diff-rect", "0,0,2,2",
             "--diff-min-pixels", "4", "--diff-tol", "0"], 0)
        run("diff-rect 不足",
            ["--file", C, "--diff", B, "--diff-rect", "0,0,2,2",
             "--diff-min-pixels", "5", "--diff-tol", "0"], 1)
        run("diff 全图通过",
            ["--file", C, "--diff", B, "--diff-min-pixels", "4",
             "--diff-tol", "0"], 0)
        run("diff-tol 抑制差异",
            ["--file", C, "--diff", B, "--diff-min-pixels", "1",
             "--diff-tol", "300"], 1)

        # 解析/IO 错误必须返回 2
        run("bad magic", ["--file", str(bad)], 2, err_sub="ppm:")
        run("截断文件", ["--file", str(trunc)], 2, err_sub="ppm:")
        run("文件缺失", ["--file", str(d / "missing.ppm")], 2, err_sub="ppm:")
        run("坏 pixel 参数", ["--file", B, "--pixel", "bad"], 2, err_sub="ppm:")

    if failures:
        for line in failures:
            print("FAIL: ppm_check selftest %s" % line, file=sys.stderr)
        print("FAIL: ppm_check selftest（%d/%d checks）" %
              (stats["total"] - stats["bad"], stats["total"]))
        return 1
    print("PASS: ppm_check selftest（%d/%d checks）" %
          (stats["total"], stats["total"]))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true",
                    help="运行内置 PPM 断言自测（不读外部文件）")
    ap.add_argument("--file", dest="file")
    ap.add_argument("--image", dest="file",
                    help="--file 的别名（文档 §7.7）")
    ap.add_argument("--min-w", type=int, default=1)
    ap.add_argument("--min-h", type=int, default=1)
    ap.add_argument("--pixel", action="append", default=[],
                    help="x,y,r,g,b[,tol] 或 x,y=#RRGGBB[,tol]")
    ap.add_argument("--nonblank", action="store_true")
    ap.add_argument("--region", action="append", default=[],
                    help="x,y,w,h,min_diff_ratio[,tol]（相对区域左上角）")
    ap.add_argument("--region-color", action="append", default=[],
                    help="x,y,w,h,r,g,b,min_ratio[,tol]")
    ap.add_argument("--diff", help="与另一张 PPM 比较")
    ap.add_argument("--diff-rect", default="",
                    help="x,y,w,h；默认全图")
    ap.add_argument("--diff-min-pixels", type=int, default=1,
                    help="至少多少个像素不同（默认 1）")
    ap.add_argument("--diff-tol", type=int, default=8)
    a = ap.parse_args()

    if a.selftest:
        return _selftest()

    if not a.file:
        print("ppm: --file/--image required", file=sys.stderr)
        return 2

    try:
        p = PPM.read(a.file)
    except PPMError as e:
        print("ppm: %s" % e, file=sys.stderr)
        return 2
    except OSError as e:
        print("ppm: %s" % e, file=sys.stderr)
        return 2

    if p.width < a.min_w or p.height < a.min_h:
        print("FAIL: ppm size %dx%d < %dx%d" %
              (p.width, p.height, a.min_w, a.min_h))
        return 1

    if a.nonblank and not p.is_nonblank():
        print("FAIL: ppm is a single color")
        return 1

    for spec in a.pixel:
        try:
            x, y, r, g, b, tol = _parse_pixel(spec)
        except ValueError as e:
            print("ppm: %s" % e, file=sys.stderr)
            return 2
        if not (0 <= x < p.width and 0 <= y < p.height):
            print("FAIL: pixel %d,%d outside %dx%d" % (x, y, p.width, p.height))
            return 1
        got = p.pixel(x, y)
        want = (r, g, b)
        if any(abs(got[i] - want[i]) > tol for i in range(3)):
            print("FAIL: pixel %d,%d got %s want %s (tol=%d)" %
                  (x, y, got, want, tol))
            return 1

    for spec in a.region:
        try:
            x, y, w, h, _color, ratio, tol = _parse_region(spec, False)
            got = p.region_nonblank_ratio(x, y, w, h, tol)
        except ValueError as e:
            print("ppm: %s" % e, file=sys.stderr)
            return 2
        if got + 1e-9 < ratio:
            print("FAIL: region %d,%d %dx%d nonblank ratio %.3f < %.3f" %
                  (x, y, w, h, got, ratio))
            return 1

    for spec in a.region_color:
        try:
            x, y, w, h, color, ratio, tol = _parse_region(spec, True)
            got = p.region_color_ratio(x, y, w, h, color, tol)
        except ValueError as e:
            print("ppm: %s" % e, file=sys.stderr)
            return 2
        if got + 1e-9 < ratio:
            print("FAIL: region-color %d,%d %dx%d color %s ratio %.3f < %.3f" %
                  (x, y, w, h, color, got, ratio))
            return 1

    if a.diff:
        try:
            other = PPM.read(a.diff)
        except (PPMError, OSError) as e:
            print("ppm: %s" % e, file=sys.stderr)
            return 2
        rect = None
        if a.diff_rect:
            try:
                rect = tuple(int(v) for v in a.diff_rect.split(","))
                if len(rect) != 4:
                    raise ValueError
            except ValueError:
                print("ppm: bad --diff-rect %r" % a.diff_rect, file=sys.stderr)
                return 2
        try:
            count = p.diff_count(other, rect=rect, tol=a.diff_tol)
        except (PPMError, ValueError) as e:
            print("ppm: %s" % e, file=sys.stderr)
            return 2
        if count < a.diff_min_pixels:
            print("FAIL: diff pixels %d < %d" % (count, a.diff_min_pixels))
            return 1

    print("PASS: ppm %dx%d" % (p.width, p.height))
    return 0


if __name__ == "__main__":
    sys.exit(main())