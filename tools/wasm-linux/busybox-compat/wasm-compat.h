/*
 * wasm32-linux compatibility shims for the BusyBox build (L2-2).
 *
 * musl's wasm32 port deliberately omits mmap(2): its <sys/mman.h> hides the
 * MAP_ and PROT_ constants and libc.a's mmap.o member defines no symbols.
 * BusyBox's libbb compiles mmap_read()/mmap_anon()/xmmap_anon() unconditionally
 * (libbb/xfuncs_printf.c), so a plain `make` against the wasm32 sysroot fails
 * with "use of undeclared identifier 'PROT_READ'" before the link is reached.
 *
 * This header is force-included (-include) into every BusyBox translation unit.
 * It only fills the gaps: mmap() becomes a malloc-backed emulation that is
 * functionally sufficient for the "read a file into a buffer" and "anonymous
 * scratch buffer" uses in BusyBox.  It is not a WASI shim, does not add any
 * import, and the guest still issues only `linux.syscall`.
 *
 * The companion wasm-compat.c supplies the fork/vfork/system/popen stubs that
 * musl's wasm32 port cannot provide (see that file).
 */
#ifndef BB_WASM_COMPAT_H
#define BB_WASM_COMPAT_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE 1
#endif

#include <sys/mman.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/types.h>

#ifndef MAP_PRIVATE
#define MAP_SHARED 0x01
#define MAP_PRIVATE 0x02
#define MAP_FIXED 0x10
#define MAP_ANONYMOUS 0x20
#define MAP_ANON MAP_ANONYMOUS
#define PROT_NONE 0
#define PROT_READ 1
#define PROT_WRITE 2
#define PROT_EXEC 4
#endif

static inline void *bb_wasm_mmap(void *addr, size_t len, int prot, int flags,
				 int fd, off_t off)
{
	size_t got = 0;
	void *p;

	(void)addr;
	(void)prot;
	(void)flags;
	if (len == 0)
		len = 1;
	p = calloc(1, len);
	if (!p)
		return MAP_FAILED;
	while (fd >= 0 && got < len) {
		ssize_t n = pread(fd, (char *)p + got, len - got,
				  off + (off_t)got);
		if (n <= 0)
			break;
		got += (size_t)n;
	}
	return p;
}

static inline int bb_wasm_munmap(void *p, size_t len)
{
	(void)len;
	free(p);
	return 0;
}

#define mmap(a, l, p, f, fd, o) bb_wasm_mmap((a), (l), (p), (f), (fd), (o))
#define munmap(p, l) bb_wasm_munmap((p), (l))

#endif /* BB_WASM_COMPAT_H */