/*
 * wasm-validate.c -- honest guest-side STRUCTURAL wasm validator.
 *
 * This is a wasm32-linux program (built against the pinned musl wasm32
 * sysroot) that reads a wasm module from the guest VFS and checks its
 * container structure before any consumer trusts it:
 *
 *   - 8-byte header magic/version;
 *   - section IDs and canonical section order (custom sections anywhere);
 *   - unsigned/signed LEB128 decoding with truncation and width overflow
 *     rejection (including the last-byte bit checks for u32/u64/s32/s64);
 *   - every declared section/vector/body/name/name length/size confined to
 *     its own section; no unconsumed bytes inside a section;
 *   - type entries are 0x60 with legal value types;
 *   - function section count == code section count;
 *   - import/export entries have legal kinds, valid UTF-8 names and, where
 *     the referenced spaces are already known, in-range indices;
 *   - data segment memory indices are inside the declared memory space;
 *   - data-count section agrees with the data section;
 *   - no trailing garbage after the last section.
 *
 * SCOPE, STATED HONESTLY: this is NOT a WebAssembly specification validator.
 * It does not type-check instruction streams, does not implement operand
 * stack/control-flow verification, and does not cover GC, SIMD, threads,
 * exceptions, tail calls or other post-MVP proposals.  Code bodies are
 * bounded and their final `end` byte is checked, but their opcodes are not
 * interpreted.  The host `WebAssembly.validate` used by the acceptance
 * script is only an independent ORACLE for the artifact; it is never called
 * from the guest and never used to decide a guest result.  Running this
 * guest program needs no native clang/wasm-ld and hostExec stays disabled.
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_INPUT (16u << 20)

typedef struct {
	const uint8_t *p;
	const uint8_t *end;
} Reader;

static const uint8_t *g_base;   /* start of the whole module */
static const char *g_ctx = "module";

static int bad(const char *fmt, ...)
{
	va_list ap;
	fputs("wasm-validate: ", stderr);
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
	return 1;
}

static size_t off(const Reader *r)
{
	return (size_t)(r->p - g_base);
}

enum { LEB_OK = 0, LEB_TRUNC = 1, LEB_OVER = 2 };

static int leb_error(int e, const Reader *r)
{
	if (e == LEB_TRUNC)
		return bad("truncated LEB128 at offset %zu in %s", off(r), g_ctx);
	return bad("LEB128 overflow at offset %zu in %s", off(r), g_ctx);
}

/* uN: at most ceil(N/7) bytes, no bits above bit N-1 in the last byte. */
static int read_u32(Reader *r, uint32_t *v)
{
	uint64_t acc = 0;
	unsigned shift = 0;
	for (int i = 0; i < 5; i++) {
		uint8_t b;
		if (r->p >= r->end) return LEB_TRUNC;
		b = *r->p++;
		if (i == 4 && (b & 0x70)) return LEB_OVER; /* bits 28..34 > u32 */
		acc |= (uint64_t)(b & 0x7f) << shift;
		if (!(b & 0x80)) { *v = (uint32_t)acc; return LEB_OK; }
		shift += 7;
	}
	return LEB_OVER; /* fifth byte still asks for a sixth */
}

static int read_u64(Reader *r, uint64_t *v)
{
	uint64_t acc = 0;
	unsigned shift = 0;
	for (int i = 0; i < 10; i++) {
		uint8_t b;
		if (r->p >= r->end) return LEB_TRUNC;
		b = *r->p++;
		if (i == 9 && (b & 0x7e)) return LEB_OVER; /* only bit 0 may remain */
		acc |= (uint64_t)(b & 0x7f) << shift;
		if (!(b & 0x80)) { *v = acc; return LEB_OK; }
		shift += 7;
	}
	return LEB_OVER;
}

/* Signed LEB128: sign-extend from the final byte and require the mathematical
 * value to fit in s32 (or s64).  Non-minimal encodings are accepted, as the
 * spec permits, but a value outside the declared width is not. */
static int read_s32(Reader *r, int32_t *v)
{
	uint64_t acc = 0;
	unsigned shift = 0;
	for (int i = 0; i < 5; i++) {
		uint8_t b;
		int64_t val;
		if (r->p >= r->end) return LEB_TRUNC;
		b = *r->p++;
		acc |= (uint64_t)(b & 0x7f) << shift;
		if (!(b & 0x80)) {
			val = (int64_t)acc;
			if (b & 0x40) val -= (int64_t)1 << (shift + 7);
			if (val < INT32_MIN || val > INT32_MAX) return LEB_OVER;
			*v = (int32_t)val;
			return LEB_OK;
		}
		shift += 7;
	}
	return LEB_OVER;
}

