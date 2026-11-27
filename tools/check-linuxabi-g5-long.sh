#!/bin/bash
# G5 长稳（C3）：Chrome on Wayland 30 分钟稳定性 + 内存回基线检查。
#
# 这是骨架脚本：guest kScript 目前尚未接入 g5-ready / g5-rss= 标记，
# 因此默认会走“等待 g5-ready 超时”的 FAIL 分支。等 guest 端接入后，
# 本脚本无需改逻辑，只把阈值常量按实测调整即可。
#
# guest 侧约定（见 docs/linux-abi-g5-wayland-gaps.md）：
#   1. Chrome 窗口建立后向串口打印一行：g5-ready
#   2. 每 G5_SAMPLE_INTERVAL 秒打印：g5-rss=<Chromium 主进程 RSS，单位 KB>
#   3. Chrome 退出时打印：g5-done（长稳测试中提前出现视为失败）
#
# 用法：
#   bash tools/check-linuxabi-g5-long.sh
#   G5_LONG_SECONDS=30 G5_LONG_SAMPLE_INTERVAL=2 \
#       G5_SKIP_BUILD=1 bash tools/check-linuxabi-g5-long.sh   # 快速冒烟
set -euo pipefail
cd "$(dirname "$0")/.."

# ======================= 阈值/常量区（按实测调整） =======================
G5_LONG_SECONDS="${G5_LONG_SECONDS:-1800}"          # 默认 30 分钟
G5_LONG_READY_TIMEOUT="${G5_LONG_READY_TIMEOUT:-300}"
G5_LONG_SAMPLE_INTERVAL="${G5_LONG_SAMPLE_INTERVAL:-10}"
G5_LONG_WARMUP_SECONDS="${G5_LONG_WARMUP_SECONDS:-60}"  # 基线从预热后开始
G5_LONG_MIN_SAMPLES="${G5_LONG_MIN_SAMPLES:-6}"
G5_LONG_RSS_MAX_MB="${G5_LONG_RSS_MAX_MB:-1536}"    # 硬上限
G5_LONG_RSS_GROWTH_PCT="${G5_LONG_RSS_GROWTH_PCT:-10}"  # 相对基线允许增长
G5_LONG_RSS_PREFIX="${G5_LONG_RSS_PREFIX:-g5-rss=}"
G5_READY_MARKER="${G5_READY_MARKER:-g5-ready}"
G5_DONE_MARKER="${G5_DONE_MARKER:-g5-done}"
G5_FAIL_RE="${G5_FAIL_RE:-g5-fail|Segmentation fault|SIGSEGV|Kernel panic|PANIC|Oops:}"
QEMU_BIN="${QEMU_BIN:-qemu-system-x86_64}"
G5_MEM="${G5_MEM:-3072}"
G5_WIDTH="${G5_WIDTH:-800}"
G5_HEIGHT="${G5_HEIGHT:-600}"
ISO="build/x86/g5/g5.iso"
ROOTFS="build/x86/alpine/chrome/rootfs.img"
TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g5-long-$TS"
SER="$ART/serial.log"
MON="/tmp/c6g5l-mon-$TS.sock"
QEMU_OUT="$ART/qemu.out"
BUILD_LOG="$ART/build.log"
SHOT="$ART/g5-final.ppm"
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
    echo "FAIL: linuxabi-g5-long（$1）" >&2
    echo "artifacts: $ART" >&2
    [ -f "$SER" ] && { echo "---- serial tail ----" >&2; tail -n 40 "$SER" >&2 || true; }
    [ -f "$QEMU_OUT" ] && { echo "---- qemu tail ----" >&2; tail -n 20 "$QEMU_OUT" >&2 || true; }
    exit 1
}

