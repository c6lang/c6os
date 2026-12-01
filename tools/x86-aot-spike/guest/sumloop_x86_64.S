/*
 * Runtime probe: 100,000,000 iterations of add/store/dec/jne, then exit
 * with (sum & 0xff) as the exit status.  The same ELF is executed by
 * native, qemu, and the lifted wasm module, so the exit status is a cheap
 * correctness check and the wall time is a rough runtime comparison.
 *
 * Two deliberate details for the AOT experiment:
 *  - trip_count is loaded from .data (a volatile guest load in the lifted
 *    IR), not from an immediate;
 *  - the loop stores the accumulator to scratch on every iteration (a
 *    volatile guest store), so LLVM cannot turn the arithmetic series into
 *    a closed form.  With only the volatile trip-count load, LLVM did
 *    exactly that: it replaced the whole 100M iteration loop with the
 *    n(n+1)/2 formula, and the "benchmark" ran in 0.09 ms.
 */
	.global _start
	.text
_start:
	mov	trip_count(%rip), %rcx
	xor	%eax, %eax
1:
	add	%rcx, %rax
	mov	%rax, scratch(%rip)
	dec	%rcx
	jne	1b
	mov	%eax, %edi
	mov	$60, %eax
	syscall
	ret

	.data
	.align 8
scratch:
	.quad 0
trip_count:
	.quad 100000000