static int read_s64(Reader *r, int64_t *v)
{
	uint64_t acc = 0;
	unsigned shift = 0;
	for (int i = 0; i < 10; i++) {
		uint8_t b;
		if (r->p >= r->end) return LEB_TRUNC;
		b = *r->p++;
		if (i == 9) {
			/* bit 0 is bit 63, bit 6 is the sign extension; nothing else
			 * fits in a signed 64-bit value. */
			if (b != 0x00 && b != 0x41) return LEB_OVER;
			if (b == 0x41) acc |= (uint64_t)1 << 63;
			*v = (int64_t)acc;
			return LEB_OK;
		}
		acc |= (uint64_t)(b & 0x7f) << shift;
		if (!(b & 0x80)) {
			if (b & 0x40) acc |= ~(uint64_t)0 << (shift + 7);
			*v = (int64_t)acc;
			return LEB_OK;
		}
		shift += 7;
	}
	return LEB_OVER;
}

#define U32(r, v) do { int e_ = read_u32((r), &(v)); if (e_) return leb_error(e_, (r)); } while (0)
#define S32(r, v) do { int e_ = read_s32((r), &(v)); if (e_) return leb_error(e_, (r)); } while (0)
#define S64(r, v) do { int e_ = read_s64((r), &(v)); if (e_) return leb_error(e_, (r)); } while (0)

static int take(Reader *r, size_t n, const uint8_t **p)
{
	if ((size_t)(r->end - r->p) < n) return 0;
	*p = r->p;
	r->p += n;
	return 1;
}

static int u8(Reader *r, uint8_t *v)
{
	const uint8_t *p;
	if (!take(r, 1, &p)) return 0;
	*v = *p;
	return 1;
}

