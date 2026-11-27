#!/bin/bash
# G6 性能收口：单次 KVM QEMU，读串口标记并计算阈值。
#
# 必需串口标记（guest 侧负责打印，本脚本不改 guest 代码）：
#   g6-dump-dom-ms=<N>        Chrome --dump-dom 冷启动耗时（ms）
#   g6-first-frame-ms=<N>     首帧耗时（ms）
#   g6-rss-max-kb=<N>         Chrome 常驻峰值 RSS（KB）
#   g6-zerocopy-hit=<hits>/<total>  文件 mmap 零拷贝命中数/总数
#   g6-tcp-max=<N>            TCP 256 socket 压测最大并发连接数
#
# 阈值（环境变量可覆盖）：
#   G6_DUMP_DOM_MAX_MS=60000
#   G6_FIRST_FRAME_MAX_MS=30000
#   G6_RSS_MAX_KB=1572864
#   G6_ZEROCOPY_MIN_PCT=90      # 要求严格 >90%
#   G6_TCP_MIN=256
#
# 其它环境变量：
#   G6_TIMEOUT=300              # 整体 QEMU 超时（秒）
#   G6_MEM=3072                 # QEMU 内存
#   G6_SKIP_BUILD=1             # 跳过 make x86-chrome（使用已有 ISO/rootfs）
#   G6_ISO / G6_ROOTFS          # 覆盖镜像路径
set -euo pipefail
cd "$(dirname "$0")/.."

# ======================= 阈值/常量区（按实测调整） =======================
G6_DUMP_DOM_MAX_MS="${G6_DUMP_DOM_MAX_MS:-60000}"
G6_FIRST_FRAME_MAX_MS="${G6_FIRST_FRAME_MAX_MS:-30000}"
G6_RSS_MAX_KB="${G6_RSS_MAX_KB:-1572864}"
G6_ZEROCOPY_MIN_PCT="${G6_ZEROCOPY_MIN_PCT:-90}"
G6_TCP_MIN="${G6_TCP_MIN:-256}"
G6_TIMEOUT="${G6_TIMEOUT:-300}"
G6_MEM="${G6_MEM:-3072}"
G6_QEMU_BIN="${G6_QEMU_BIN:-${QEMU_BIN:-qemu-system-x86_64}}"
G6_ISO="${G6_ISO:-build/x86/alpine/chrome/chrome.iso}"
G6_ROOTFS="${G6_ROOTFS:-build/x86/alpine/chrome/rootfs.img}"

TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g6-$TS"
SER="$ART/serial.log"
QEMU_OUT="$ART/qemu.out"
MEASURE="$ART/measure.txt"
MON="/tmp/c6g6-mon-$TS.sock"
QPID=""
DUMP=""
FIRST=""
RSS=""
ZC_HITS=""
ZC_TOTAL=""
TCP=""
TIMED_OUT=0
QEMU_EXITED=0

mkdir -p "$ART"
: >"$SER"
: >"$QEMU_OUT"
# 即使构建阶段失败、QEMU 尚未启动，也保留一份“打算执行的命令行”快照。
{
    printf '%s' "$G6_QEMU_BIN"
    printf ' -accel kvm -cpu host -m %s' "$G6_MEM"
    printf ' -cdrom %s -boot d' "$G6_ISO"
    printf ' -fw_cfg name=opt/c6rootfs,file=%s' "$G6_ROOTFS"
    printf ' -vga std -display none'
    printf ' -monitor unix:%s,server,nowait' "$MON"
    printf ' -serial file:%s' "$SER"
    printf ' -no-reboot\n'
} >"$ART/qemu.cmdline"

cleanup() {
    if [ -n "${QPID:-}" ]; then
        kill "$QPID" 2>/dev/null || true
        wait "$QPID" 2>/dev/null || true
    fi
    rm -f "$MON"
}
trap cleanup EXIT INT TERM

write_measure() {
    local result="$1" detail="$2"
    {
        echo "# G6 perf $(date '+%Y-%m-%d %H:%M:%S')"
        echo "g6-dump-dom-ms=${DUMP:-MISSING}"
        echo "g6-first-frame-ms=${FIRST:-MISSING}"
        echo "g6-rss-max-kb=${RSS:-MISSING}"
        echo "g6-zerocopy-hit=${ZC_HITS:-MISSING}/${ZC_TOTAL:-MISSING}"
        echo "g6-tcp-max=${TCP:-MISSING}"
        echo "threshold.dump-dom-ms<=$G6_DUMP_DOM_MAX_MS"
        echo "threshold.first-frame-ms<=$G6_FIRST_FRAME_MAX_MS"
        echo "threshold.rss-max-kb<=$G6_RSS_MAX_KB"
        echo "threshold.zerocopy-pct>$G6_ZEROCOPY_MIN_PCT"
        echo "threshold.tcp-max>=$G6_TCP_MIN"
        echo "result=$result"
        echo "detail=$detail"
    } >"$MEASURE"
}

