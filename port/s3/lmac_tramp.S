/* §2469  lmacTxFrame 蹦床：只统计调用次数，之后把控制权交给真函数。
 *
 * 为什么需要：`lmacTxFrame` 在链接产物里没有任何直接调用点，
 * 只能经由 pp_ctx 函数表（表项实测在 pp_ctx+0x80）被 callx8 调用。
 * 要回答"我们的 AUTH 帧到底有没有走到 LMAC 发送这一步"，
 * 只能把这个表项换成自己的桩来计数。
 *
 * 安全性：调用方用 callx8，按 windowed ABI 必须假定 a8..a15 已被破坏，
 * 所以只动 a8/a9 不影响任何参数；a2..a7 与栈上参数原样保留。
 *
 * 字面量用 `.literal` 指令放进当前 text 段的字面量池，
 * 这样 l32r 一定在范围内（放独立 .literal 段会 out of range）。
 */
    .section .flash.text,"ax",@progbits
    .globl s3_lmac_tx_tramp
    .type  s3_lmac_tx_tramp,@function
    .align 4
s3_lmac_tx_tramp:
    l32r   a8, .Lcnt
    l32i   a9, a8, 0
    addi   a9, a9, 1
    s32i   a9, a8, 0
    l32r   a8, .Lreal
    jx     a8
    .size s3_lmac_tx_tramp, . - s3_lmac_tx_tramp

    .literal .Lcnt,  s3_lmac_tx_n
    .literal .Lreal, lmacTxFrame