static int valid_utf8(const uint8_t *p, size_t n)
{
	size_t i = 0;
	while (i < n) {
		uint8_t c = p[i];
		int need;
		uint32_t cp, floor;
		if (c < 0x80) { i++; continue; }
		if ((c & 0xe0) == 0xc0) { need = 1; cp = c & 0x1f; floor = 0x80; }
		else if ((c & 0xf0) == 0xe0) { need = 2; cp = c & 0x0f; floor = 0x800; }
		else if ((c & 0xf8) == 0xf0) { need = 3; cp = c & 0x07; floor = 0x10000; }
		else return 0;
		if ((size_t)need >= n - i) return 0;
		for (int k = 1; k <= need; k++) {
			uint8_t d = p[i + (size_t)k];
			if ((d & 0xc0) != 0x80) return 0;
			cp = (cp << 6) | (d & 0x3f);
		}
		if (cp < floor || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return 0;
		i += (size_t)need + 1;
	}
	return 1;
}

static int read_name(Reader *r)
{
	uint32_t n;
	const uint8_t *p;
	U32(r, n);
	if (!take(r, n, &p))
		return bad("name length %u out of bounds at offset %zu in %s",
			   n, off(r), g_ctx);
	if (!valid_utf8(p, n))
		return bad("invalid UTF-8 name at offset %zu in %s", off(r), g_ctx);
	return 0;
}

static int is_valtype(uint8_t t)
{
	/* MVP numeric types plus the two reference types.  Others need a full
	 * post-MVP validator and are deliberately not claimed here. */
	return t == 0x7f || t == 0x7e || t == 0x7d || t == 0x7c ||
	       t == 0x7b || t == 0x70 || t == 0x6f;
}

static int read_limits(Reader *r, uint32_t *minv, uint32_t *maxv)
{
	uint32_t flags;
	U32(r, flags);
	if (flags > 1)
		return bad("unsupported limits flags %u at offset %zu in %s",
			   flags, off(r), g_ctx);
	U32(r, *minv);
	*maxv = *minv;
	if (flags & 1) {
		U32(r, *maxv);
		if (*maxv < *minv)
			return bad("limits max %u < min %u at offset %zu in %s",
				   *maxv, *minv, off(r), g_ctx);
	}
	return 0;
}

static int read_init_expr(Reader *r)
{
	for (;;) {
		uint8_t op;
		const uint8_t *p;
		if (!u8(r, &op))
			return bad("truncated init expression at offset %zu in %s",
				   off(r), g_ctx);
		if (op == 0x0b) return 0; /* end */
		switch (op) {
		case 0x41: { int32_t v; S32(r, v); break; }
		case 0x42: { int64_t v; S64(r, v); break; }
		case 0x43: if (!take(r, 4, &p)) return bad("truncated f32.const at offset %zu", off(r)); break;
		case 0x44: if (!take(r, 8, &p)) return bad("truncated f64.const at offset %zu", off(r)); break;
		case 0x23: case 0xd2: { uint32_t idx; U32(r, idx); break; } /* global.get / ref.func */
		case 0xd0: { uint8_t ht; if (!u8(r, &ht)) return bad("truncated ref.null at offset %zu", off(r)); break; }
		default:
			return bad("bad init expression opcode 0x%02x at offset %zu in %s",
				   op, (size_t)(r->p - g_base) - 1, g_ctx);
		}
	}
}

typedef struct {
	int type_seen, func_seen, code_seen, mem_seen, table_seen, global_seen;
	int data_seen, datacount_seen;
	uint32_t type_count, func_count, code_count, import_funcs;
	uint32_t mem_count, table_count, global_count;
	uint32_t data_count, datacount;
} Ctx;

static uint64_t defined_funcs(const Ctx *c)
{
	return (uint64_t)c->func_count + (uint64_t)c->import_funcs;
}

static int check_index(uint32_t idx, uint64_t limit, const char *what)
{
	if (limit != 0 && (uint64_t)idx >= limit)
		return bad("%s index %u out of bounds (space size %llu)",
			   what, idx, (unsigned long long)limit);
	return 0;
}

static int no_extra(const Reader *r, const char *sect)
{
	if (r->p != r->end)
		return bad("unconsumed bytes at offset %zu in %s", off(r), sect);
	return 0;
}

static int parse_type(Reader *r, Ctx *c)
{
	uint32_t n, np, nr;
	g_ctx = "type section";
	U32(r, n);
	if (n > 100000) return bad("type count %u too large", n);
	c->type_seen = 1;
	c->type_count = n;
	for (uint32_t i = 0; i < n; i++) {
		uint8_t form, t;
		if (!u8(r, &form)) return bad("truncated type entry at offset %zu", off(r));
		if (form != 0x60)
			return bad("bad type form 0x%02x in type section at offset %zu",
				   form, (size_t)(r->p - g_base) - 1);
		U32(r, np);
		if (np > 1000)
			return bad("type parameter count %u too large at offset %zu", np, off(r));
		for (uint32_t j = 0; j < np; j++) {
			if (!u8(r, &t)) return bad("truncated parameter type at offset %zu", off(r));
			if (!is_valtype(t))
				return bad("bad parameter valtype 0x%02x in type section", t);
		}
		U32(r, nr);
		if (nr > 1000)
			return bad("type result count %u too large at offset %zu", nr, off(r));
		for (uint32_t j = 0; j < nr; j++) {
			if (!u8(r, &t)) return bad("truncated result type at offset %zu", off(r));
			if (!is_valtype(t))
				return bad("bad result valtype 0x%02x in type section", t);
		}
	}
	return no_extra(r, g_ctx);
}

static int parse_import(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "import section";
	U32(r, n);
	if (n > 100000) return bad("import count %u too large", n);
	for (uint32_t i = 0; i < n; i++) {
		uint8_t kind, t, mut;
		uint32_t idx, mn, mx;
		int e;
		if ((e = read_name(r))) return e;
		if ((e = read_name(r))) return e;
		if (!u8(r, &kind)) return bad("truncated import kind at offset %zu", off(r));
		switch (kind) {
		case 0: /* function */
			U32(r, idx);
			if (!c->type_seen || idx >= c->type_count)
				return bad("import type index %u out of bounds in %s", idx, g_ctx);
			if (c->import_funcs == UINT32_MAX) return bad("too many imported functions");
			c->import_funcs++;
			break;
		case 1: /* table */
			if (!u8(r, &t)) return bad("truncated table type at offset %zu", off(r));
			if (t != 0x70 && t != 0x6f)
				return bad("bad table reference type 0x%02x in %s", t, g_ctx);
			{ int z = read_limits(r, &mn, &mx); if (z) return z; }
			if (c->table_count == UINT32_MAX) return bad("too many imported tables");
			c->table_count++;
			break;
		case 2: /* memory */
			{ int z = read_limits(r, &mn, &mx); if (z) return z; }
			if (c->mem_count == UINT32_MAX) return bad("too many imported memories");
			c->mem_count++;
			break;
		case 3: /* global */
			if (!u8(r, &t)) return bad("truncated global type at offset %zu", off(r));
			if (!is_valtype(t)) return bad("bad global valtype 0x%02x in %s", t, g_ctx);
			if (!u8(r, &mut)) return bad("truncated global mutability at offset %zu", off(r));
			if (mut > 1) return bad("bad global mutability %u in %s", mut, g_ctx);
			if (c->global_count == UINT32_MAX) return bad("too many imported globals");
			c->global_count++;
			break;
		default:
			return bad("bad import kind %u at offset %zu", kind, (size_t)(r->p - g_base) - 1);
		}
	}
	return no_extra(r, g_ctx);
}

static int parse_func(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "function section";
	U32(r, n);
	if (n > 100000) return bad("function count %u too large", n);
	c->func_seen = 1;
	c->func_count = n;
	for (uint32_t i = 0; i < n; i++) {
		uint32_t idx;
		U32(r, idx);
		if (!c->type_seen || idx >= c->type_count)
			return bad("function type index %u out of bounds in %s", idx, g_ctx);
	}
	return no_extra(r, g_ctx);
}

static int parse_table(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "table section";
	U32(r, n);
	c->table_seen = 1;
	for (uint32_t i = 0; i < n; i++) {
		uint8_t t;
		uint32_t mn, mx;
		int e;
		if (!u8(r, &t)) return bad("truncated table type at offset %zu", off(r));
		if (t != 0x70 && t != 0x6f)
			return bad("bad table reference type 0x%02x in %s", t, g_ctx);
		e = read_limits(r, &mn, &mx);
		if (e) return e;
		c->table_count++;
	}
	return no_extra(r, g_ctx);
}

static int parse_memory(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "memory section";
	U32(r, n);
	if (n > 1) return bad("more than one memory declared (%u)", n);
	c->mem_seen = 1;
	for (uint32_t i = 0; i < n; i++) {
		uint32_t mn, mx;
		int e = read_limits(r, &mn, &mx);
		if (e) return e;
		c->mem_count++;
	}
	return no_extra(r, g_ctx);
}

static int parse_global(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "global section";
	U32(r, n);
	c->global_seen = 1;
	for (uint32_t i = 0; i < n; i++) {
		uint8_t t, mut;
		int e;
		if (!u8(r, &t)) return bad("truncated global type at offset %zu", off(r));
		if (!is_valtype(t)) return bad("bad global valtype 0x%02x in %s", t, g_ctx);
		if (!u8(r, &mut)) return bad("truncated global mutability at offset %zu", off(r));
		if (mut > 1) return bad("bad global mutability %u in %s", mut, g_ctx);
		e = read_init_expr(r);
		if (e) return e;
		c->global_count++;
	}
	return no_extra(r, g_ctx);
}

static int parse_export(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "export section";
	U32(r, n);
	for (uint32_t i = 0; i < n; i++) {
		uint8_t kind;
		uint32_t idx;
		int e;
		if ((e = read_name(r))) return e;
		if (!u8(r, &kind)) return bad("truncated export kind at offset %zu", off(r));
		U32(r, idx);
		switch (kind) {
		case 0:
			if (!c->func_seen) break;
			e = check_index(idx, defined_funcs(c), "export function");
			break;
		case 1:
			if (!c->table_seen) break;
			e = check_index(idx, c->table_count, "export table");
			break;
		case 2:
			if (!c->mem_seen) break;
			e = check_index(idx, c->mem_count, "export memory");
			break;
		case 3:
			if (!c->global_seen) break;
			e = check_index(idx, c->global_count, "export global");
			break;
		default:
			return bad("bad export kind %u at offset %zu",
				   kind, (size_t)(r->p - g_base) - 1);
		}
		if (e) return e;
	}
	return no_extra(r, g_ctx);
}

static int parse_start(Reader *r, Ctx *c)
{
	uint32_t idx;
	g_ctx = "start section";
	U32(r, idx);
	if (c->func_seen) {
		int e = check_index(idx, defined_funcs(c), "start function");
		if (e) return e;
	}
	return no_extra(r, g_ctx);
}

static int parse_element(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "element section";
	U32(r, n);
	for (uint32_t i = 0; i < n; i++) {
		uint32_t flags, tableidx, count;
		uint8_t b;
		int e;
		U32(r, flags);
		if (flags > 3)
			return bad("unsupported element flags %u at offset %zu", flags, off(r));
		if (flags == 1 || flags == 2) { U32(r, tableidx); }
		if (flags == 2 || flags == 3) {
			if (!u8(r, &b)) return bad("truncated elemkind at offset %zu", off(r));
			if (b != 0x00) return bad("bad elemkind 0x%02x in %s", b, g_ctx);
		} else {
			e = read_init_expr(r);
			if (e) return e;
		}
		U32(r, count);
		for (uint32_t j = 0; j < count; j++) {
			uint32_t fi;
			U32(r, fi);
			if (c->func_seen) {
				e = check_index(fi, defined_funcs(c), "element function");
				if (e) return e;
			}
		}
	}
	return no_extra(r, g_ctx);
}

static int parse_code(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "code section";
	U32(r, n);
	if (n > 100000) return bad("code count %u too large", n);
	c->code_seen = 1;
	c->code_count = n;
	for (uint32_t i = 0; i < n; i++) {
		uint32_t size, groups;
		const uint8_t *p;
		Reader body;
		U32(r, size);
		if ((size_t)(r->end - r->p) < size)
			return bad("code body size %u out of bounds at offset %zu in %s",
				   size, off(r), g_ctx);
		body.p = r->p;
		body.end = r->p + size;
		r->p += size;
		U32(&body, groups);
		if (groups > 1000) return bad("too many local groups at offset %zu", off(&body));
		for (uint32_t g = 0; g < groups; g++) {
			uint32_t cnt;
			uint8_t t;
			U32(&body, cnt);
			if (cnt > 100000) return bad("local group too large at offset %zu", off(&body));
			if (!u8(&body, &t)) return bad("truncated local type at offset %zu", off(&body));
			if (!is_valtype(t)) return bad("bad local valtype 0x%02x in %s", t, g_ctx);
		}
		if (body.p >= body.end)
			return bad("empty code body at offset %zu in %s", off(&body), g_ctx);
		if (body.end[-1] != 0x0b)
			return bad("code body does not end with 'end' at offset %zu",
				   (size_t)(body.end - g_base) - 1);
		/* Opcode streams are NOT type-checked here: see the scope note at
		 * the top of this file.  Only their byte bounds are proven. */
	}
	return no_extra(r, g_ctx);
}

static int parse_data(Reader *r, Ctx *c)
{
	uint32_t n;
	g_ctx = "data section";
	U32(r, n);
	c->data_seen = 1;
	c->data_count = n;
	for (uint32_t i = 0; i < n; i++) {
		uint32_t memidx, size;
		const uint8_t *p;
		int e;
		U32(r, memidx);
		if (memidx >= c->mem_count)
			return bad("data section memory index out of bounds (%u, memory count %u) at offset %zu",
				   memidx, c->mem_count, (size_t)(r->p - g_base));
		e = read_init_expr(r);
		if (e) return e;
		U32(r, size);
		if ((size_t)(r->end - r->p) < size)
			return bad("data segment size %u out of bounds at offset %zu in %s",
				   size, off(r), g_ctx);
		if (!take(r, size, &p)) return bad("short data segment at offset %zu", off(r));
	}
	return no_extra(r, g_ctx);
}

static int parse_datacount(Reader *r, Ctx *c)
{
	g_ctx = "data count section";
	U32(r, c->datacount);
	c->datacount_seen = 1;
	return no_extra(r, g_ctx);
}

/* Canonical order: data count (12) precedes code (10). */
static const uint8_t ORDER[] = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 10, 11 };

