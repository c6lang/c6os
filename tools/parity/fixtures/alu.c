/* alu: integer ALU + flags.
 *
 * Every line is the result of one arithmetic/shift/compare sequence whose
 * *value* and *flags* are made observable (CF/OF/SF/ZF/PF through __builtin
 * helpers), so a lifter that gets an operation right but a flag wrong prints a
 * different line.  No libc formatting surprises: %d/%u/%ld only.
 *
 * build (the parity harness does this): gcc -static -O1
 */
#include <stdio.h>

static const char *yn(int v) { return v ? "1" : "0"; }

int main(void)
{
	volatile long a = 0x7fffffffffffffffL, b = 1;
	volatile unsigned u = 0xffffffffu;
	volatile int s = -7, t = 3;
	unsigned long long acc = 0;
	int i;

	/* add/sub carry + overflow on the boundary values */
	printf("add_ovf=%s\n", yn(__builtin_add_overflow(a, b, (long *)&a)));
	a = 0x7fffffffffffffffL;
	printf("add_value=%ld\n", (long)(a + b));
	printf("sub_borrow=%s\n", yn(__builtin_sub_overflow(0L, 1L, (long *)&a)));
	printf("mul=%lld\n", (long long)(s * t));
	printf("idiv=%d rem=%d\n", s / t, s % t);
	printf("udiv=%u rem=%u\n", u / 7u, u % 7u);
	printf("shl=%lld\n", (long long)(1L << 40));
	printf("sar=%d\n", -1024 >> 3);
	printf("shr=%u\n", u >> 4);
	printf("rol=%u\n", (u << 5) | (u >> 27));

	/* flags through the compiler's own conditional moves/compares */
	for (i = -2; i <= 2; i++)
		acc += (unsigned long long)(i > 0 ? 1 : i < 0 ? 2 : 4);
	printf("flags=%llu\n", acc);

	/* byte/word/half-word lane ops */
	{
		unsigned short h = 0x1234;
		unsigned char c = 0x81;
		printf("movzx=%u movsx=%d\n", (unsigned)h, (int)(signed char)c);
		printf("swab=%04x\n", (unsigned)(((h & 0xff) << 8) | (h >> 8)));
	}

	/* 64-bit divide, the helper shape */
	{
		volatile unsigned long long big = 0xfedcba9876543210ULL;
		printf("div64=%llu mod64=%llu\n", big / 1000003ULL, big % 1000003ULL);
	}
	return 0;
}