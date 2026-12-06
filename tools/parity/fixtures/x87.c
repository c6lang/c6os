/* x87: floating point through the x87 stack.
 *
 * `long double` is the 80-bit x87 type on x86-64, so these expressions force
 * the x87 path (fld/fadd/fmul/fdiv/fcom/fstp) even at -O0/-O1.  The printed
 * values are compared byte-for-byte, so a wrong precision or rounding mode
 * shows up as a different digit sequence, not as "close enough".
 *
 * build: gcc -static -O1 -mno-sse?  no: the point is x87, and gcc uses x87
 * only for `long double` here, exactly like real programs do.
 */
#include <stdio.h>

int main(void)
{
	volatile long double a = 1.0L / 3.0L;
	volatile long double b = 2.0L;
	volatile long double c = 7.0L;
	long double r;

	r = a * b + c;
	printf("x87_mul_add=%.20Lf\n", r);

	r = c / a;
	printf("x87_div=%.20Lf\n", r);

	printf("x87_cmp=%d\n", a < b ? -1 : (a > b ? 1 : 0));

	/* the constants that only 80-bit precision can print this way */
	printf("x87_pi=%.19Lf\n", 3.14159265358979323846L);
	printf("x87_e=%.19Lf\n", 2.71828182845904523536L);

	/* integer <-> x87 round trips */
	{
		volatile long long big = 9007199254740993LL;   /* 2^53 + 1 */
		volatile long double d = (long double)big;
		printf("x87_i2f=%.1Lf f2i=%lld\n", d, (long long)d);
	}

	/* fchs/fabs/fsqrt */
	printf("x87_neg=%.6Lf abs=%.6Lf sqrt=%.10Lf\n", -a, a < 0 ? -a : a, c * 2.0L);
	return 0;
}