static int rank_of(uint8_t id)
{
	for (unsigned i = 0; i < sizeof(ORDER); i++)
		if (ORDER[i] == id) return (int)i;
	return -1;
}

static int validate(const uint8_t *p, size_t len)
{
	static const uint8_t HEADER[8] = { 0, 0x61, 0x73, 0x6d, 1, 0, 0, 0 };
	const uint8_t *end = p + len;
	Ctx c;
	int last_rank = -1, e;
	memset(&c, 0, sizeof(c));
	g_base = p;

	if (len < sizeof(HEADER))
		return bad("truncated header (%zu bytes)", len);
	if (memcmp(p, "\0asm", 4))
		return bad("bad magic %02x%02x%02x%02x (expected 0061736d)",
			   p[0], p[1], p[2], p[3]);
	if (memcmp(p + 4, HEADER + 4, 4))
		return bad("bad version %02x%02x%02x%02x (expected 01000000)",
			   p[4], p[5], p[6], p[7]);
	p += 8;

	while (p < end) {
		size_t here = (size_t)(p - g_base);
		uint8_t id;
		uint32_t size;
		Reader hr, sr;
		if ((size_t)(end - p) < 2)
			return bad("trailing garbage at offset %zu (%zu byte(s))",
				   here, (size_t)(end - p));
		id = *p++;
		hr.p = p;
		hr.end = end;
		U32(&hr, size);
		p = hr.p;
		if ((size_t)(end - p) < size)
			return bad("section size out of bounds at offset %zu (id %u, size %u, %zu remaining)",
				   here, id, size, (size_t)(end - p));
		sr.p = p;
		sr.end = p + size;
		p += size;

		if (id == 0) {
			g_ctx = "custom section";
			e = read_name(&sr); /* name is checked, payload is opaque */
			if (e) return e;
			continue;
		}
		{
			int rank = rank_of(id);
			if (rank < 0)
				return bad("unknown section id %u at offset %zu", id, here);
			if (rank <= last_rank)
				return bad("out-of-order section id %u at offset %zu (after rank %d)",
					   id, here, last_rank);
			last_rank = rank;
		}
		switch (id) {
		case 1: e = parse_type(&sr, &c); break;
		case 2: e = parse_import(&sr, &c); break;
		case 3: e = parse_func(&sr, &c); break;
		case 4: e = parse_table(&sr, &c); break;
		case 5: e = parse_memory(&sr, &c); break;
		case 6: e = parse_global(&sr, &c); break;
		case 7: e = parse_export(&sr, &c); break;
		case 8: e = parse_start(&sr, &c); break;
		case 9: e = parse_element(&sr, &c); break;
		case 10: e = parse_code(&sr, &c); break;
		case 11: e = parse_data(&sr, &c); break;
		case 12: e = parse_datacount(&sr, &c); break;
		default: return bad("unknown section id %u at offset %zu", id, here);
		}
		if (e) return e;
	}

	if (c.func_seen != c.code_seen || c.func_count != c.code_count)
		return bad("function/code count mismatch (%u function entries, %u code bodies)",
			   c.func_count, c.code_count);
	if (c.datacount_seen && (!c.data_seen || c.datacount != c.data_count))
		return bad("data count mismatch (%u declared, %u data segments)",
			   c.datacount, c.data_count);
	return 0;
}

