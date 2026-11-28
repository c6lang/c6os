#!/bin/bash
# G5 验收（C3）：Chrome 131 以 --ozone-platform=wayland 连到 c6wl，
# 显示窗口、接受键盘输入并改变页面内容。
#
# 当前状态（RED）：guest Chrome 真实浏览器模式仍会 SIGSEGV，本脚本预期
# FAIL。失败时保留串口日志、QEMU 命令和截图到
# build/x86/artifacts/g5-<timestamp>/，便于下一轮定位。
#
# 依赖：
#   - KVM（/dev/kvm）
#   - build/x86/alpine/chrome/{chrome.iso,rootfs.img}
#   - guest kScript 打印 g5-ready；详细片段见
#     docs/linux-abi-g5-wayland-gaps.md 的“guest 接入片段”。
#
# 用法：
#   bash tools/check-linuxabi-g5.sh
#   G5_SKIP_BUILD=1 bash tools/check-linuxabi-g5.sh   # 已有 ISO 时跳过 make
set -euo pipefail
cd "$(dirname "$0")/.."

# ---- 常量区 -------------------------------------------------------------
QEMU_BIN="${QEMU_BIN:-qemu-system-x86_64}"
G5_MEM="${G5_MEM:-3072}"
G5_TIMEOUT="${G5_TIMEOUT:-300}"        # 文档 §7.7：quick 300s
# Chrome 在浏览器模式下要跑完 profile/网络/合成器初始化才提交第一帧，实测
# 从 g5-ready 到首帧约 20~30 s（headless 快得多）。8 s 会在 Chrome 还没画出
# 东西时就 screendump，断言必然失败；给到 40 s 并把按键后的等待也放宽。
G5_SETTLE_SECONDS="${G5_SETTLE_SECONDS:-40}"
G5_KEY_SETTLE_SECONDS="${G5_KEY_SETTLE_SECONDS:-8}"
G5_WIDTH="${G5_WIDTH:-800}"
G5_HEIGHT="${G5_HEIGHT:-600}"
G5_READY_MARKER="${G5_READY_MARKER:-g5-ready}"
G5_FAIL_RE="${G5_FAIL_RE:-g5-fail|Segmentation fault|SIGSEGV|Kernel panic|PANIC|Oops:}"
# Chrome 内容区（避开 tab strip / 地址栏）：800x600 窗口中取中间偏下。
G5_REGION="${G5_REGION:-80,120,640,400}"
G5_BG_RGB="${G5_BG_RGB:-255,0,0}"      # 测试页背景 #ff0000
G5_KEY_RGB="${G5_KEY_RGB:-0,255,0}"    # keydown 后 JS 改为 #00ff00
G5_REGION_RATIO="${G5_REGION_RATIO:-0.35}"
G5_REGION_TOL="${G5_REGION_TOL:-24}"
G5_DIFF_MIN_PIXELS="${G5_DIFF_MIN_PIXELS:-1000}"

ISO="build/x86/g5/g5.iso"
ROOTFS="build/x86/alpine/chrome/rootfs.img"
TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g5-$TS"
SER="$ART/serial.log"
SHOT="$ART/g5.ppm"
SHOT_KEY="$ART/g5-after-key.ppm"
MON="/tmp/c6g5-mon-$TS.sock"
QEMU_OUT="$ART/qemu.out"
BUILD_LOG="$ART/build.log"
QPID=""

mkdir -p "$ART"
: >"$SER"

cleanup() {
    if [ -n "${QPID:-}" ]; then
        kill "$QPID" 2>/dev/null || true
        wait "$QPID" 2>/dev/null || true
    fi
    rm -f "$MON"
}
trap cleanup EXIT INT TERM

fail() {
    echo "FAIL: linuxabi-g5（$1）" >&2
    echo "artifacts: $ART" >&2
    if [ -f "$SER" ]; then
        echo "---- serial tail ----" >&2
        tail -n 40 "$SER" >&2 || true
    fi
    if [ -f "$QEMU_OUT" ]; then
        echo "---- qemu tail ----" >&2
        tail -n 20 "$QEMU_OUT" >&2 || true
    fi
    exit 1
}

# ---- 0) 前置检查 --------------------------------------------------------
command -v "$QEMU_BIN" >/dev/null 2>&1 || fail "找不到 $QEMU_BIN"
[ -r /dev/kvm ] || fail "没有 /dev/kvm，G5 必须使用 KVM"
[ -f tools/qemu_gui.py ] || fail "缺少 tools/qemu_gui.py"
[ -f tools/ppm_check.py ] || fail "缺少 tools/ppm_check.py"

# ---- 1) 构建 ------------------------------------------------------------
if [ "${G5_SKIP_BUILD:-0}" = "1" ]; then
    echo "G5: 跳过 make x86-g5-run（G5_SKIP_BUILD=1）"
else
    if ! make x86-g5-run >"$BUILD_LOG" 2>&1; then
        fail "make x86-g5-run 失败（日志 $BUILD_LOG）"
    fi
