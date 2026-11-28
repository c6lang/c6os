#!/usr/bin/env bash
# tools/check-linuxabi-g5-in.sh —— G5 输入隔离验收（不跑 Chrome）。
#
# 目的：把"内核 i8042 → evdev → c6wl → 客户端 wl_keyboard.key"这一段和
# "Chrome 内部怎么处理这个 key"分开。探针 tests/wl_keyprobe.c 是我们自己的
# 最小 Wayland 客户端：收到 'a' 按下就把窗口刷成整屏绿。
#
#   看到 keyprobe-ready  → sendkey a
#   看到 keyprobe-green  → PASS（合成器这条链是好的）
#
# 用法：
#   bash tools/check-linuxabi-g5-in.sh
#   G5IN_SKIP_BUILD=1 G5IN_TIMEOUT=180 bash tools/check-linuxabi-g5-in.sh
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

QEMU_BIN="${QEMU_BIN:-qemu-system-x86_64}"
ISO="build/x86/g5in/g5in.iso"
ROOTFS="build/x86/alpine/chrome/rootfs.img"
DATA_IMG="build/x86/alpine/data.img"
MEM="${G5IN_MEM:-3072}"
TIMEOUT="${G5IN_TIMEOUT:-200}"
SETTLE="${G5IN_SETTLE:-2}"

TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g5in-$TS"
mkdir -p "$ART"

SER="$ART/serial.log"
MON="$ART/monitor.sock"
QEMU_OUT="$ART/qemu.log"
SHOT_BEFORE="$ART/before.ppm"
SHOT_AFTER="$ART/after.ppm"

fail()
{
    echo "FAIL: linuxabi-g5in（$1）" >&2
    echo "G5IN: artifacts=$ART" >&2
    exit 1
}

cleanup()
{
    if [ -n "${QPID:-}" ] && kill -0 "$QPID" 2>/dev/null; then
        kill "$QPID" 2>/dev/null || true
        wait "$QPID" 2>/dev/null || true
    fi
}
trap cleanup EXIT

# ---- 1) 构建 -----------------------------------------------------------
if [ "${G5IN_SKIP_BUILD:-0}" != "1" ]; then
    echo "G5IN: 构建 $ISO ..."
    if ! make x86-g5in-run >"$ART/build.log" 2>&1; then
        fail "make x86-g5in-run 失败（日志 $ART/build.log）"
    fi
else
    echo "G5IN: 跳过 make（G5IN_SKIP_BUILD=1）"
fi

[ -f "$ISO" ] || fail "缺少 $ISO（先 make x86-g5in）"
[ -f "$ROOTFS" ] || fail "缺少 $ROOTFS（先 make x86-chrome）"
[ -f "$DATA_IMG" ] || fail "缺少 $DATA_IMG（先 make x86-chrome）"

# ---- 2) 启动 QEMU ------------------------------------------------------
# shellcheck disable=SC2086
"$QEMU_BIN" \
    -accel kvm -cpu host -m "$MEM" \
    -cdrom "$ISO" -boot d \
    -drive format=raw,file="$DATA_IMG",if=ide \
    -fw_cfg "name=opt/c6rootfs,file=$ROOTFS" \
    -vga std -display none \
    -monitor "unix:$MON,server,nowait" \
    -serial "file:$SER" \
    -no-reboot >"$QEMU_OUT" 2>&1 &
QPID=$!

if [ -r "/proc/$QPID/cmdline" ]; then
    tr '\0' ' ' <"/proc/$QPID/cmdline" >"$ART/qemu.cmdline" || true
    echo >>"$ART/qemu.cmdline" || true
fi

# ---- 3) 等 keyprobe-ready ---------------------------------------------
set +e
python3 tools/qemu_gui.py wait-serial \
    --file "$SER" --match 'keyprobe-ready' \
    --fail-on 'keyprobe-err=|keyprobe-timeout|Kernel panic|PANIC|Oops:' \
    --timeout "$TIMEOUT" --pid "$QPID" >"$ART/ready.txt" 2>"$ART/ready.err"
WAIT_RC=$?
set -e
case "$WAIT_RC" in
    0) echo "G5IN: 探针窗口已上屏（keyprobe-ready）" ;;
    2) fail "启动阶段出现失败标记（$(head -n 1 "$ART/ready.err")）" ;;
    3) fail "等待 keyprobe-ready 超时（${TIMEOUT}s；见 $SER）" ;;
    *) fail "串口等待器异常 rc=$WAIT_RC（$(head -n 1 "$ART/ready.err")）" ;;
esac

sleep "$SETTLE"

# 先截一张：红屏，证明探针窗口真的画上去了。
if python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT_BEFORE" --serial-log "$SER" \
        >"$ART/shot-before.log" 2>&1; then
    python3 tools/ppm_check.py --file "$SHOT_BEFORE" --min-w 800 --min-h 600 \
        --nonblank --region-color "80,120,640,400,255,0,0,0.350,24" \
        >"$ART/ppm-before.log" 2>&1 || \
        echo "G5IN: 提示：按键前红色断言未过（见 $ART/ppm-before.log）" >&2
else
    echo "G5IN: 提示：按键前 screendump 失败（见 $ART/shot-before.log）" >&2
fi

# ---- 4) sendkey a ------------------------------------------------------
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --sendkey a --serial-log "$SER" >"$ART/sendkey.log" 2>&1; then
    fail "QEMU sendkey 失败（见 $ART/sendkey.log）"
fi
echo "G5IN: 已发送 sendkey a"

# ---- 5) 等 keyprobe-green ---------------------------------------------
set +e
python3 tools/qemu_gui.py wait-serial \
    --file "$SER" --match 'keyprobe-green' \
    --fail-on 'keyprobe-timeout|keyprobe-eof|Kernel panic|PANIC|Oops:' \
    --timeout "${G5IN_KEY_TIMEOUT:-60}" --pid "$QPID" \
    >"$ART/key.txt" 2>"$ART/key.err"
KEY_RC=$?
set -e
case "$KEY_RC" in
    0) echo "G5IN: 探针收到按键并重绘（keyprobe-green）" ;;
    2) fail "按键阶段出现失败标记（$(head -n 1 "$ART/key.err")）" ;;
    3) fail "等待 keyprobe-green 超时：按键没有送到客户端（见 $SER）" ;;
    *) fail "串口等待器异常 rc=$KEY_RC（$(head -n 1 "$ART/key.err")）" ;;
esac

# ---- 6) 屏幕已经完全变绿 ----------------------------------------------
sleep 1
if python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT_AFTER" --serial-log "$SER" \
        >"$ART/shot-after.log" 2>&1; then
    if ! python3 tools/ppm_check.py --file "$SHOT_AFTER" --min-w 800 --min-h 600 \
            --nonblank --region-color "80,120,640,400,0,255,0,0.350,24" \
            >"$ART/ppm-after.log" 2>&1; then
        fail "按键后屏幕不是绿色（$(tail -n 1 "$ART/ppm-after.log")）"
    fi
    echo "G5IN: 按键后屏幕已变绿"
else
    fail "按键后 screendump 失败（见 $ART/shot-after.log）"
fi

echo "PASS: linuxabi-g5in（内核 → evdev → c6wl → wl_keyboard.key 这条链是好的）"
echo "G5IN: artifacts=$ART"
exit 0
