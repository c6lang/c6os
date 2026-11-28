/* 用户态进入与系统调用陷入（L1：int 0x80 通道）。
 *
 * 返回用户态统一走 iretq，不用 sysret：
 *   1) sysret 遇到非规范 RCX 会 #GP，且是历史 CVE 温床；
 *   2) sysret 不恢复 SS:RSP，无法表达"返回时栈被信号改写"（信号投递必需）；
 *   3) 性能差异对兼容层目标可忽略。
 * 详见 docs/linux-abi.md §4.3。 */

.text

/* void port_user_enter(u64 as, u64 rip, u64 rsp, u64 arg)
 *   rdi=as  rsi=rip  rdx=rsp  rcx=arg  —— 不返回 */
.globl port_user_enter
port_user_enter:
    movq %rdi, %cr3              /* 切到进程地址空间 */
    movq %rcx, %rdi              /* 用户程序拿到 arg */
    pushq $0x23                  /* SS  = 用户数据 0x20 | 3 */
    pushq %rdx                   /* RSP */
    pushq $0x202                 /* RFLAGS：IF=1 —— 抢占式调度靠用户态中断 */
    pushq $0x2b                  /* CS  = 用户代码 0x28 | 3 */
    pushq %rsi                   /* RIP */
    xorq %rax, %rax
    xorq %rbx, %rbx
    xorq %rcx, %rcx
    xorq %rdx, %rdx
    xorq %rsi, %rsi
    xorq %rbp, %rbp
    xorq %r8,  %r8
    xorq %r9,  %r9
    xorq %r10, %r10
    xorq %r11, %r11
    xorq %r12, %r12
    xorq %r13, %r13
    xorq %r14, %r14
    xorq %r15, %r15
    iretq

/* 中断门入口（DPL3）。CPU 已按 TSS.RSP0 换到内核栈并压入
 * SS / RSP / RFLAGS / CS / RIP，这里只负责保存通用寄存器。
 * 压栈顺序必须与 port/x86_64/linux.c 的 X86Regs 完全一致。 */
.globl x86_int80_entry
x86_int80_entry:
    pushq %rax
    pushq %rbx
    pushq %rcx
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %rbp
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, %rdi
    sti                                  /* 同上：int 0x80 也要开中断 */
    call x86_syscall_dispatch
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rbp
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rbx
    popq %rax
    /* int 0x80 返回：RFLAGS 是 CPU 压的那一份，同样补 IF=1。这时的栈顶是
     * RIP、CS、RFLAGS，RFLAGS 在 16(%rsp)。 */
    orq $0x200, 16(%rsp)
    iretq

/* ---- 原生 Linux 系统调用通道：syscall 指令（MSR_LSTAR）----
 *
 * 进入时：RAX=nr，RDI/RSI/RDX/R10/R8/R9=参数，RCX=返回 RIP，R11=用户 RFLAGS，
 *         RSP 仍是用户栈（syscall 不换栈），CS/SS 已由 STAR 换成内核段。
 * 返回：统一 iretq（理由见 docs/linux-abi.md §4.3）。
 */
.globl x86_syscall_entry
x86_syscall_entry:
    movq %rsp, x86_user_rsp(%rip)        /* 先记下用户栈 */
    movq x86_kern_stack(%rip), %rsp      /* 换到内核栈 */
    pushq x86_user_rsp(%rip)             /* 返回时要用 */
    pushq %rax
    pushq %rbx
    pushq %rcx                           /* 用户 RIP */
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %rbp
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11                           /* 用户 RFLAGS */
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, %rdi                      /* &LxRegs */
    /* syscall 指令进入时 CPU 会把 IF 清 0（x86-64 规范），而内核里很多路径会
     * 阻塞/自旋（accept/poll/futex/网络 pump）。不在这里开中断，整个系统调用
     * 期间就再没有定时器 tick：看门狗、futex/poll 超时、抢占全都停摆，一旦
     * 某个线程在 ring0 里自旋，整机就"静默死掉"（G5 里 Chrome 卡在 GPU 通道
     * 后没有任何日志、没有 [wd]、连定时 dump 都不触发，就是这条）。
     * 内核栈此时已经切换好、寄存器帧也已压好，开中断是安全的（IRQ 存帧走
     * g_sched_sp 那套，和 ring3 抢占是同一个机制）。 */
    sti
    call x86_syscall_dispatch
/* 返回用户态的唯一出口：RSP 指向一个 LxFrame（15 个通用寄存器 + 用户 RSP）。
 * 系统调用返回与 x86_resume_user 共用这段，保证只有一份恢复逻辑。
 *
 * 用户 RSP 必须直接按内存操作数取（pushq 8(%rsp)），不能借通用寄存器中转：
 * Linux 的 syscall 只破坏 RCX/R11，R10 是普通参数寄存器，用户态会跨 syscall
 * 保留它。以前 `popq %r10` 把用户 RSP 装进 R10 后就直接压栈，返回用户态时
 * R10 变成了栈指针 —— musl 的 __stdout_write 正好把要写的 len 存在 R10 里
 * （`mov %rdx,%r10` → syscall(TIOCGWINSZ) → `mov %r10,%rdx`），于是 writev
 * 的长度成了栈地址、整段写入 EFAULT，curl 把 body 打向终端就报
 * "(23) Failure writing output to destination"。 */
