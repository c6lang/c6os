#!/bin/bash
# G5 排查：/proc 文本格式回归。
#
# 与 check-linuxabi-m58 同一个 guest（t_iso_alpine.c6），但用
# -DC6OS_ALPINE_PROCFMT 分支把 /proc 内容原样 dump 到串口，再由
# tests/proc_format_check.py 按 Linux 真实格式逐字段断言。
#
# 为什么不用 `make check-linuxabi-*` 目标：本轮改动的文件范围限定在
# linux/ 与 tests/，Makefile 不动；这里直接驱动同一套 make 变量。
#
# 用法：bash tests/check-linuxabi-procfmt.sh
#       PROCFMT_SKIP_BUILD=1 bash tests/check-linuxabi-procfmt.sh
set -euo pipefail
cd "$(dirname "$0")/.."

ISO="build/x86/alpine/procfmt.iso"
KER="build/x86/iso/flat.bin"
CD0="build/x86/cd0.bin"
ROOTFS="build/x86/alpine/full.cpio"
DATA="build/x86/alpine/data.img"
SER="$(mktemp /tmp/procfmt-ser.XXXXXX)"
LOG="/tmp/check-procfmt.log"
QPID=""

cleanup() {
    if [ -n "$QPID" ] && kill -0 "$QPID" 2>/dev/null; then
        kill "$QPID" 2>/dev/null || true
        wait "$QPID" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

if [ "${PROCFMT_SKIP_BUILD:-0}" != "1" ]; then
    if [ ! -f "$ROOTFS" ] || [ ! -f "$DATA" ]; then
        make -s build/x86/alpine/full.cpio build/x86/alpine/data.img
    fi
    echo "procfmt: 构建 guest 内核（-DC6OS_ALPINE_PROCFMT）"
    make -s X86S_NAME=iso X86S_MAIN=tests/t_iso_alpine.c6 LINUX_ABI=1 \
        C6OS_VFS=1 C6OS_NET=1 C6_DEFS=-DC6OS_ALPINE_PROCFMT \
        "$KER" "$CD0"
    echo "procfmt: 打包 ISO"
    python3 tools/mkiso.py --boot "$CD0" --kernel "$KER" \
        --rootfs "$ROOTFS" -o "$ISO"
fi

[ -f "$ISO" ] || { echo "FAIL: 缺 $ISO"; exit 1; }

echo "procfmt: 启动 QEMU（KVM）"
qemu-system-x86_64 -accel kvm -cpu host -m 512M -cdrom "$ISO" -boot d \
    -drive format=raw,file="$DATA",if=ide \
    -nographic -serial "file:$SER" -monitor none -no-reboot \
    >/tmp/check-procfmt-qemu.log 2>&1 &
QPID=$!

i=0
while [ "$i" -lt 1800 ]; do
    if grep -q 'procfmt-done' "$SER" 2>/dev/null; then
        break
    fi
    if ! kill -0 "$QPID" 2>/dev/null; then
        break
    fi
    i=$((i + 1))
    sleep 0.1
done

if kill -0 "$QPID" 2>/dev/null; then
    kill "$QPID" 2>/dev/null || true
fi
wait "$QPID" 2>/dev/null || true
QPID=""

tr -d '\r' <"$SER" >"$LOG"

if ! grep -q 'procfmt-done' "$LOG"; then
    echo "FAIL: procfmt guest（脚本没跑完；末 40 行）："
    tail -40 "$LOG"
    exit 1
fi

python3 tests/proc_format_check.py "$LOG"
