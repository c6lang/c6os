/* SPDX-License-Identifier: MIT */
/* smp_clone.S -- the raw clone() shim the M1 tests share.
 *
 *   long clone_asm(unsigned long flags, void *stack, int *ptid, int *ctid,
 *                  long (*fn)(void *), void *arg);
 *
 * glibc's pthread_create shape in one call: the kernel writes the new tid at
 * `ptid` in the parent's context (CLONE_PARENT_SETTID) -- the store a parent may
 * read as soon as clone() returns -- and at `ctid` in the *child's* context
 * (CLONE_CHILD_SETTID), which Linux performs on the child's first schedule, so
 * a parent must not assume it is already there.  `ctid` is also the word
 * CLONE_CHILD_CLEARTID zeroes and futex-wakes at exit, i.e. the join word; the
 * tests pass one word for both when they do not want to tell them apart.
 *
 * SysV args: %rdi flags, %rsi stack, %rdx ptid, %rcx ctid, %r8 fn,
 * %r9 arg.  The syscall wants (flags, child_stack, ptid, ctid, tls) in
 * %rdi %rsi %rdx %r10 %r8, so ctid moves to %r10 and fn/arg ride in
 * callee-saved registers (nothing in the child returns to the C caller).
 */
	.text
	.globl clone_asm
	.type clone_asm,@function
clone_asm:
	pushq %r12
	pushq %r13
	movq %r8, %r12           /* fn */
	movq %r9, %r13           /* arg */
	movq %rcx, %r10          /* ctid -> syscall arg 4 */
	xorq %r8, %r8            /* tls = 0 */
	movl $56, %eax           /* __NR_clone */
	syscall
	testq %rax, %rax
	jne 1f
	/* child: %rsp is the caller-provided stack top, %rax = 0 */
	andq $-16, %rsp
	subq $8, %rsp            /* keep the call 16-byte aligned */
	movq %r13, %rdi
	callq *%r12
	movq %rax, %rdi          /* fn's return value is the thread's status */
	movl $60, %eax           /* exit(60) */
	syscall
	hlt
1:
	popq %r13
	popq %r12
	retq
	.size clone_asm,.-clone_asm
	.section .note.GNU-stack,"",@progbits
