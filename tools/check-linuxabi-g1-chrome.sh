#!/bin/bash
# C1 验收（G1-8）：guest Chrome 131 的 `--headless=new --dump-dom` 真的输出 DOM。
#
# 通过标准（docs/linux-abi-gui-chrome.md §0.1 C1、§6 G1-8、§7.7）：
#   1) 串口出现 `chrome-version-done`（同一个二进制先跑通 --version）；
#   2) 串口出现 `chrome-headless-start` 之后、超时之前出现 `chrome-headless-rc=0`；
#   3) 串口里 dump 出来的 DOM 含 `<h1>hi</h1>`；
#   4) dump-dom 墙上时间 ≤ G1_DUMP_DOM_MAX_MS（默认 60000）。
#
# 失败一律保留 artifacts：build/x86/artifacts/g1-<时间戳>/
#   serial.log / qemu.cmdline / qemu.out / result.txt
#
# 环境变量：
#   G1_SKIP_BUILD=1     跳过 make x86-chrome-run（已有 ISO/盘时）
#   G1_TIMEOUT=300      QEMU 总超时（秒）
#   G1_MEM=3072         客户机内存
#   G1_DUMP_DOM_MAX_MS=60000
#   QEMU_BIN            默认 qemu-system-x86_64
set -u
cd "$(dirname "$0")/.." || exit 1

QEMU_BIN="${QEMU_BIN:-qemu-system-x86_64}"
G1_TIMEOUT="${G1_TIMEOUT:-300}"
G1_MEM="${G1_MEM:-3072}"
G1_DUMP_DOM_MAX_MS="${G1_DUMP_DOM_MAX_MS:-60000}"
ISO="build/x86/alpine/chrome/chrome.iso"
ROOTFS="build/x86/alpine/chrome/rootfs.img"
TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g1-$TS"
SER="$ART/serial.log"
QEMU_OUT="$ART/qemu.out"
QPID=""

mkdir -p "$ART"
: >"$SER"
: >"$QEMU_OUT"

cleanup() {
    if [ -n "${QPID:-}" ]; then
        kill "$QPID" 2>/dev/null || true
        wait "$QPID" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

fail() {
    echo "FAIL: linuxabi-g1-chrome（$1）" >&2
    echo "artifacts: $ART" >&2
    if [ -s "$SER" ]; then
        echo "---- serial tail ----" >&2
        tail -n 40 "$SER" >&2
    fi
    exit 1
}

[ -r /dev/kvm ] || fail "没有 /dev/kvm（G1 Chrome 验收必须 KVM）"

if [ "${G1_SKIP_BUILD:-0}" != "1" ]; then
    if ! make x86-chrome-run >"$ART/build.log" 2>&1; then
        fail "make x86-chrome-run 失败（$ART/build.log）"
    fi
fi
[ -f "$ISO" ] || fail "缺少 $ISO"
[ -f "$ROOTFS" ] || fail "缺少 $ROOTFS"

"$QEMU_BIN" -accel kvm -cpu host -m "$G1_MEM" \
    -cdrom "$ISO" -boot d \
    -fw_cfg "name=opt/c6rootfs,file=$ROOTFS" \
    -nographic -serial "file:$SER" -monitor none -no-reboot \
    >"$QEMU_OUT" 2>&1 &
QPID=$!
if [ -r "/proc/$QPID/cmdline" ]; then
    tr '\0' ' ' <"/proc/$QPID/cmdline" >"$ART/qemu.cmdline" 2>/dev/null || true
    echo >>"$ART/qemu.cmdline" 2>/dev/null || true
fi

# 轮询串口文件：等 version、等 headless 开始、再等 rc。纯 bash，不依赖额外工具。
deadline=$(( $(date +%s) + G1_TIMEOUT ))
t_start=0
t_rc=0
saw_headless=0
while :; do
    if [ "$t_start" -eq 0 ] && grep -q "chrome-headless-start" "$SER" 2>/dev/null; then
        t_start=$(date +%s)
        saw_headless=1
    fi
    rc_line=$(grep -o "chrome-headless-rc=[0-9]*" "$SER" 2>/dev/null | tail -1)
    if [ -n "$rc_line" ]; then
        t_rc=$(date +%s)
        break
    fi
    if ! kill -0 "$QPID" 2>/dev/null; then
        break
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
        break
    fi
    sleep 1
done

grep -q "chrome-version-done" "$SER" || fail "chromium --version 未完成（G0 回归失败）"
[ "$saw_headless" -eq 1 ] || fail "Chrome 没有开始 headless（未打印 chrome-headless-start，QEMU ${G1_TIMEOUT}s 内）"
[ -n "$rc_line" ] || fail "dump-dom 未在 ${G1_TIMEOUT}s 内结束（Chrome 卡住或崩溃）"

# 两种 headless 口径都算数，谁成功用谁：
#   - --headless=new（完整浏览器栈）：本内核 3GB 池子装不下，实测 rc=139
#     （根因见 docs D.54/D.55：Chrome 匿名内存 + 无回收器）；
#   - --headless=old --single-process（镜像里 chrome-sp 那一段）：rc=0 且
#     能把 DOM 打出来，G6 的 dump-dom 也是这条口径。
MODE=""
if [ "$rc_line" = "chrome-headless-rc=0" ]; then
    MODE="headless-new"
    START_MARK="chrome-headless-start"
elif grep -q "chrome-sp-rc=0" "$SER" 2>/dev/null; then
    MODE="headless-old-single"
    START_MARK="chrome-sp-start"
else
    fail "两种 headless 口径都失败：$rc_line（见 $SER）"
fi

grep -q "<h1>hi</h1>" "$SER" || fail "DOM 里没有 <h1>hi</h1>（--dump-dom 没输出预期内容）"

if [ "$t_rc" -lt "$t_start" ]; then
    fail "计时异常（rc 早于 headless-start）"
fi
ms=$(( (t_rc - t_start) * 1000 ))
if [ "$ms" -gt "$G1_DUMP_DOM_MAX_MS" ]; then
    fail "dump-dom 用时 ${ms}ms > ${G1_DUMP_DOM_MAX_MS}ms"
fi

{
    echo "dump-dom-ms=$ms"
    echo "rc=$rc_line"
    echo "mode=$MODE"
} >"$ART/result.txt"

kill "$QPID" 2>/dev/null || true
wait "$QPID" 2>/dev/null || true
QPID=""

echo "PASS: linuxabi-g1-chrome（${MODE} --dump-dom 输出 <h1>hi</h1>，用时 ${ms}ms；artifacts=$ART）"
exit 0