# ---- 0) 前置 ------------------------------------------------------------
command -v "$QEMU_BIN" >/dev/null 2>&1 || fail "找不到 $QEMU_BIN"
[ -r /dev/kvm ] || fail "没有 /dev/kvm，G5 必须使用 KVM"
[ -f tools/qemu_gui.py ] || fail "缺少 tools/qemu_gui.py"
[ -f tools/ppm_check.py ] || fail "缺少 tools/ppm_check.py"
case "$G5_LONG_SECONDS" in
    ''|*[!0-9]*) fail "G5_LONG_SECONDS 必须是整数秒（当前 '$G5_LONG_SECONDS'）" ;;
esac
[ "$G5_LONG_SECONDS" -gt 0 ] || fail "G5_LONG_SECONDS 必须 > 0"

# ---- 1) 构建 ------------------------------------------------------------
if [ "${G5_SKIP_BUILD:-0}" = "1" ]; then
    echo "G5-LONG: 跳过 make x86-g5-run（G5_SKIP_BUILD=1）"
else
    if ! make x86-g5-run >"$BUILD_LOG" 2>&1; then
        fail "make x86-g5-run 失败（日志 $BUILD_LOG）"
    fi
fi
[ -f "$ISO" ] || fail "缺少 $ISO"
[ -f "$ROOTFS" ] || fail "缺少 $ROOTFS"
if ! grep -q 'g5-ready' tests/t_iso_alpine.c6 2>/dev/null; then
    fail "guest kScript 尚未接入 g5-ready（tests/t_iso_alpine.c6）"
fi

# ---- 2) 启动 ------------------------------------------------------------
"$QEMU_BIN" \
    -accel kvm -cpu host -m "$G5_MEM" \
    -cdrom "$ISO" -boot d \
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

# ---- 3) 等 g5-ready ----------------------------------------------------
if ! command -v python3 >/dev/null 2>&1; then
    fail "找不到 python3"
fi
set +e
python3 tools/qemu_gui.py wait-serial \
    --file "$SER" --match "$G5_READY_MARKER" --fail-on "$G5_FAIL_RE" \
    --timeout "$G5_LONG_READY_TIMEOUT" --pid "$QPID" \
    >"$ART/ready.txt" 2>"$ART/ready.err"
READY_RC=$?
set -e
if [ "$READY_RC" -ne 0 ]; then
    if [ "$READY_RC" = "2" ]; then
        fail "启动阶段出现失败标记（$(head -n 1 "$ART/ready.err")）"
    fi
    fail "等待 $G5_READY_MARKER 超时（${G5_LONG_READY_TIMEOUT}s；guest G5 kScript 尚未接入）"
fi
echo "G5-LONG: serial 出现 $G5_READY_MARKER，开始 ${G5_LONG_SECONDS}s 采样"

# ---- 4) 采样 ------------------------------------------------------------
# samples 数组元素为 KB；warmup_until 秒后才计入基线候选。
SAMPLES=()
TIMES=()
START_TS=$(date +%s)
WARMUP_END=$((START_TS + G5_LONG_WARMUP_SECONDS))
while :; do
    NOW=$(date +%s)
    ELAPSED=$((NOW - START_TS))
    if [ "$ELAPSED" -ge "$G5_LONG_SECONDS" ]; then
        break
    fi
    sleep "$G5_LONG_SAMPLE_INTERVAL"
    NOW=$(date +%s)
    ELAPSED=$((NOW - START_TS))

    if grep -qE "$G5_FAIL_RE" "$SER" 2>/dev/null; then
        LINE=$(grep -m1 -E "$G5_FAIL_RE" "$SER" || true)
        fail "运行中出现失败标记：$LINE"
    fi
    if grep -q "^$G5_DONE_MARKER" "$SER" 2>/dev/null; then
        fail "Chrome 在长稳窗口内提前退出（检测到 $G5_DONE_MARKER，elapsed=${ELAPSED}s）"
    fi

    RSS_KB=$(grep -o "${G5_LONG_RSS_PREFIX}[0-9][0-9]*" "$SER" 2>/dev/null \
        | tail -n 1 | cut -d= -f2 || true)
    if [ -z "$RSS_KB" ]; then
        echo "G5-LONG: WARN elapsed=${ELAPSED}s 尚无 ${G5_LONG_RSS_PREFIX} 采样"
        continue
    fi
    SAMPLES+=("$RSS_KB")
    TIMES+=("$ELAPSED")
    echo "G5-LONG: sample elapsed=${ELAPSED}s rss=$((RSS_KB / 1024))MB"
