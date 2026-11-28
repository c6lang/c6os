#!/usr/bin/env bash
# tools/check-g-line-all.sh —— G 线（GUI/Chrome）统一验收入口。
#
# 和 tools/check-linuxabi-all.sh（M 线 + G 线全量）不同：这里只跑 G0~G8，
# 每项单独计时、单失败不中断，最后给一张表。G1 目前是**既有红**（见
# docs/linux-abi-gui-chrome.md D.45.1/D.52.1：基线 a7629cc 上同样红），
# 所以它是"已知失败"，不计入退出码，但会显式列出来。
#
# 用法：
#   bash tools/check-g-line-all.sh            # 先统一构建所有镜像再逐项跑
#   GALL_SKIP_BUILD=1 bash tools/check-g-line-all.sh
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

TS="$(date +%Y%m%d-%H%M%S)"
ART="build/x86/artifacts/g-all-$TS"
mkdir -p "$ART"
SUM="$ART/summary.txt"
: >"$SUM"

say()
{
    echo "$@" | tee -a "$SUM"
}

# ---- 0) 一次性把 G 线要用的镜像都建出来 --------------------------------
if [ "${GALL_SKIP_BUILD:-0}" != "1" ]; then
    say "== 构建 G 线镜像（make x86-{chrome,g2,g5,g5fb,g5in,g6,g7,g8}-run）"
    if ! make -s x86-chrome-run x86-g5-run x86-g5fb-run x86-g5in-run \
            x86-g6-run x86-g7-run x86-g8-run >"$ART/build.log" 2>&1; then
        say "FAIL: 镜像构建失败（$ART/build.log）"
        exit 1
    fi
fi

# 名称|命令|备注（既有红 = 不计入退出码）
run_one()
{
    local name="$1"
    local cmd="$2"
    local note="${3:-}"
    local t0 t1 rc log

    log="$ART/$name.log"
    t0=$(date +%s)
    bash -c "$cmd" >"$log" 2>&1
    rc=$?
    t1=$(date +%s)
    local line
    line="$(grep -E '^(PASS|FAIL):' "$log" | tail -n 1)"
    [ -n "$line" ] || line="(无 PASS/FAIL 行，rc=$rc)"

    if [ "$rc" = "0" ]; then
        say "OK    $name  $((t1 - t0))s  ${line}"
        return 0
    fi
    if [ "$note" = "existing-red" ]; then
        say "RED*  $name  $((t1 - t0))s  ${line}（既有红，见 D.45.1/D.52.1）"
        return 0
    fi
    say "FAIL  $name  $((t1 - t0))s  ${line}"
    return 1
}

BAD=0

run_one g0 "timeout 600 make check-linuxabi-g0" || BAD=1
run_one g2 "G2_SKIP_BUILD=1 timeout 400 bash tools/check-linuxabi-g2.sh" || BAD=1
run_one g3 "timeout 500 bash tools/check-linuxabi-g3.sh" || BAD=1
run_one g4 "G4_SKIP_BUILD=1 timeout 600 bash tools/check-linuxabi-g4-guest.sh" || BAD=1
run_one g5 "G5_SKIP_BUILD=1 G5_TIMEOUT=220 timeout 420 bash tools/check-linuxabi-g5.sh" || BAD=1
run_one g5-fb "G5_SKIP_BUILD=1 G5_TIMEOUT=170 timeout 320 bash tools/check-linuxabi-g5-fb.sh" || BAD=1
run_one g5-in "G5IN_SKIP_BUILD=1 timeout 400 bash tools/check-linuxabi-g5-in.sh" || BAD=1
run_one g6 "G6_SKIP_BUILD=1 G6_TIMEOUT=400 timeout 620 bash tools/perf-linuxabi-g6.sh" || BAD=1
run_one g7 "G7_SKIP_BUILD=1 timeout 400 bash tools/check-linuxabi-g7.sh" || BAD=1
run_one g8 "G8_SKIP_BUILD=1 G8_TIMEOUT=120 G8_SLEEP=1 timeout 300 bash tools/check-linuxabi-g8.sh" || BAD=1
run_one g1-chrome "G1_SKIP_BUILD=1 timeout 400 bash tools/check-linuxabi-g1-chrome.sh" existing-red || true
run_one host-g8 "timeout 300 make check-host-g8" || BAD=1
run_one s3-image "timeout 900 make s3" || BAD=1

say ""
if [ "$BAD" = "0" ]; then
    say "PASS: G 线（G2/G3/G4/G5/G5-fb/G5-in/G6/G7/G8 + 宿主 G8 + S3 镜像；G1 为既有红）artifacts=$ART"
    exit 0
fi
say "FAIL: G 线有项目失败（明细见 $SUM）artifacts=$ART"
exit 1
