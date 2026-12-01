#!/bin/bash
# G5-FB 验收：Chrome 131 自己渲染的首帧真的出现在 /dev/fb0 上。
#
# 路径：Chrome `--headless=old --screenshot=/tmp/g5shot.png <红色测试页>` 渲染
# 首帧 → guest 里的 /usr/bin/g5shot 解码 PNG 并按 fb 分辨率缩放写 /dev/fb0 →
# QEMU screendump 采样中间区域，断言"红底测试页"占比。
#
# 与 tools/check-linuxabi-g5.sh（Wayland 交互路径）的关系见
# docs/linux-abi-gui-chrome.md D.5/D.7：Wayland 交互那条路 Chrome 在 registry
# 往返之后不再发 bind，本脚本用 Chrome 官方 headless 渲染先拿到"首帧像素上屏"
# 的验收证据。两条路互补，不互相取代。
set -euo pipefail
cd "$(dirname "$0")/.."

G5_MEM="${G5_MEM:-3072}"
G5_TIMEOUT="${G5_TIMEOUT:-240}"
G5_SETTLE_SECONDS="${G5_SETTLE_SECONDS:-4}"
G5_WIDTH="${G5_WIDTH:-800}"
G5_HEIGHT="${G5_HEIGHT:-600}"
G5_REGION="${G5_REGION:-80,120,640,400}"
G5_BG_RGB="${G5_BG_RGB:-255,0,0}"
G5_REGION_RATIO="${G5_REGION_RATIO:-0.35}"
G5_REGION_TOL="${G5_REGION_TOL:-24}"

ISO="build/x86/g5fb/g5fb.iso"
ROOTFS="build/x86/alpine/chrome/rootfs.img"
TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g5fb-$TS"
SER="$ART/serial.log"
SHOT="$ART/g5fb.ppm"
MON="/tmp/c6g5fb-mon-$TS.sock"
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
    echo "FAIL: linuxabi-g5-fb（$1）"
    echo "G5FB: artifacts=$ART"
    exit 1
}

if [ "${G5_SKIP_BUILD:-0}" != "1" ]; then
    if ! make x86-g5fb-run >"$ART/build.log" 2>&1; then
        fail "make x86-g5fb-run 失败（日志 $ART/build.log）"
    fi
else
    echo "G5FB: 跳过 make（G5_SKIP_BUILD=1）"
fi
[ -f "$ISO" ] || fail "缺少 $ISO（先 make x86-g5fb）"
[ -f "$ROOTFS" ] || fail "缺少 $ROOTFS"

"$(command -v qemu-system-x86_64)" \
    -accel kvm -cpu host -m "$G5_MEM" \
    -cdrom "$ISO" -boot d \
    -drive format=raw,file=build/x86/alpine/data.img,if=ide \
    -fw_cfg "name=opt/c6rootfs,file=$ROOTFS" \
    -vga std -display none \
    -monitor "unix:$MON,server,nowait" \
    -serial "file:$SER" \
    -no-reboot >"$ART/qemu.out" 2>&1 &
QPID=$!

set +e
python3 tools/qemu_gui.py wait-serial \
    --file "$SER" --match "g5fb-done" \
    --fail-on "g5fb-rc=[1-9]|Kernel panic|PANIC|Oops:" \
    --timeout "$G5_TIMEOUT" --pid "$QPID" >"$ART/wait.txt" 2>"$ART/wait.err"
RC=$?
set -e
case "$RC" in
    0) echo "G5FB: 串口出现 g5fb-done" ;;
    2) fail "guest 阶段失败（$(head -n 1 "$ART/wait.err")）" ;;
    3) fail "等待 g5fb-done 超时（${G5_TIMEOUT}s）" ;;
    *) fail "串口等待器异常 rc=$RC（$(head -n 1 "$ART/wait.err")）" ;;
esac

sleep "$G5_SETTLE_SECONDS"
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT" --serial-log "$SER" >"$ART/screendump.log" 2>&1; then
    fail "QEMU screendump 失败（见 $ART/screendump.log）"
fi
[ -f "$SHOT" ] || fail "screendump 未生成 $SHOT"

if ! python3 tools/ppm_check.py --file "$SHOT" \
        --min-w "$G5_WIDTH" --min-h "$G5_HEIGHT" --nonblank \
        --region-color "$G5_REGION,$G5_BG_RGB,$G5_REGION_RATIO,$G5_REGION_TOL" \
        >"$ART/ppm.log" 2>&1; then
    fail "首帧像素断言失败（fb0 上没有红色测试页；$(tail -n 1 "$ART/ppm.log")）"
fi

# 红占比只证明"像测试页"；再查完整性（左上"hi"在位、文字区外无大片纯黑），
# 并可用串口 g5fb-px 反推暗像素数抓"整页纯红缺字 / avg=234 黑块"。
if ! python3 tools/g5fb_frame_check.py --ppm "$SHOT" --serial "$SER" \
        >"$ART/frame.log" 2>&1; then
    cat "$ART/frame.log" >&2 || true
    fail "首帧完整性断言失败（黑块/缺字，见 $ART/frame.log）"
fi
echo "G5FB: 首帧完整性 $(head -n 1 "$ART/frame.log")"

echo "PASS: linuxabi-g5-fb（Chrome 131 首帧像素上屏：fb0 采样到红色测试页）"
echo "G5FB: artifacts=$ART"
exit 0
