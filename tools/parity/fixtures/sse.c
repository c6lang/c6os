/* sse: scalar SSE floating point.
 *
 * printf("%f", ...) itself goes through the guest's own libc, so both sides run
 * the same code; what differs is the SSE arithmetic under it (movss/mulss/addsd,
 * cvtsi2sd, cvttsd2si).  Values are chosen so a rounding or lane-width mistake
 * prints a visibly different line.
 *
 * build: gcc -static -O1
 */
#include <stdio.h>

int main(void)
{
	volatile float f = 1.0f / 3.0f;
	volatile double d = 1.0 / 3.0;
	volatile float g = 16777217.0f;          /* 2^24 + 1: float rounds it */
	volatile double e = 9007199254740993.0;  /* 2^53 + 1: exact in a double? no */
	int i;

	printf("f=%.9f\n", (double)f);
	printf("d=%.17f\n", d);
	printf("g=%.1f\n", (double)g);
	printf("e=%.1f\n", e);

	printf("fsum=%.9f\n", (double)(f + f * 3.0f));
	printf("dsum=%.17f\n", d * 3.0 + 1.0);
	printf("fdiv=%.9f\n", (double)(f / 0.5f));

	for (i = 0; i < 5; i++) {
		double t = (double)i * 1.5 + 0.25;
		printf("row%d %.4f %.4f\n", i, t, t * t);
	}

	/* int <-> double conversions, both directions and both signs */
	{
		volatile int n = -1234567;
		volatile double dv = (double)n;
		printf("i2d=%.1f d2i=%d\n", dv, (int)(dv / 3.0));
	}
	printf("cmp=%d %d\n", d < 1.0, d > 1.0);
	return 0;
}