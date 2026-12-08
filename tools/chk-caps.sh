#!/bin/sh
# 构建期能力门禁：personality（Linux ELF 二进制兼容层）只在具备
# syscall 边界（特权级 + 用户态可被打断）的移植层上允许打开。
#
# 两档能力（见 include/c6os/caps.h）：
#   FULL = MMU|USER|IRQ_USER = 0x7：隔离式地址空间（x86-64）。
#   FLAT = USER|IRQ_USER     = 0x6：单地址空间、无隔离（S3/Xtensa）。
#          用户态能直接读写内核内存，只适合单进程/受信客机。
#   无 MMU 的 port 只接受 FLAT；有 MMU 的 port（x86）仍要求 FULL。
#
# 用法：tools/chk-caps.sh <port-name> <caps-hex-or-dec> <linux-abi>
# 退出：0 = 允许构建；1 = 配置自相矛盾，拒绝产出半成品镜像。
#
# 见 docs/linux-abi.md §2.2、docs/c6os-s3-linux-abi.md §2。
set -u

port=${1:-unknown}
caps=${2:-0}
abi=${3:-0}

# C6OS_CAP_MMU | C6OS_CAP_USER | C6OS_CAP_IRQ_USER == 7
need_full=7
# C6OS_CAP_USER | C6OS_CAP_IRQ_USER == 6
need_flat=6

# FLAT 只有无 MMU 的 port 才允许：mmu-less 列表。
case "$port" in
    s3) mmu_less=1 ;;
    *)  mmu_less=0 ;;
esac

# 先把 caps 规范成十进制（允许 0x6 / 6 两种写法）。
caps_dec=$(printf '%d' "$caps" 2>/dev/null) || caps_dec=-1
if [ "$caps_dec" -lt 0 ]; then
    printf 'c6os: 配置错误：port "%s" 的 caps 值 "%s" 不是数字。\n' "$port" "$caps" >&2
    exit 1
fi

if [ "$abi" = "1" ]; then
    if [ "$mmu_less" = "1" ]; then
        need=$need_flat
        mode=FLAT
    else
        need=$need_full
        mode=FULL
    fi
    missing=$((need & ~caps_dec))
    if [ "$missing" -ne 0 ]; then
        {
            printf 'c6os: 配置错误：C6OS_LINUX_ABI=1，但 port "%s" 能力不足（%s 模式）。\n' \
                   "$port" "$mode"
            if [ "$mode" = "FLAT" ]; then
                printf '      需要 USER|IRQ_USER = 0x%x，实际 port_caps = 0x%x，缺 0x%x。\n' \
                       "$need" "$caps_dec" "$missing"
                printf '      该 port 没有 MMU，只能以 FLAT（单地址空间、无隔离）方式打开，\n'
                printf '      且构建必须带 -DC6OS_LINUX_ABI_FLAT=1（Makefile 在 CAPS 足够时自动加）。\n'
                printf '      用 make LINUX_ABI=1 CAPS_S3=6 s3，或切回 C6OS_LINUX_ABI=0。\n'
            else
                printf '      需要 MMU|USER|IRQ_USER = 0x%x，实际 port_caps = 0x%x，缺 0x%x。\n' \
                       "$need" "$caps_dec" "$missing"
                printf '      有 MMU 的 port 必须声明地址空间切换能力，不能退化成 FLAT；\n'
                printf '      要么切回 C6OS_LINUX_ABI=0，要么补齐 port_caps。\n'
            fi
            printf '      依据：docs/linux-abi.md §2、docs/c6os-s3-linux-abi.md §2。\n'
        } >&2
        exit 1
    fi
fi

exit 0