fail() {
    local why="$1"
    write_measure "FAIL" "$why"
    echo "FAIL: linuxabi-g6（$why）" >&2
    echo "artifacts: $ART" >&2
    if [ -s "$SER" ]; then
        echo "---- serial tail ----" >&2
        tail -n 30 "$SER" >&2 || true
    fi
    if [ -s "$QEMU_OUT" ]; then
        echo "---- qemu tail ----" >&2
        tail -n 20 "$QEMU_OUT" >&2 || true
    fi
    exit 1
}

# ---- 参数合法性 ---------------------------------------------------------
for pair in \
    "G6_DUMP_DOM_MAX_MS=$G6_DUMP_DOM_MAX_MS" \
    "G6_FIRST_FRAME_MAX_MS=$G6_FIRST_FRAME_MAX_MS" \
    "G6_RSS_MAX_KB=$G6_RSS_MAX_KB" \
    "G6_ZEROCOPY_MIN_PCT=$G6_ZEROCOPY_MIN_PCT" \
    "G6_TCP_MIN=$G6_TCP_MIN" \
    "G6_TIMEOUT=$G6_TIMEOUT" \
    "G6_MEM=$G6_MEM"; do
    name="${pair%%=*}"
    value="${pair#*=}"
    case "$value" in
        ''|*[!0-9]*) fail "环境变量 $name 必须是非负整数（当前 '$value'）" ;;
    esac
done

command -v "$G6_QEMU_BIN" >/dev/null 2>&1 || fail "找不到 $G6_QEMU_BIN"
[ -r /dev/kvm ] || fail "没有 /dev/kvm，G6 必须使用 KVM"

# ---- 构建（与 G5 相同的 Chrome 镜像） -----------------------------------
if [ "${G6_SKIP_BUILD:-0}" = "1" ]; then
    echo "G6: 跳过 make x86-chrome（G6_SKIP_BUILD=1）"
else
    if ! make x86-chrome >"$ART/build.log" 2>&1; then
        fail "make x86-chrome 失败（日志 $ART/build.log）"
    fi
fi
[ -f "$G6_ISO" ] || fail "缺少 $G6_ISO"
[ -f "$G6_ROOTFS" ] || fail "缺少 $G6_ROOTFS"

# ---- 单次 QEMU（300s 上限；KVM） ----------------------------------------
"$G6_QEMU_BIN" \
    -accel kvm -cpu host -m "$G6_MEM" \
    -cdrom "$G6_ISO" -boot d \
    -fw_cfg "name=opt/c6rootfs,file=$G6_ROOTFS" \
    -vga std -display none \
    -monitor "unix:$MON,server,nowait" \
    -serial "file:$SER" \
    -no-reboot >"$QEMU_OUT" 2>&1 &
QPID=$!
if [ -r "/proc/$QPID/cmdline" ]; then
    tr '\0' ' ' <"/proc/$QPID/cmdline" >"$ART/qemu.cmdline" || true
    echo >>"$ART/qemu.cmdline" || true
fi

START_TS=$(date +%s)
while :; do
    DUMP_RAW=$(grep -oE 'g6-dump-dom-ms=[0-9]+' "$SER" 2>/dev/null | tail -n 1 || true)
    FIRST_RAW=$(grep -oE 'g6-first-frame-ms=[0-9]+' "$SER" 2>/dev/null | tail -n 1 || true)
    RSS_RAW=$(grep -oE 'g6-rss-max-kb=[0-9]+' "$SER" 2>/dev/null | tail -n 1 || true)
    ZC_RAW=$(grep -oE 'g6-zerocopy-hit=[0-9]+/[0-9]+' "$SER" 2>/dev/null | tail -n 1 || true)
    TCP_RAW=$(grep -oE 'g6-tcp-max=[0-9]+' "$SER" 2>/dev/null | tail -n 1 || true)

    if [ -n "$DUMP_RAW" ] && [ -n "$FIRST_RAW" ] && [ -n "$RSS_RAW" ] && \
       [ -n "$ZC_RAW" ] && [ -n "$TCP_RAW" ]; then
        break
    fi

    NOW_TS=$(date +%s)
    if [ $((NOW_TS - START_TS)) -ge "$G6_TIMEOUT" ]; then
        TIMED_OUT=1
        break
    fi
    STATE=$(awk '{print $3}' "/proc/$QPID/stat" 2>/dev/null || true)
    if [ -z "$STATE" ] || [ "$STATE" = "Z" ]; then
        QEMU_EXITED=1
        break
    fi
    sleep 0.2