fi
[ -f "$ISO" ] || fail "缺少 $ISO"
[ -f "$ROOTFS" ] || fail "缺少 $ROOTFS"

# 快速失败：guest kScript 尚未接入 g5-ready 时，不要在 QEMU 上空等 300s。
# 这是 G5 的 RED 门禁；主代理接入后此检查自然通过。
if ! grep -q 'g5-ready' tests/t_iso_alpine.c6 2>/dev/null; then
    fail "guest kScript 尚未接入 g5-ready（tests/t_iso_alpine.c6）"
fi

# ---- 2) 启动 QEMU（与文档 §6 参数一致） --------------------------------
# shellcheck disable=SC2086
"$QEMU_BIN" \
    -accel kvm -cpu host -m "$G5_MEM" \
    -cdrom "$ISO" -boot d \
    -drive format=raw,file=build/x86/alpine/data.img,if=ide \
    -fw_cfg "name=opt/c6rootfs,file=$ROOTFS" \
    -vga std -display none \
    -monitor "unix:$MON,server,nowait" \
    -serial "file:$SER" \
    -no-reboot >"$QEMU_OUT" 2>&1 &
QPID=$!

# 记录实际 QEMU 命令行，便于失败复现。
if [ -r "/proc/$QPID/cmdline" ]; then
    tr '\0' ' ' <"/proc/$QPID/cmdline" >"$ART/qemu.cmdline" || true
    echo >>"$ART/qemu.cmdline" || true
fi

# ---- 3) 等 g5-ready ----------------------------------------------------
set +e
python3 tools/qemu_gui.py wait-serial \
    --file "$SER" --match "$G5_READY_MARKER" --fail-on "$G5_FAIL_RE" \
    --timeout "$G5_TIMEOUT" --pid "$QPID" >"$ART/ready.txt" 2>"$ART/ready.err"
WAIT_RC=$?
set -e
case "$WAIT_RC" in
    0)
        echo "G5: serial 出现 $G5_READY_MARKER"
        ;;
    2)
        fail "启动阶段出现失败标记（$(head -n 1 "$ART/ready.err")）"
        ;;
    3)
        fail "等待 $G5_READY_MARKER 超时（${G5_TIMEOUT}s；guest G5 kScript 未接入或 Chrome 未建窗口）"
        ;;
    *)
        fail "串口等待器异常 rc=$WAIT_RC（$(head -n 1 "$ART/ready.err")）"
        ;;
esac

# ---- 4) 让 Chrome 完成首帧，然后截屏断言 -------------------------------
sleep "$G5_SETTLE_SECONDS"
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT" --serial-log "$SER" >"$ART/screendump.log" 2>&1; then
    fail "QEMU screendump 失败（见 $ART/screendump.log）"
fi
[ -f "$SHOT" ] || fail "screendump 未生成 $SHOT"

if ! python3 tools/ppm_check.py --file "$SHOT" \
        --min-w "$G5_WIDTH" --min-h "$G5_HEIGHT" --nonblank \
        --region-color "$G5_REGION,$G5_BG_RGB,$G5_REGION_RATIO,$G5_REGION_TOL" \
        >"$ART/ppm-before.log" 2>&1; then
    cp "$ART/ppm-before.log" "$ART/ppm-before.fail" 2>/dev/null || true
    fail "首帧像素断言失败（窗口未显示红色测试页；$(tail -n 1 "$ART/ppm-before.log")）"
fi

# ---- 5) 键盘输入：sendkey 后页面背景必须变化 ---------------------------
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --sendkey a --serial-log "$SER" >"$ART/sendkey.log" 2>&1; then
    fail "QEMU sendkey 失败（见 $ART/sendkey.log）"
fi
sleep "$G5_KEY_SETTLE_SECONDS"
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT_KEY" --serial-log "$SER" >"$ART/screendump-key.log" 2>&1; then
    fail "QEMU screendump（按键后）失败（见 $ART/screendump-key.log）"
fi

if ! python3 tools/ppm_check.py --file "$SHOT_KEY" \
        --min-w "$G5_WIDTH" --min-h "$G5_HEIGHT" --nonblank \
        --region-color "$G5_REGION,$G5_KEY_RGB,$G5_REGION_RATIO,$G5_REGION_TOL" \
        --diff "$SHOT" --diff-rect "$G5_REGION" \
        --diff-min-pixels "$G5_DIFF_MIN_PIXELS" --diff-tol 16 \
        >"$ART/ppm-after.log" 2>&1; then
    fail "键盘输入像素断言失败（页面未因 keydown 改变；$(tail -n 1 "$ART/ppm-after.log")）"
fi

# ---- 6) 成功 ------------------------------------------------------------
echo "PASS: linuxabi-g5（Chrome Wayland 窗口 + 键盘输入改变页面）"
echo "G5: artifacts=$ART"
exit 0