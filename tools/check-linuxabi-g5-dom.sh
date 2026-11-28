#!/bin/bash
# G5-DOM 客户机验收：guest 里的 Chrome 131 真的渲染出 DOM 并 --dump-dom 打印。
#
# 背景（见 docs/linux-abi-gui-chrome.md D.5/D.6）：Chrome 131 的 headless
# 即使 --disable-gpu 也会初始化 ANGLE/SwANGLE，而 SwANGLE 走 **Vulkan**；
# alpine 的 chromium 包不带 SwiftShader ICD，于是
#   Extension not supported: VK_KHR_surface → eglInitialize failed →
#   GLDisplayEGL::Initialize failed → FATAL NOTREACHED
# 单进程模式下等于浏览器整体死亡。rootfs 里补上 chromium-swiftshader
# （usr/lib/chromium/libvk_swiftshader.so + vk_swiftshader_icd.json）之后，
# `--headless=old --single-process --dump-dom file:///tmp/hi.html` 会输出
#   <html><head></head><body><h1>hi</h1>
#   </body></html>
#
# 本脚本只做一件事：跑起来，从串口日志里断言这段 DOM。不做像素断言（那是 G5）。
set -eu
cd "$(dirname "$0")/.."
SER=$(mktemp /tmp/g5dom-ser.XXXXXX)
cleanup() { [ -n "${QPID:-}" ] && kill "$QPID" 2>/dev/null || true; rm -f "$SER"; }
trap cleanup EXIT INT TERM

if [ "${G5_SKIP_BUILD:-0}" != "1" ]; then
    make -s x86-chrome-run
fi
ISO=build/x86/alpine/chrome/chrome.iso
ROOTFS=build/x86/alpine/chrome/rootfs.img
[ -f "$ISO" ] || { echo "FAIL: 缺 $ISO（先 make x86-chrome-run）"; exit 1; }
[ -f "$ROOTFS" ] || { echo "FAIL: 缺 $ROOTFS"; exit 1; }

qemu-system-x86_64 -accel kvm -cpu host -m 3072 -cdrom "$ISO" -boot d \
    -fw_cfg name=opt/c6rootfs,file="$ROOTFS" \
    -nographic -serial file:"$SER" -monitor none -no-reboot >/dev/null 2>&1 &
QPID=$!
i=0
while [ "$i" -lt 1800 ]; do          # 最多等 180s（Chrome 起机约 20s）
    if grep -q '<h1>hi</h1>' "$SER" 2>/dev/null; then break; fi
    if ! kill -0 "$QPID" 2>/dev/null; then break; fi
    i=$((i+1)); sleep 0.1
done
if ! grep -q '<h1>hi</h1>' "$SER" 2>/dev/null; then
    echo "FAIL: linuxabi-g5-dom（Chrome 没有输出 DOM）"
    echo '--- 串口尾部 ---'
    tail -40 "$SER"
    exit 1
fi
# 顺带把 dump 出来的整段 DOM 打出来，作为证据。
echo '--- 客户机内 Chrome 131 的 --dump-dom 输出 ---'
grep -A2 '<h1>hi</h1>' "$SER" | head -4
echo '--- 相关日志 ---'
grep -E 'swiftshader|SwANGLE|Vulkan|NOTREACHED' "$SER" | head -5 || true
echo 'PASS: linuxabi-g5-dom（guest 内 Chrome 131 渲染并 dump 出 <h1>hi</h1>）'