done

# 先拿到 QEMU 的最终输出/串口尾巴，再统一判定。
kill "$QPID" 2>/dev/null || true
wait "$QPID" 2>/dev/null || true
QPID=""

# ---- 提取数值 -----------------------------------------------------------
DUMP="${DUMP_RAW#*=}"
FIRST="${FIRST_RAW#*=}"
RSS="${RSS_RAW#*=}"
TCP="${TCP_RAW#*=}"
if [[ "$ZC_RAW" =~ =([0-9]+)/([0-9]+)$ ]]; then
    ZC_HITS="${BASH_REMATCH[1]}"
    ZC_TOTAL="${BASH_REMATCH[2]}"
fi

# ---- 必需标记检查（缺哪个就说哪个） ------------------------------------
MISSING=""
[ -n "$DUMP" ] || MISSING="$MISSING g6-dump-dom-ms"
[ -n "$FIRST" ] || MISSING="$MISSING g6-first-frame-ms"
[ -n "$RSS" ] || MISSING="$MISSING g6-rss-max-kb"
[ -n "$ZC_HITS" ] || MISSING="$MISSING g6-zerocopy-hit"
[ -n "$TCP" ] || MISSING="$MISSING g6-tcp-max"
if [ -n "$MISSING" ]; then
    if [ "$TIMED_OUT" = "1" ]; then
        fail "QEMU ${G6_TIMEOUT}s 超时，缺少串口标记：$MISSING"
    elif [ "$QEMU_EXITED" = "1" ]; then
        fail "QEMU 提前退出，缺少串口标记：$MISSING"
    fi
    fail "缺少串口标记：$MISSING"
fi

# ---- 阈值判定 -----------------------------------------------------------
VIOL=""
if [ "$DUMP" -gt "$G6_DUMP_DOM_MAX_MS" ]; then
    VIOL="$VIOL dump-dom=${DUMP}ms>${G6_DUMP_DOM_MAX_MS}ms"
fi
if [ "$FIRST" -gt "$G6_FIRST_FRAME_MAX_MS" ]; then
    VIOL="$VIOL first-frame=${FIRST}ms>${G6_FIRST_FRAME_MAX_MS}ms"
fi
if [ "$RSS" -gt "$G6_RSS_MAX_KB" ]; then
    VIOL="$VIOL rss=${RSS}KB>${G6_RSS_MAX_KB}KB"
fi
if [ "$ZC_TOTAL" -le 0 ]; then
    VIOL="$VIOL zerocopy-total=0"
elif [ "$ZC_HITS" -gt "$ZC_TOTAL" ]; then
    VIOL="$VIOL zerocopy-hit=${ZC_HITS}>total=${ZC_TOTAL}"
elif [ $((ZC_HITS * 100)) -le $((G6_ZEROCOPY_MIN_PCT * ZC_TOTAL)) ]; then
    VIOL="$VIOL zerocopy=${ZC_HITS}/${ZC_TOTAL}<=${G6_ZEROCOPY_MIN_PCT}%"
fi
if [ "$TCP" -lt "$G6_TCP_MIN" ]; then
    VIOL="$VIOL tcp=${TCP}<${G6_TCP_MIN}"
fi
if [ -n "$VIOL" ]; then
    fail "阈值超标：$VIOL"
fi

# ---- 成功 ---------------------------------------------------------------
write_measure "PASS" ""
ZCPCT=$((ZC_HITS * 100 / ZC_TOTAL))
echo "PASS: linuxabi-g6（dump-dom=${DUMP}ms; first-frame=${FIRST}ms; rss=${RSS}KB; zerocopy=${ZC_HITS}/${ZC_TOTAL}(${ZCPCT}%); tcp=${TCP}）"
echo "G6: artifacts=$ART"
exit 0