.globl x86_ret_to_user
x86_ret_to_user:
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rbp
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rbx
    popq %rax                            /* 系统调用返回值 */
    /* 用户态必须永远带 IF=1：内核里大段路径是 cli 的（信号帧重建、fork 出来的
     * 首帧、被抢占后 resume 的帧都可能是 RFLAGS=0 的初值）。少了这一位，进程
     * 回到 ring3 就再也收不到定时器中断 —— 整机静默失去抢占/键盘/超时（G5 带
     * 数据盘启动时 chrome 就是这样：没有任何 [tick]，键盘 IRQ 也不来）。 */
    orq $0x200, %r11                     /* RFLAGS |= IF */
    pushq $0x23                          /* SS  = 用户数据 | 3 */
    pushq 8(%rsp)                        /* 用户 RSP：帧顶那格，压了 SS 后偏移 8 */
    pushq %r11                           /* RFLAGS（用户原值） */
    pushq $0x2b                          /* CS  = 用户代码 | 3 */
    pushq %rcx                           /* RIP */
    iretq

/* ---- L5：协作调度 ---------------------------------------------------------
 *
 * lx_ctx_switch(&save_sp, new_sp)：保存 callee-saved 到当前栈，把 RSP 存进
 * *save_sp，再换到 new_sp 继续。首次运行的子进程用 x86_resume_user 当"返回
 * 地址"，从 LxFrame 恢复寄存器后 iretq —— 这样新进程不需要伪造整条 C 调用链。
 */
.globl lx_ctx_switch
lx_ctx_switch:                       /* rdi = &save_sp, rsi = new_sp */
    pushq %rbp
    pushq %rbx
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, (%rdi)
    movq %rsi, %rsp
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %rbx
    popq %rbp
    retq

.globl x86_resume_user
x86_resume_user:
    movq x86_resume_frame(%rip), %rsp
    jmp x86_ret_to_user

.section .data
.align 8
.globl x86_resume_frame
x86_resume_frame:
    .quad 0
.text

/* ---- 异常（0..31）：观测优先 ----------------------------------------------
 *
 * 没有这些桩，任何内核 trap 都会因为 IDT 里没有门而直接三重故障 ——
 * 在 qemu 里表现为"上一行日志之后整机消失"，是排查成本最高的一种失败。
 * 这里统一压一个帧交给 C：vec, err, rip, cs, rflags, rsp, ss。
 */
.section .text

.irp v, 0,1,2,3,4,5,6,7,9,15,16,18,19,20,22,23,24,25,26,27,28,31
.globl x86_exc_\v
x86_exc_\v:
    pushq $0                          /* 无错误码，补一个占位 */
    pushq $\v
    jmp x86_exc_common
.endr

.irp v, 8,10,11,12,13,14,17,21,29,30
.globl x86_exc_\v
x86_exc_\v:
    pushq $\v                         /* CPU 已压入 err */
    jmp x86_exc_common
.endr

x86_exc_common:
    pushq %rax
    pushq %rbx
    pushq %rcx
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %rbp
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, %rdi
    movq %cr2, %rsi
    call x86_exc_dump
    testq %rax, %rax                     /* 非 0：信号已投递，回用户态 */
    jne 2f
1:
    cli
    hlt
    jmp 1b
2:
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rbp
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rbx
    popq %rax
    addq $16, %rsp                       /* 丢掉 vec 与 err */
    iretq

/* ---- 定时器（IRQ0 → 向量 0x20）-----------------------------------------
 *
 * 从 ring3 进来时 CPU 已经用 TSS.RSP0 换到本进程的内核栈，并压好了
 * [RIP, CS, RFLAGS, RSP, SS]。这里只补 15 个通用寄存器交给 C，处理完
 * 原样弹回去 iretq —— 注意**不能**套用 x86_ret_to_user：那条路要用 rcx
 * 和 r11 装 RIP/RFLAGS，而中断必须原封不动保留用户的 rcx/r11。
 */
.globl x86_timer_entry
x86_timer_entry:
    pushq %rax
    pushq %rbx
    pushq %rcx
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %rbp
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, %rdi
    call x86_timer_dispatch
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rbp
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rbx
    popq %rax
    iretq

.section .data
.align 8
.globl x86_exc_table
x86_exc_table:
.irp v, 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31
    .quad x86_exc_\v
.endr

/* 没有可执行栈需求：显式声明，免得 ld 给整个镜像打上可执行栈。 */
.section .note.GNU-stack, "", @progbits
