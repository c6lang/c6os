#!/bin/bash
# M26：Linux ABI 统一回归入口。
# 按依赖顺序跑所有 check-linuxabi-* / check-{sal,ip,ping,udp,tcp} / check-alpine，
# 单项失败不中断，末尾汇总；任一项失败则本脚本退出 1。
#
# 用法：make check-linuxabi-all
# 说明：每个 check 目标内部已有 timeout，这里只做编排与汇总。
#       G5 长稳（30 min 浸泡）不在此列：单独跑 `make check-linuxabi-g5-long`。
set -u
cd "$(dirname "$0")/.." || exit 1

TESTS="
check-linuxabi
check-linuxabi-g0
check-linuxabi-g1
check-linuxabi-g2
check-linuxabi-g3
check-linuxabi-g4
check-linuxabi-g4-guest
check-linuxabi-g0-rootfs
check-linuxabi-l2
check-linuxabi-l4
check-linuxabi-l5
check-linuxabi-l6
check-linuxabi-l7
check-linuxabi-l8
check-linuxabi-m9
check-linuxabi-m13
check-linuxabi-m13b
check-linuxabi-m13c
check-linuxabi-m13d
check-linuxabi-m14
check-linuxabi-m15
check-linuxabi-m16
check-linuxabi-m17
check-linuxabi-m18
check-linuxabi-m19
check-linuxabi-m20
check-linuxabi-m21
check-linuxabi-m22
check-linuxabi-m23
check-linuxabi-m24
check-linuxabi-m25
check-linuxabi-m27
check-sal
check-ip
check-ping
check-udp
check-tcp
check-alpine
check-alpine-apps
check-alpine-busybox
check-linuxabi-m35
check-linuxabi-m38
check-linuxabi-m39
check-linuxabi-m40
check-linuxabi-m41
check-linuxabi-m42
check-linuxabi-m43
check-linuxabi-m44
check-linuxabi-m45
check-linuxabi-m46
check-linuxabi-m47
check-linuxabi-m48
check-linuxabi-m49
check-linuxabi-m50
check-linuxabi-m51
check-linuxabi-m52
check-linuxabi-m53
check-linuxabi-m54
check-linuxabi-m55
check-linuxabi-m56
check-linuxabi-m57
check-linuxabi-m58
check-linuxabi-m59
check-linuxabi-g5
perf-linuxabi-g6
"

pass=0
fail=0
failed_list=""

for t in $TESTS; do
    printf '=== %s ===\n' "$t"
    out=$(make "$t" 2>&1)
    rc=$?
    line=$(printf '%s\n' "$out" | grep -E '^(PASS|FAIL):' | tail -1)
    # 单项失败重试一次：批量跑时内部 timeout 偶尔被外层竞态打断，残留 qemu
    # 占住镜像锁（"Failed to get write lock"）会造成假 FAIL；清掉后重试即恢复。
    if { [ "$rc" -ne 0 ] || ! printf '%s' "$line" | grep -q '^PASS:'; }; then
        printf '  （失败，清理残留 qemu 后重试一次）\n'
        pkill -9 qemu-system-x86_64 2>/dev/null || true
        sleep 2
        out=$(make "$t" 2>&1)
        rc=$?
        line=$(printf '%s\n' "$out" | grep -E '^(PASS|FAIL):' | tail -1)
    fi
    if [ "$rc" -eq 0 ] && printf '%s' "$line" | grep -q '^PASS:'; then
        printf '  %s\n' "$line"
        pass=$((pass + 1))
    else
        printf '  FAIL: %s (rc=%d)\n' "$t" "$rc"
        printf '%s\n' "$out" | tail -12 | sed 's/^/    /'
        fail=$((fail + 1))
        failed_list="$failed_list $t"
    fi
    # 清理可能残留的 qemu（内部 timeout 被外层打断时会留锁）
    pkill -9 qemu-system-x86_64 2>/dev/null || true
    sleep 1
done

printf '\n=== Linux ABI 统一回归汇总: %d PASS, %d FAIL ===\n' "$pass" "$fail"
if [ "$fail" -ne 0 ]; then
    printf '失败项:%s\n' "$failed_list"
    exit 1
fi
printf 'PASS: check-linuxabi-all（%d 项全绿）\n' "$pass"
exit 0
