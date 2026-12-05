/* SPDX-License-Identifier: MIT */
/* t_sig_asm.S -- the pieces of the native signal test that must control the
 * x86-64 stack exactly: the guest restorer, a handler that clobbers a
 * callee-saved register, and a handler that executes rt_sigreturn itself.
 *
 * Entering a handler the runtime built the way the kernel does, %rsp points at
 * the rt_sigframe's pretcode slot, so a handler is "called" with
 * [%rsp] = the return address.
 */

    .text

/* The marker address a SA_RESTORER action installs. In the lifted model the
 * runtime resolves a handler's return address to rt_sigreturn, so these
 * instructions are the shape a real restorer has, not a path that executes. */
    .globl sig_restorer
    .type sig_restorer,@function
sig_restorer:
    movl $15, %eax
    syscall
    ret
    .size sig_restorer, .-sig_restorer

/* struct sigaction.sa_handler with no SA_RESTORER: the runtime trampoline is
 * the return address. Clobbers %rbx without saving it, which only works if
 * rt_sigreturn restores the interrupted %rbx. */
    .globl h_clobber
    .type h_clobber,@function
h_clobber:
    movl $1, g_hits(%rip)
    movq $0x7777, %rbx
    ret
    .size h_clobber, .-h_clobber

/* A restorer written by hand: pop the pretcode so %rsp = &frame->uc (exactly
 * where a kernel-entered restorer stands), then issue rt_sigreturn(15). The
 * runtime restores the interrupted context; the `ret` afterwards returns to
 * the delivery point, which then continues the interrupted instruction. */
    .globl h_ret15
    .type h_ret15,@function
h_ret15:
    popq %rax
    movl $1, g_hits(%rip)
    movl $15, %eax
    syscall
    ret
    .size h_ret15, .-h_ret15

    .section .note.GNU-stack,"",@progbits