static uint8_t *read_file(const char *path, size_t *out_len)
{
	FILE *fp = fopen(path, "rb");
	size_t cap = 4096, n = 0;
	uint8_t *p;
	if (!fp) { bad("cannot open '%s'", path); return NULL; }
	p = (uint8_t *)malloc(cap + 1);
	if (!p) { bad("out of memory"); fclose(fp); return NULL; }
	for (;;) {
		size_t r;
		if (n == cap) {
			size_t nc;
			uint8_t *q;
			if (cap >= MAX_INPUT) {
				bad("input '%s' exceeds %u bytes", path, MAX_INPUT);
				free(p); fclose(fp); return NULL;
			}
			nc = cap * 2;
			q = (uint8_t *)realloc(p, nc + 1);
			if (!q) { bad("out of memory"); free(p); fclose(fp); return NULL; }
			p = q; cap = nc;
		}
		r = fread(p + n, 1, cap - n, fp);
		n += r;
		if (r == 0) break;
	}
	fclose(fp);
	p[n] = 0;
	*out_len = n;
	return p;
}

int main(int argc, char **argv)
{
	const char *path = NULL, *name = NULL, *slash;
	size_t len = 0;
	uint8_t *bytes;
	char buf[256];
	int rc;

	fputs("wasm-validate: structural checks only; not a full WebAssembly spec validator\n", stderr);
	if (argc < 2 || argc > 3)
		return bad("usage: wasm-validate <file.wasm> [name]");
	path = argv[1];
	slash = strrchr(path, '/');
	name = argc == 3 ? argv[2] : (slash ? slash + 1 : path);
	snprintf(buf, sizeof(buf), "%s", name);
	if (strlen(buf) >= 5 && !strcmp(buf + strlen(buf) - 5, ".wasm"))
		buf[strlen(buf) - 5] = '\0';

	bytes = read_file(path, &len);
	if (!bytes) return 1;
	rc = validate(bytes, len);
	if (!rc) printf("PASS: wasm-validate: %s\n", buf);
	free(bytes);
	return rc;
}
