# tools/guest-installer/Makefile — build the c6os-app verifier (§8).
#
#   make                 both artefacts
#   make c6sig           libc6sig.a (Ed25519/SHA-256/SHA-512/canonical digest/
#                        ustar/gzip/trust-store library, no dependencies)
#   make c6os-verify     the CLI
#   make guest-static    c6os-verify as a static x86-64 binary for the guest
#                        (Alpine/musl: `make guest-static CC_STATIC=gcc`;
#                         a cross toolchain works the same way, e.g.
#                         `make guest-static CC_STATIC=x86_64-alpine-linux-musl-gcc`)
#   make test            node --test test-c6sig.mjs (the C/Node parity matrix)
#   make clean
#
# The whole library is C11 + libc: SHA-256, SHA-512, Ed25519 (verify only),
# canonical JSON, ustar and gzip/DEFLATE all live in c6sig.c, so the guest
# binary links nothing but libc.

CC ?= cc
AR ?= ar
CFLAGS ?= -std=c11 -O2 -Wall -Wextra -Werror
CFLAGS += -D_POSIX_C_SOURCE=200809L
LDFLAGS ?=
CC_STATIC ?= gcc
STATIC_CFLAGS ?= -std=c11 -O2 -Wall -Wextra -Werror -static

HDRS = c6sig.h
OBJS = c6sig.o
LIB = libc6sig.a

.PHONY: all c6sig c6os-verify guest-static test clean

all: c6sig c6os-verify

c6sig: $(LIB)

$(LIB): $(OBJS)
	$(AR) rcs $@ $(OBJS)

c6sig.o: c6sig.c $(HDRS)
	$(CC) $(CFLAGS) -c c6sig.c -o $@

c6os-verify.o: c6os-verify.c $(HDRS)
	$(CC) $(CFLAGS) -c c6os-verify.c -o $@

c6os-verify: c6os-verify.o $(LIB)
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ c6os-verify.o $(LIB)

# Static x86-64 build for the guest.  Alpine's libc IS musl, so plain
# `gcc -static` on the guest (or the x64-alpine cross gcc) produces a binary
# that runs there; nothing here needs libm, libdl or libpthread.
guest-static: c6os-verify-guest-static

c6os-verify-guest-static: c6os-verify.c c6sig.c $(HDRS)
	$(CC_STATIC) $(STATIC_CFLAGS) -o $@ c6os-verify.c c6sig.c
	@echo "built $@ (static x86-64):"
	@file $@ 2>/dev/null || true
	@ls -l $@

test: c6os-verify
	node --test test-c6sig.mjs

clean:
	rm -f $(OBJS) c6os-verify.o $(LIB) c6os-verify c6os-verify-guest-static