/* IRQ0 抢占：保存完整陷阱帧；需要抢占时把帧当作任务上下文切回调度器。 */
.globl irq0_stub
irq0_stub:
    pushq %rax
    pushq %rcx
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11
    pushq $irq_resume
    pushq %rbx
    pushq %rbp
    pushq %r12
    pushq %r13
    pushq %r14
    pushq %r15
    movq %rsp, %rdi
    call x86_irq_handler
    testl %eax, %eax
    jz 1f
    movq g_cur_ctx(%rip), %rdx
    testq %rdx, %rdx
    jz 1f
    movq %rsp, (%rdx)
    movq g_sched_sp(%rip), %rsp
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %rbp
    popq %rbx
    movl $0, g_in_task(%rip)
    sti
    ret
1:
    popq %r15
    popq %r14
    popq %r13
    popq %r12
    popq %rbp
    popq %rbx
    movl $0, g_in_task(%rip)
    sti
    ret
irq_resume:
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rax
    iretq

/* IRQ1（PS/2 键盘）：不切任务，只把扫描码交给 C 侧。
 * 帧布局与 irq0_stub 无关，进出对称即可；CPU 已经压了 SS/RSP/RFLAGS/CS/RIP。 */
.globl irq1_stub
irq1_stub:
    pushq %rax
    pushq %rcx
    pushq %rdx
    pushq %rsi
    pushq %rdi
    pushq %r8
    pushq %r9
    pushq %r10
    pushq %r11
    call x86_kbd_irq
    popq %r11
    popq %r10
    popq %r9
    popq %r8
    popq %rdi
    popq %rsi
    popq %rdx
    popq %rcx
    popq %rax
    iretq

.globl port_irq_save
port_irq_save:
    pushfq
    popq %rax
    cli
    ret

.globl port_irq_restore
port_irq_restore:
    testl $0x200, %edi
    jz 1f
    sti
1:
    ret

/* 没有可执行栈需求：显式声明，免得 ld 给整个镜像打上可执行栈。 */
.section .note.GNU-stack, "", @progbits