done

if ! kill -0 "$QPID" 2>/dev/null; then
    fail "QEMU 已退出（Chrome/guest 崩溃）"
fi
if grep -q "^$G5_DONE_MARKER" "$SER" 2>/dev/null; then
    fail "Chrome 提前退出（检测到 $G5_DONE_MARKER）"
fi

NS=${#SAMPLES[@]}
[ "$NS" -ge "$G5_LONG_MIN_SAMPLES" ] || \
    fail "有效 RSS 采样不足：$NS < $G5_LONG_MIN_SAMPLES（guest 未打印 ${G5_LONG_RSS_PREFIX} 或 Chrome 无响应）"

# 基线：预热结束后的第一个采样；若没有，取第 1 个。
BASE_KB=${SAMPLES[0]}
FOUND=0
for i in "${!SAMPLES[@]}"; do
    if [ "${TIMES[$i]}" -ge "$G5_LONG_WARMUP_SECONDS" ]; then
        BASE_KB=${SAMPLES[$i]}
        FOUND=1
        break
    fi
done
[ "$FOUND" = "1" ] || echo "G5-LONG: WARN 预热窗口内采样不足，基线取首样本"

FINAL_KB=${SAMPLES[$((NS - 1))]}
PEAK_KB=0
for v in "${SAMPLES[@]}"; do
    [ "$v" -gt "$PEAK_KB" ] && PEAK_KB=$v
done
PEAK_MB=$((PEAK_KB / 1024))
BASE_MB=$((BASE_KB / 1024))
FINAL_MB=$((FINAL_KB / 1024))

[ "$BASE_KB" -gt 0 ] || fail "RSS 基线为 0（采样异常）"
if [ "$PEAK_MB" -gt "$G5_LONG_RSS_MAX_MB" ]; then
    fail "RSS 峰值 ${PEAK_MB}MB > 上限 ${G5_LONG_RSS_MAX_MB}MB"
fi
GROWTH_X100=$(( (FINAL_KB - BASE_KB) * 100 / BASE_KB ))
if [ "$GROWTH_X100" -gt "$G5_LONG_RSS_GROWTH_PCT" ]; then
    fail "RSS 未回基线：final=${FINAL_MB}MB baseline=${BASE_MB}MB growth=${GROWTH_X100}% > ${G5_LONG_RSS_GROWTH_PCT}%"
fi

# ---- 5) 结束时窗口仍可见（防止 Chrome 崩溃但串口没报） -----------------
if ! python3 tools/qemu_gui.py monitor --socket "$MON" \
        --screendump "$SHOT" --serial-log "$SER" >"$ART/screendump.log" 2>&1; then
    fail "结束时 screendump 失败（见 $ART/screendump.log）"
fi
if ! python3 tools/ppm_check.py --file "$SHOT" \
        --min-w "$G5_WIDTH" --min-h "$G5_HEIGHT" --nonblank \
        >"$ART/ppm-final.log" 2>&1; then
    fail "结束时画面为空白（Chrome 可能已崩溃；$(tail -n 1 "$ART/ppm-final.log")）"
fi

echo "PASS: linuxabi-g5-long（${NS} samples; baseline=${BASE_MB}MB final=${FINAL_MB}MB peak=${PEAK_MB}MB growth=${GROWTH_X100}%）"
echo "G5-LONG: artifacts=$ART"
exit 0