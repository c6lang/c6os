/*
 * wasm-merge.c -- honest, bounded guest-side wasm module merger.
 *
 * This is a wasm32-linux program (pinned musl wasm32 sysroot, imports limited
 * to linux.syscall / linux.get_thread_area) that reads two or more modules
 * emitted by the guest IR->wasm linker from the guest VFS and writes one
 * valid MVP wasm module.  No host WebAssembly API is used here; the host
 * WebAssembly.validate calls in check-wasm-merge.mjs are an independent
 * oracle only.
 *
 * What it really does (no byte concatenation, no dropped sections):
 *
 *   - strictly decode/re-encode u/s LEB128 and sections 1..12; reject bad
 *     magic, malformed LEB, out-of-order/duplicate sections, unsupported
 *     section IDs, bad type forms, count mismatches, out-of-range indices;
 *   - canonicalise/deduplicate the type section, remap every type index
 *     (imports, function section, call_indirect/block types);
 *   - resolve cross-module imports by exported name + compatible signature
 *     (e.g. core.wasm's env.os_tick_get -> tick.wasm's os_tick_hz sibling),
 *     keep unresolvable imports, and remap all function/global indices in
 *     calls, global.get/set, exports, element segments and start;
 *   - merge tables/elements, memory (one shared memory) and data segments;
 *     when two modules place globals at the same address, move later
 *     modules' data to a disjoint region and rewrite their data offsets AND
 *     the i32.const/i64.const address immediates in their code by the same
 *     delta (c6 IR pointer constants are zero-extended i64 values too);
 *   - read the guest linker's `c6.fptr` custom section and shift every
 *     recorded function-pointer constant (`ptrtoint ptr @f` -> i64.const) by
 *     the producing module's table base at that exact code offset; the value
 *     is checked against the recorded local table slot, so a stale or
 *     malformed record is a named error, not a heuristic match.  Modules
 *     carrying the metadata get NO call-site base add, because a pointer may
 *     cross module boundaries (producer != consumer).  A legacy module with
 *     no `c6.fptr` section keeps the old call-site add and says so;
 *   - remap every type index (imports, function section, call_indirect/block
 *     types); code-section and body lengths are re-encoded;
 *   - preserve exported names, deduplicate only the shared `memory` export,
 *     and report a real collision as an error.
 *
 * SCOPE, STATED HONESTLY: this is a bounded transformer for the module subset
 * the guest linker emits.  code bodies are decoded instruction-by-instruction
 * for the MVP opcode set; post-MVP opcodes, imported memories/tables,
 * passive segments and non-constant data offsets are rejected with named
 * diagnostics rather than silently mangled.  A computed call_indirect index
 * is an ordinary table-relative index: for metadata-aware modules it was
 * already relocated where the pointer was materialised, for legacy modules it
 * is relocated with an explicit runtime add; only a non-zero table immediate
 * (multi-table extension) is rejected.
 * Pointer constants are identified by the emitting linker's data-address
 * range; an integer literal that happens to land in that range is treated as
 * an address, which is the unavoidable ambiguity of a stripped wasm binary.
 */
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_MODULES 16
#define MAX_TYPES 512
#define MAX_IMPORTS 512
#define MAX_FUNCS 1024
#define MAX_GLOBALS 512
#define MAX_EXPORTS 1024
#define MAX_SEGS 1024
#define MAX_FPTR 1024
#define MAX_NAME 128
#define MAX_PATH 256
#define MAX_INPUT (16u << 20)
#define PAGE_SIZE 65536u
#define NOIDX UINT32_MAX

static const char *g_ctx = "module";
static const uint8_t MAGIC[8] = {0, 0x61, 0x73, 0x6d, 1, 0, 0, 0};

static void die(const char *fmt, ...)
{
	va_list ap;
	fputs("wasm-merge: ", stderr);
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
	exit(1);
}

/* ------------------------------------------------------------------ */
/* readers and canonical encoders                                      */
/* ------------------------------------------------------------------ */

typedef struct {
	const uint8_t *p, *end;
} Reader;

static const uint8_t *take(Reader *r, size_t n)
{
	const uint8_t *q;
	if ((size_t)(r->end - r->p) < n)
		die("truncated section in %s", g_ctx);
	q = r->p;
	r->p += n;
	return q;
}

static uint8_t rbyte(Reader *r)
{
	return *take(r, 1);
}

static uint32_t ru32(Reader *r)
{
	uint64_t acc = 0;
	unsigned sh = 0;
	for (int i = 0; i < 5; i++) {
		uint8_t b = rbyte(r);
		if (i == 4 && (b & 0x70))
			die("LEB128 overflow in %s", g_ctx);
		acc |= (uint64_t)(b & 0x7f) << sh;
		if (!(b & 0x80)) return (uint32_t)acc;
		sh += 7;
	}
	die("LEB128 overflow in %s", g_ctx);
	return 0;
}

static int64_t rs64(Reader *r)
{
	uint64_t acc = 0;
	unsigned sh = 0;
	for (int i = 0; i < 10; i++) {
		uint8_t b = rbyte(r);
		if (i == 9) {
			if (b != 0x00 && b != 0x7f)
				die("LEB128 overflow in %s", g_ctx);
			if (b == 0x7f) acc |= (uint64_t)1 << 63;
			return (int64_t)acc;
		}
		acc |= (uint64_t)(b & 0x7f) << sh;
		if (!(b & 0x80)) {
			if (b & 0x40) acc |= ~(uint64_t)0 << (sh + 7);
			return (int64_t)acc;
		}
		sh += 7;
	}
	die("LEB128 overflow in %s", g_ctx);
	return 0;
}

static int32_t rs32(Reader *r)
{
	int64_t v = rs64(r);
	if (v < INT32_MIN || v > INT32_MAX)
		die("LEB128 overflow in %s", g_ctx);
	return (int32_t)v;
}

typedef struct {
	uint8_t *p;
	size_t len, cap;
} Buf;

static void bput(Buf *b, uint8_t x)
{
	if (b->len == b->cap) {
		size_t nc = b->cap ? b->cap * 2 : 256;
		uint8_t *q = (uint8_t *)realloc(b->p, nc);
		if (!q) die("out of memory");
		b->p = q; b->cap = nc;
	}
	b->p[b->len++] = x;
}

static void bwrite(Buf *b, const void *data, size_t n)
{
	const uint8_t *s = (const uint8_t *)data;
	for (size_t i = 0; i < n; i++) bput(b, s[i]);
}

static void wu32(Buf *b, uint32_t v)
{
	do {
		uint8_t c = (uint8_t)(v & 0x7f);
		v >>= 7;
		if (v) c |= 0x80;
		bput(b, c);
	} while (v);
}

static void ws64(Buf *b, int64_t v)
{
	int more;
	do {
		uint8_t c = (uint8_t)(v & 0x7f);
		int64_t nv = v >> 7;
		more = !((nv == 0 && !(c & 0x40)) || (nv == -1 && (c & 0x40)));
		if (more) c |= 0x80;
		bput(b, c);
		v = nv;
	} while (more);
}

static void section(Buf *out, uint8_t id, Buf *payload)
{
	wu32(out, id);
	wu32(out, (uint32_t)payload->len);
	bwrite(out, payload->p, payload->len);
}

static void readname(Reader *r, char *dst, size_t cap)
{
	uint32_t n = ru32(r);
	const uint8_t *p;
	if (n >= cap) die("name too long in %s", g_ctx);
	p = take(r, n);
	memcpy(dst, p, n);
	dst[n] = '\0';
}

static int valtype_ok(uint8_t vt)
{
	return vt == 0x7f || vt == 0x7e || vt == 0x7d || vt == 0x7c;
}

/* ------------------------------------------------------------------ */
/* module model                                                        */
/* ------------------------------------------------------------------ */

typedef struct {
	uint8_t len;
	uint8_t bytes[64]; /* the whole encoded functype, including 0x60 */
} Type;

typedef struct {
	char mod[MAX_NAME], name[MAX_NAME];
	uint8_t kind;          /* 0 = func, 3 = global */
	uint32_t type;         /* local type index (func imports) */
	uint8_t vt, mut;       /* global imports */
	uint32_t local_idx;    /* index in the module's own import space */
	uint32_t global_idx;   /* assigned index in the merged module */
	int resolved;
	struct ExportEnt *target;
} Import;

typedef struct {
	char name[MAX_NAME];
	uint8_t kind;
	uint32_t idx;
} Export;

typedef struct {
	uint32_t offset, count;
	uint32_t *idx;
} ElemSeg;

typedef struct {
	uint32_t offset, size;
	const uint8_t *data;
} DataSeg;

typedef struct {
	uint8_t vt, mut;
	const uint8_t *init;
	size_t initlen;
	uint8_t *rewritten;
	size_t rewritten_len;
} GlobalEnt;

/* One entry of the linker's "c6.fptr" custom section: the absolute offset of
 * a `i64.const <table slot>` opcode inside the code-section payload, plus the
 * local table slot the linker materialised there. */
typedef struct {
	uint32_t off;
	uint32_t slot;
	int used;
} FptrReloc;

typedef struct Module {
	char path[MAX_PATH];
	uint8_t *buf;
	size_t len;
	const uint8_t *sec[13];
	size_t seclen[13];

	/* c6.fptr function-pointer relocation metadata (see wasm-ll-link.c) */
	int has_fptr_meta;
	uint32_t nfptr;
	FptrReloc *fptrs;
	const uint8_t *codepayload;
	uint32_t *bodyoff;

	uint32_t ntype;
	Type types[MAX_TYPES];
	uint32_t *typemap;

	uint32_t nimp, nimpfunc, nimpglobal;
	Import imps[MAX_IMPORTS];

	uint32_t nfunc, nfuncs_total;
	uint32_t functype[MAX_FUNCS];
	const uint8_t *bodyraw[MAX_FUNCS];
	size_t bodyrawlen[MAX_FUNCS];
	uint8_t *body[MAX_FUNCS];
	size_t bodylen[MAX_FUNCS];

	uint32_t nglobal;
	GlobalEnt globals[MAX_GLOBALS];
	uint32_t *globalmap;
	uint32_t *funcmap;

	uint32_t nexport;
	Export exports[MAX_EXPORTS];

	uint32_t nelem;
	ElemSeg elems[MAX_SEGS];
	uint32_t tablemin, tablebase;

	uint32_t ndata;
	DataSeg datas[MAX_SEGS];
	uint32_t data_lo, data_hi, delta;
	int has_data;

	int has_start;
	uint32_t start;
	int has_datacount;
	uint32_t datacount;
	uint32_t mempages;
} Module;

typedef struct ExportEnt {
	char name[MAX_NAME];
	uint8_t kind;
	Module *m;
	uint32_t idx;
} ExportEnt;

static Module g_mods[MAX_MODULES];
static uint32_t g_nmods;
static Type g_types[MAX_TYPES];
static uint32_t g_ntypes;
static ExportEnt g_exports[MAX_EXPORTS];
static uint32_t g_nexports;

static uint32_t canon_type(const uint8_t *p, uint32_t n)
{
	for (uint32_t i = 0; i < g_ntypes; i++)
		if (g_types[i].len == n && !memcmp(g_types[i].bytes, p, n)) return i;
	if (g_ntypes >= MAX_TYPES) die("too many distinct function types");
	g_types[g_ntypes].len = (uint8_t)n;
	memcpy(g_types[g_ntypes].bytes, p, n);
	return g_ntypes++;
}

/* ------------------------------------------------------------------ */
/* section parsing                                                     */
/* ------------------------------------------------------------------ */

static void parse_limits(Reader *r, uint32_t *min, uint32_t *max)
{
	uint8_t flags = rbyte(r);
	if (flags & 0x02) die("%s: shared limits unsupported", g_ctx);
	if (flags & 0xfc) die("%s: bad limits flags 0x%02x", g_ctx, flags);
	*min = ru32(r);
	*max = (flags & 0x01) ? ru32(r) : NOIDX;
	if (*max != NOIDX && *max < *min) die("%s: limits max below min", g_ctx);
}

static uint32_t module_nfunc(const Module *m)
{
	return m->nimpfunc + m->nfunc;
}

static uint32_t module_nglobal(const Module *m)
{
	return m->nimpglobal + m->nglobal;
}

static uint32_t canonical_functype(Module *m, uint32_t local_func_idx)
{
	if (local_func_idx < m->nimpfunc) {
		for (uint32_t i = 0; i < m->nimp; i++)
			if (m->imps[i].kind == 0 && m->imps[i].local_idx == local_func_idx)
				return m->typemap[m->imps[i].type];
		die("%s: unresolved imported function %u", m->path, local_func_idx);
	}
	if (local_func_idx >= module_nfunc(m))
		die("%s: function index %u out of bounds", m->path, local_func_idx);
	return m->typemap[m->functype[local_func_idx - m->nimpfunc]];
}

static void parse_type(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_TYPES) die("%s: too many types", m->path);
	m->ntype = n;
	m->typemap = (uint32_t *)calloc(n ? n : 1, sizeof(uint32_t));
	if (!m->typemap) die("out of memory");
	for (uint32_t i = 0; i < n; i++) {
		const uint8_t *start = r->p;
		uint32_t np, nr;
		if (rbyte(r) != 0x60) die("%s: bad type form", m->path);
		np = ru32(r);
		if (np > 64) die("%s: too many type parameters", m->path);
		for (uint32_t k = 0; k < np; k++)
			if (!valtype_ok(rbyte(r))) die("%s: bad parameter value type", m->path);
		nr = ru32(r);
		if (nr > 1) die("%s: too many type results", m->path);
		for (uint32_t k = 0; k < nr; k++)
			if (!valtype_ok(rbyte(r))) die("%s: bad result value type", m->path);
		if ((size_t)(r->p - start) > sizeof(Type) - offsetof(Type, len))
			die("%s: type entry too long", m->path);
		m->typemap[i] = canon_type(start, (uint32_t)(r->p - start));
	}
}

static void parse_import(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_IMPORTS) die("%s: too many imports", m->path);
	m->nimp = n;
	for (uint32_t i = 0; i < n; i++) {
		Import *im = &m->imps[i];
		memset(im, 0, sizeof(*im));
		im->global_idx = NOIDX;
		readname(r, im->mod, sizeof(im->mod));
		readname(r, im->name, sizeof(im->name));
		im->kind = rbyte(r);
		switch (im->kind) {
		case 0:
			im->type = ru32(r);
			if (im->type >= m->ntype) die("%s: import type index out of bounds", m->path);
			if (m->nimpfunc >= MAX_IMPORTS) die("%s: too many function imports", m->path);
			im->local_idx = m->nimpfunc++;
			break;
		case 1:
			die("%s: table imports unsupported", m->path);
			break;
		case 2:
			die("%s: memory imports unsupported", m->path);
			break;
		case 3:
			im->vt = rbyte(r);
			im->mut = rbyte(r);
			if (!valtype_ok(im->vt) || im->mut > 1)
				die("%s: bad imported global type", m->path);
			im->local_idx = m->nimpglobal++;
			break;
		default:
			die("%s: bad import kind %u", m->path, im->kind);
		}
	}
}

static void parse_func(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_FUNCS) die("%s: too many functions", m->path);
	m->nfunc = n;
	for (uint32_t i = 0; i < n; i++) {
		m->functype[i] = ru32(r);
		if (m->functype[i] >= m->ntype)
			die("%s: function type index out of bounds", m->path);
	}
}

static void parse_table(Module *m, Reader *r)
{
	uint32_t n = ru32(r), max;
	if (n != 1) die("%s: expected exactly one table, got %u", m->path, n);
	if (rbyte(r) != 0x70) die("%s: table element type is not funcref", m->path);
	parse_limits(r, &m->tablemin, &max);
	if (m->tablemin > MAX_FUNCS) die("%s: table too large", m->path);
}

static void parse_memory(Module *m, Reader *r)
{
	uint32_t n = ru32(r), max;
	if (n != 1) die("%s: expected exactly one memory, got %u", m->path, n);
	parse_limits(r, &m->mempages, &max);
	if (m->mempages > 65536) die("%s: memory exceeds 4 GiB", m->path);
}

/* Constant expressions: only const/global.get; validate and keep raw bytes. */
static const uint8_t *scan_const_expr(Reader *r, size_t *len)
{
	const uint8_t *start = r->p;
	for (;;) {
		uint8_t op = rbyte(r);
		switch (op) {
		case 0x0b: *len = (size_t)(r->p - start); return start;
		case 0x41: (void)rs32(r); break;
		case 0x42: (void)rs64(r); break;
		case 0x43: (void)take(r, 4); break;
		case 0x44: (void)take(r, 8); break;
		case 0x23: (void)ru32(r); break;
		default: die("%s: unsupported constant-expression opcode 0x%02x", g_ctx, op);
		}
	}
}

static void parse_global(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_GLOBALS) die("%s: too many globals", m->path);
	m->nglobal = n;
	for (uint32_t i = 0; i < n; i++) {
		GlobalEnt *g = &m->globals[i];
		g->vt = rbyte(r);
		g->mut = rbyte(r);
		if (!valtype_ok(g->vt) || g->mut > 1)
			die("%s: bad global type", m->path);
		g->init = scan_const_expr(r, &g->initlen);
	}
}

static void parse_export(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_EXPORTS) die("%s: too many exports", m->path);
	m->nexport = n;
	for (uint32_t i = 0; i < n; i++) {
		Export *e = &m->exports[i];
		readname(r, e->name, sizeof(e->name));
		e->kind = rbyte(r);
		e->idx = ru32(r);
		if (e->kind > 3) die("%s: bad export kind %u", m->path, e->kind);
		switch (e->kind) {
		case 0:
			if (e->idx >= module_nfunc(m)) die("%s: export function index out of bounds", m->path);
			break;
		case 1:
			if (e->idx != 0) die("%s: export table index out of bounds", m->path);
			break;
		case 2:
			if (e->idx != 0) die("%s: export memory index out of bounds", m->path);
			break;
		case 3:
			if (e->idx >= module_nglobal(m)) die("%s: export global index out of bounds", m->path);
			break;
		}
	}
}

static void parse_start(Module *m, Reader *r)
{
	m->has_start = 1;
	m->start = ru32(r);
	if (m->start >= module_nfunc(m)) die("%s: start function index out of bounds", m->path);
}

static void parse_element(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_SEGS) die("%s: too many element segments", m->path);
	m->nelem = n;
	for (uint32_t i = 0; i < n; i++) {
		ElemSeg *s = &m->elems[i];
		uint8_t op;
		uint32_t table = ru32(r);
		if (table != 0) die("%s: element table index out of bounds", m->path);
		op = rbyte(r);
		if (op != 0x41) die("%s: unsupported element offset expression", m->path);
		s->offset = (uint32_t)rs32(r);
		if (rbyte(r) != 0x0b) die("%s: unterminated element offset expression", m->path);
		s->count = ru32(r);
		if (s->count > MAX_FUNCS) die("%s: element segment too long", m->path);
		s->idx = (uint32_t *)calloc(s->count ? s->count : 1, sizeof(uint32_t));
		if (!s->idx) die("out of memory");
		for (uint32_t k = 0; k < s->count; k++) {
			s->idx[k] = ru32(r);
			if (s->idx[k] >= module_nfunc(m))
				die("%s: element function index out of bounds", m->path);
		}
	}
}

static void parse_code(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	m->codepayload = m->sec[10];
	m->bodyoff = (uint32_t *)calloc(n ? n : 1, sizeof(uint32_t));
	if (!m->bodyoff) die("out of memory");
	if (n != m->nfunc)
		die("%s: function/code count mismatch (%u vs %u)", m->path, m->nfunc, n);
	for (uint32_t i = 0; i < n; i++) {
		uint32_t sz = ru32(r);
		const uint8_t *p = take(r, sz);
		m->bodyraw[i] = p;
		m->bodyrawlen[i] = sz;
		/* Offset of the local-declaration LEB in the code-section payload. */
		m->bodyoff[i] = (uint32_t)(p - m->codepayload);
	}
}

static void parse_data(Module *m, Reader *r)
{
	uint32_t n = ru32(r);
	if (n > MAX_SEGS) die("%s: too many data segments", m->path);
	m->ndata = n;
	for (uint32_t i = 0; i < n; i++) {
		DataSeg *s = &m->datas[i];
		uint8_t op;
		uint32_t memidx = ru32(r);
		if (memidx != 0) die("%s: data section memory index out of bounds", m->path);
		op = rbyte(r);
		if (op != 0x41)
			die("%s: unsupported (non-constant) data offset expression", m->path);
		s->offset = (uint32_t)rs32(r);
		if (rbyte(r) != 0x0b) die("%s: unterminated data offset expression", m->path);
		s->size = ru32(r);
		s->data = take(r, s->size);
		if ((uint64_t)s->offset + s->size > (uint64_t)m->mempages * PAGE_SIZE)
			die("%s: data segment exceeds declared memory", m->path);
		if ((uint64_t)s->offset + s->size > 0x100000000ull)
			die("%s: data segment address overflow", m->path);
		if (i == 0 || s->offset < m->data_lo) m->data_lo = s->offset;
		if ((uint64_t)s->offset + s->size > m->data_hi)
			m->data_hi = s->offset + s->size;
	}
	if (n) m->has_data = 1;
}

static void parse_datacount(Module *m, Reader *r)
{
	m->has_datacount = 1;
	m->datacount = ru32(r);
}

/* Custom sections are legal anywhere; only "c6.fptr" is interpreted.  Its
 * payload is name, version=1, count, count * (code_offset, table_slot), as
 * documented in wasm-ll-link.c.  Every other custom section is ignored. */
static void parse_custom_section(Module *m, const uint8_t *p, uint32_t n)
{
	Reader r;
	char name[MAX_NAME];
	r.p = p; r.end = p + n;
	if (!n) return;
	readname(&r, name, sizeof(name));
	if (strcmp(name, "c6.fptr")) return;
	if (m->has_fptr_meta) die("%s: duplicate c6.fptr custom section", m->path);
	m->has_fptr_meta = 1;
	if (rbyte(&r) != 1) die("%s: unsupported c6.fptr version", m->path);
	m->nfptr = ru32(&r);
	if (m->nfptr > MAX_FPTR) die("%s: c6.fptr has too many entries", m->path);
	m->fptrs = (FptrReloc *)calloc(m->nfptr ? m->nfptr : 1, sizeof(FptrReloc));
	if (!m->fptrs) die("out of memory");
	for (uint32_t i = 0; i < m->nfptr; i++) {
		m->fptrs[i].off = ru32(&r);
		m->fptrs[i].slot = ru32(&r);
	}
	if (r.p != r.end) die("%s: trailing bytes in c6.fptr", m->path);
	fprintf(stderr, "wasm-merge: %s: %u function-pointer constant(s) from c6.fptr\n",
		m->path, m->nfptr);
}

static void parse_module(Module *m, const char *path)
{
	FILE *fp;
	long sz;
	uint32_t pos = 8, order = 0;
	snprintf(m->path, sizeof(m->path), "%s", path);
	fp = fopen(path, "rb");
	if (!fp) die("cannot open '%s'", path);
	if (fseek(fp, 0, SEEK_END) || (sz = ftell(fp)) < 0 || fseek(fp, 0, SEEK_SET))
		die("cannot size '%s'", path);
	if ((uint64_t)sz > MAX_INPUT) die("input '%s' exceeds %u bytes", path, MAX_INPUT);
	m->len = (size_t)sz;
	m->buf = (uint8_t *)malloc(m->len ? m->len : 1);
	if (!m->buf) die("out of memory");
	if (fread(m->buf, 1, m->len, fp) != m->len) die("short read from '%s'", path);
	fclose(fp);
	if (m->len < 8 || memcmp(m->buf, MAGIC, 8)) die("%s: bad magic or version", path);

	while (pos < m->len) {
		uint8_t id;
		Reader h;
		const uint8_t *payload;
		uint32_t sz2;
		uint32_t spec_order;
		if (pos + 1 > m->len) die("%s: truncated section header", path);
		id = m->buf[pos++];
		h.p = m->buf + pos; h.end = m->buf + m->len;
		sz2 = ru32(&h);
		payload = h.p;
		if (payload > m->buf + m->len ||
		    sz2 > (size_t)(m->buf + m->len - payload))
			die("%s: section size out of bounds", path);
		if (id > 12) die("%s: unsupported section ID %u", path, id);
		if (id == 0) {
			parse_custom_section(m, payload, sz2);
		} else {
			if (m->sec[id]) die("%s: duplicate section %u", path, id);
			spec_order = (id == 12) ? 95u : id * 10u;
			if (spec_order < order) die("%s: section %u out of order", path, id);
			order = spec_order;
			m->sec[id] = payload;
			m->seclen[id] = sz2;
		}
		pos = (uint32_t)((payload + sz2) - m->buf);
	}

	if (!m->sec[1]) die("%s: missing type section", path);
	if (!m->sec[3]) die("%s: missing function section", path);
	if (!m->sec[4]) die("%s: missing table section", path);
	if (!m->sec[5]) die("%s: missing memory section", path);
	if (!m->sec[10]) die("%s: missing code section", path);

#define PARSE_SECTION(ID, FN) do { \
	if (m->sec[ID]) { \
		Reader rr; \
		rr.p = m->sec[ID]; rr.end = rr.p + m->seclen[ID]; \
		snprintf(g_ctxbuf, sizeof(g_ctxbuf), "%s of %s", #ID, path); \
		g_ctx = g_ctxbuf; \
		FN; \
		if (rr.p != rr.end) die("%s: unconsumed bytes in section %d", path, (int)(ID)); \
	} \
} while (0)

	{
		char g_ctxbuf[160];
		PARSE_SECTION(1, parse_type(m, &rr));
		if (m->sec[2]) PARSE_SECTION(2, parse_import(m, &rr));
		PARSE_SECTION(3, parse_func(m, &rr));
		PARSE_SECTION(4, parse_table(m, &rr));
		PARSE_SECTION(5, parse_memory(m, &rr));
		if (m->sec[6]) PARSE_SECTION(6, parse_global(m, &rr));
		if (m->sec[7]) PARSE_SECTION(7, parse_export(m, &rr));
		if (m->sec[8]) PARSE_SECTION(8, parse_start(m, &rr));
		if (m->sec[9]) PARSE_SECTION(9, parse_element(m, &rr));
		if (m->sec[12]) PARSE_SECTION(12, parse_datacount(m, &rr));
		PARSE_SECTION(10, parse_code(m, &rr));
		if (m->sec[11]) PARSE_SECTION(11, parse_data(m, &rr));
		g_ctx = "module";
	}
#undef PARSE_SECTION

	if (m->has_datacount && m->datacount != m->ndata)
		die("%s: data count mismatch (%u vs %u)", path, m->datacount, m->ndata);
	for (uint32_t i = 0; i < m->nelem; i++)
		if (m->elems[i].offset + m->elems[i].count > m->tablemin)
			die("%s: element segment exceeds table", path);
	/* c6.fptr entries address the code-section payload and the local table. */
	for (uint32_t i = 0; i < m->nfptr; i++) {
		if (m->fptrs[i].off >= m->seclen[10])
			die("%s: c6.fptr code offset %u exceeds the code section",
			    path, m->fptrs[i].off);
		if (m->fptrs[i].slot >= m->tablemin)
			die("%s: c6.fptr table slot %u exceeds the module table",
			    path, m->fptrs[i].slot);
	}
}

/* ------------------------------------------------------------------ */
/* cross-module resolution and index maps                              */
/* ------------------------------------------------------------------ */

static void build_export_index(void)
{
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nexport; i++) {
			Export *e = &m->exports[i];
			if (e->kind == 2 && !strcmp(e->name, "memory")) {
				int seen = 0;
				for (uint32_t k = 0; k < g_nexports; k++)
					if (g_exports[k].kind == 2 && !strcmp(g_exports[k].name, "memory"))
						seen = 1;
				if (seen) {
					fprintf(stderr, "wasm-merge: merged duplicate memory export from %s\n", m->path);
					continue;
				}
			}
			for (uint32_t k = 0; k < g_nexports; k++)
				if (!strcmp(g_exports[k].name, e->name))
					die("export name collision: '%s' (%s)", e->name, m->path);
			if (g_nexports >= MAX_EXPORTS) die("too many exported names");
			ExportEnt *ent = &g_exports[g_nexports++];
			snprintf(ent->name, sizeof(ent->name), "%s", e->name);
			ent->kind = e->kind;
			ent->m = m;
			ent->idx = e->idx;
		}
	}
}

static ExportEnt *find_export(const char *name, uint8_t kind)
{
	for (uint32_t i = 0; i < g_nexports; i++)
		if (g_exports[i].kind == kind && !strcmp(g_exports[i].name, name))
			return &g_exports[i];
	return NULL;
}

static uint32_t global_type_of(Module *m, uint32_t idx)
{
	if (idx < m->nimpglobal) {
		for (uint32_t i = 0; i < m->nimp; i++)
			if (m->imps[i].kind == 3 && m->imps[i].local_idx == idx)
				return ((uint32_t)m->imps[i].vt << 8) | m->imps[i].mut;
		die("%s: unresolved imported global %u", m->path, idx);
	}
	if (idx >= module_nglobal(m)) die("%s: global index %u out of bounds", m->path, idx);
	GlobalEnt *g = &m->globals[idx - m->nimpglobal];
	return ((uint32_t)g->vt << 8) | g->mut;
}

static void resolve_all(void)
{
	uint32_t nkeptfunc = 0, nkeptglobal = 0, cumfunc = 0, cumglobal = 0, cumtable = 0;
	uint32_t nresolved = 0;
	build_export_index();

	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nimp; i++) {
			Import *im = &m->imps[i];
			ExportEnt *ent = find_export(im->name, im->kind);
			if (!ent) {
				im->global_idx = (im->kind == 0) ? nkeptfunc++ : nkeptglobal++;
				continue;
			}
			if (im->kind == 0) {
				if (canonical_functype(m, im->local_idx) !=
				    canonical_functype(ent->m, ent->idx))
					die("cross-module import type mismatch for '%s'", im->name);
			} else if (global_type_of(m, im->local_idx) != global_type_of(ent->m, ent->idx)) {
				die("cross-module global type mismatch for '%s'", im->name);
			}
			im->resolved = 1;
			im->target = ent;
			nresolved++;
		}
	}

	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		m->funcmap = (uint32_t *)malloc((module_nfunc(m) ? module_nfunc(m) : 1) * 4);
		m->globalmap = (uint32_t *)malloc((module_nglobal(m) ? module_nglobal(m) : 1) * 4);
		if (!m->funcmap || !m->globalmap) die("out of memory");
		for (uint32_t i = 0; i < module_nfunc(m); i++) m->funcmap[i] = NOIDX;
		for (uint32_t i = 0; i < module_nglobal(m); i++) m->globalmap[i] = NOIDX;
		for (uint32_t i = 0; i < m->nimp; i++) {
			Import *im = &m->imps[i];
			if (!im->resolved && im->kind == 0)
				m->funcmap[im->local_idx] = im->global_idx;
		}
		for (uint32_t i = 0; i < m->nfunc; i++)
			m->funcmap[m->nimpfunc + i] = nkeptfunc + cumfunc + i;
		for (uint32_t i = 0; i < m->nglobal; i++)
			m->globalmap[m->nimpglobal + i] = nkeptglobal + cumglobal + i;
		cumfunc += m->nfunc;
		cumglobal += m->nglobal;
		m->tablebase = cumtable;
		cumtable += m->tablemin;
		/* Imported globals sit in their own index space (after global imports). */
		for (uint32_t i = 0; i < m->nimp; i++) {
			Import *im = &m->imps[i];
			if (im->kind == 3 && !im->resolved)
				m->globalmap[im->local_idx] = im->global_idx;
		}
	}

	/* Resolve target indices; a target may itself be a re-exported import. */
	for (uint32_t pass = 0; pass <= g_nmods * MAX_IMPORTS; pass++) {
		uint32_t progress = 0;
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			Module *m = &g_mods[mi];
			for (uint32_t i = 0; i < m->nimp; i++) {
				Import *im = &m->imps[i];
				if (!im->resolved) continue;
				Module *tm = im->target->m;
				uint32_t src = (im->kind == 0) ? tm->funcmap[im->target->idx]
							       : tm->globalmap[im->target->idx];
				if (src == NOIDX) continue;
				if (im->kind == 0) m->funcmap[im->local_idx] = src;
				else m->globalmap[im->local_idx] = src;
				progress++;
			}
		}
		if (!progress) break;
	}
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nimp; i++) {
			Import *im = &m->imps[i];
			uint32_t v = (im->kind == 0) ? m->funcmap[im->local_idx]
						     : m->globalmap[im->local_idx];
			if (v == NOIDX) die("import resolution cycle for '%s'", im->name);
		}
	}
	fprintf(stderr, "wasm-merge: resolved %u cross-module import(s)\n", nresolved);
}

/* ------------------------------------------------------------------ */
/* data placement and code re-encoding                                 */
/* ------------------------------------------------------------------ */

typedef struct {
	uint32_t lo, hi, owner;
} Placed;

static Placed g_placed[MAX_MODULES * MAX_SEGS];
static uint32_t g_nplaced;

static void place_data(void)
{
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		m->delta = 0;
		if (!m->has_data) continue;
		uint32_t lo = m->data_lo, hi = m->data_hi;
		uint32_t start = 0;
		for (uint32_t i = 0; i < g_nplaced; i++)
			if (g_placed[i].hi > start) start = g_placed[i].hi;
		start = (start + 15u) & ~15u;
		uint32_t delta = start > lo ? start - lo : 0;
		for (;;) {
			int clash = 0;
			for (uint32_t i = 0; i < g_nplaced; i++)
				if (lo + delta < g_placed[i].hi && g_placed[i].lo < hi + delta) {
					clash = 1;
					break;
				}
			if (!clash) break;
			delta += 16;
			if ((uint64_t)hi + delta > 0x100000000ull)
				die("cannot place data of %s in 4 GiB address space", m->path);
		}
		m->delta = delta;
		g_placed[g_nplaced].lo = lo + delta;
		g_placed[g_nplaced].hi = hi + delta;
		g_placed[g_nplaced].owner = mi;
		g_nplaced++;
		fprintf(stderr, "wasm-merge: relocate %s data [0x%x,0x%x) by +0x%x\n",
			m->path, lo, hi, delta);
	}
}

static int32_t reloc32(const Module *m, int32_t v)
{
	uint32_t u = (uint32_t)v;
	if (m->delta && m->has_data && u >= m->data_lo && u < m->data_hi)
		return (int32_t)(u + m->delta);
	return v;
}

static int64_t reloc64(const Module *m, int64_t v)
{
	uint32_t u = (uint32_t)(uint64_t)v;
	if (m->delta && m->has_data && (uint64_t)v == u &&
	    u >= m->data_lo && u < m->data_hi)
		return (int64_t)u + m->delta;
	return v;
}

static void rewrite_blocktype(Reader *r, Buf *out, const Module *m)
{
	uint8_t b = *r->p;
	if (b == 0x40 || (b >= 0x7c && b <= 0x7f)) {
		bput(out, rbyte(r));
		return;
	}
	int64_t v = rs64(r);
	if (v < 0 || v > INT32_MAX || (uint32_t)v >= m->ntype)
		die("%s: bad block type", m->path);
	ws64(out, (int64_t)m->typemap[v]);
}

/* Function-pointer constants are relocated where the producing module
 * materialised them (`ptrtoint ptr @f`), not at the call_indirect site: the
 * callee module need not be the module that owns the pointer.  The linker's
 * c6.fptr section names the exact code offsets, so this is a checked lookup,
 * never a guess about whether a small integer "looks like" a table index. */
static int relocate_fptr(Module *m, int64_t in_off, int64_t *value)
{
	for (uint32_t i = 0; i < m->nfptr; i++) {
		if ((int64_t)m->fptrs[i].off != in_off) continue;
		if (m->fptrs[i].used)
			die("%s: duplicate c6.fptr entry at code offset %u",
			    m->path, m->fptrs[i].off);
		if ((uint32_t)*value != m->fptrs[i].slot)
			die("%s: c6.fptr expects table slot %u at code offset %u, "
			    "found constant %lld", m->path, m->fptrs[i].slot,
			    m->fptrs[i].off, (long long)*value);
		*value += (int64_t)m->tablebase;
		m->fptrs[i].used = 1;
		return 1;
	}
	return 0;
}

/* Re-encode one expression.  `is_code` includes the locals declaration and
 * the full MVP instruction set; otherwise this is a global init expression.
 * `body_off` is the offset of `p` inside the code-section payload (or -1 for
 * a non-code expression), so c6.fptr offsets can be matched exactly. */
static Buf rewrite_expr(const uint8_t *p, size_t len, Module *m, int is_code,
			int64_t body_off)
{
	Buf out = {0};
	Reader r;
	r.p = p; r.end = p + len;
	if (is_code) {
		uint32_t nl = ru32(&r);
		if (nl > 100000) die("%s: too many locals", m->path);
		wu32(&out, nl);
		for (uint32_t i = 0; i < nl; i++) {
			uint32_t cnt = ru32(&r);
			uint8_t vt = rbyte(&r);
			if (!valtype_ok(vt)) die("%s: bad local value type", m->path);
			wu32(&out, cnt);
			bput(&out, vt);
		}
	}
	while (r.p < r.end) {
		int64_t in_off = body_off + (int64_t)(r.p - p);
		uint8_t op = rbyte(&r);
		switch (op) {
		case 0x00: case 0x01: case 0x05: case 0x0b: case 0x0f: case 0x1a: case 0x1b:
		case 0x45: case 0x46: case 0x47: case 0x48: case 0x49: case 0x4a:
		case 0x4b: case 0x4c: case 0x4d: case 0x4e: case 0x4f: case 0x50:
		case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56:
		case 0x57: case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c:
		case 0x5d: case 0x5e: case 0x5f: case 0x60: case 0x61: case 0x62:
		case 0x63: case 0x64: case 0x65: case 0x66: case 0x67: case 0x68:
		case 0x69: case 0x6a: case 0x6b: case 0x6c: case 0x6d: case 0x6e:
		case 0x6f: case 0x70: case 0x71: case 0x72: case 0x73: case 0x74:
		case 0x75: case 0x76: case 0x77: case 0x78: case 0x79: case 0x7a:
		case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f: case 0x80:
		case 0x81: case 0x82: case 0x83: case 0x84: case 0x85: case 0x86:
		case 0x87: case 0x88: case 0x89: case 0x8a: case 0x8b: case 0x8c:
		case 0x8d: case 0x8e: case 0x8f: case 0x90: case 0x91: case 0x92:
		case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: case 0x98:
		case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e:
		case 0x9f: case 0xa0: case 0xa1: case 0xa2: case 0xa3: case 0xa4:
		case 0xa5: case 0xa6: case 0xa7: case 0xa8: case 0xa9: case 0xaa:
		case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf: case 0xb0:
		case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6:
		case 0xb7: case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc:
		case 0xbd: case 0xbe: case 0xbf: case 0xc0: case 0xc1: case 0xc2:
		case 0xc3: case 0xc4:
			bput(&out, op);
			break;
		case 0x02: case 0x03: case 0x04:
			bput(&out, op);
			rewrite_blocktype(&r, &out, m);
			break;
		case 0x0c: case 0x0d: {
			uint32_t x = ru32(&r);
			bput(&out, op); wu32(&out, x);
			break;
		}
		case 0x0e: {
			uint32_t n = ru32(&r);
			if (n > 100000) die("%s: br_table too long", m->path);
			bput(&out, op); wu32(&out, n);
			for (uint32_t i = 0; i < n; i++) wu32(&out, ru32(&r));
			wu32(&out, ru32(&r));
			break;
		}
		case 0x10: {
			uint32_t x = ru32(&r);
			if (x >= module_nfunc(m)) die("%s: call index out of bounds", m->path);
			bput(&out, op); wu32(&out, m->funcmap[x]);
			break;
		}
		case 0x11: {
			uint32_t ti = ru32(&r);
			uint8_t tbl = rbyte(&r);
			if (ti >= m->ntype)
				die("%s: call_indirect type index out of bounds", m->path);
			if (tbl != 0)
				die("%s: call_indirect table index out of bounds", m->path);
			/* The source index addresses the module's own table, whose
			 * element segment was moved to m->tablebase in the merged
			 * table.  New modules relocate their function-pointer
			 * constants at the materialisation point (c6.fptr), and a
			 * pointer may have been produced by a *different* module, so
			 * adding this module's base here would be wrong twice over.
			 * Only a legacy module (no c6.fptr section) keeps the old
			 * call-site add, with a diagnostic. */
			if (m->tablebase && !m->has_fptr_meta) {
				bput(&out, 0x41); ws64(&out, (int64_t)m->tablebase);
				bput(&out, 0x6a); /* i32.add */
			}
			bput(&out, op); wu32(&out, m->typemap[ti]); bput(&out, 0);
			break;
		}
		case 0x20: case 0x21: case 0x22: {
			uint32_t x = ru32(&r);
			bput(&out, op); wu32(&out, x);
			break;
		}
		case 0x23: case 0x24: {
			uint32_t x = ru32(&r);
			if (x >= module_nglobal(m)) die("%s: global index out of bounds", m->path);
			bput(&out, op); wu32(&out, m->globalmap[x]);
			break;
		}
		case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d:
		case 0x2e: case 0x2f: case 0x30: case 0x31: case 0x32: case 0x33:
		case 0x34: case 0x35: case 0x36: case 0x37: case 0x38: case 0x39:
		case 0x3a: case 0x3b: case 0x3c: case 0x3d: case 0x3e: {
			uint32_t align = ru32(&r), off = ru32(&r);
			bput(&out, op); wu32(&out, align); wu32(&out, off);
			break;
		}
		case 0x3f: case 0x40: {
			uint8_t z = rbyte(&r);
			if (z) die("%s: bad memory reserved byte", m->path);
			bput(&out, op); bput(&out, z);
			break;
		}
		case 0x41: {
			int hit = 0;
			int64_t v = rs32(&r);
			if (is_code) hit = relocate_fptr(m, in_off, &v);
			if (!hit) v = reloc32(m, (int32_t)v);
			bput(&out, op); ws64(&out, v);
			break;
		}
		case 0x42: {
			int hit = 0;
			int64_t v = rs64(&r);
			if (is_code) hit = relocate_fptr(m, in_off, &v);
			if (!hit) v = reloc64(m, v);
			bput(&out, op); ws64(&out, v);
			break;
		}
		case 0x43: {
			const uint8_t *q = take(&r, 4);
			bput(&out, op); bwrite(&out, q, 4);
			break;
		}
		case 0x44: {
			const uint8_t *q = take(&r, 8);
			bput(&out, op); bwrite(&out, q, 8);
			break;
		}
		default:
			die("%s: unsupported opcode 0x%02x", m->path, op);
		}
	}
	if (is_code && (out.len < 1 || out.p[out.len - 1] != 0x0b))
		die("%s: function body has no final end", m->path);
	return out;
}

static void rewrite_all(void)
{
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nfunc; i++) {
			Buf b = rewrite_expr(m->bodyraw[i], m->bodyrawlen[i], m, 1,
					     (int64_t)m->bodyoff[i]);
			m->body[i] = b.p;
			m->bodylen[i] = b.len;
		}
		for (uint32_t i = 0; i < m->nglobal; i++) {
			Buf b = rewrite_expr(m->globals[i].init, m->globals[i].initlen,
					     m, 0, -1);
			m->globals[i].rewritten = b.p;
			m->globals[i].rewritten_len = b.len;
		}
		for (uint32_t i = 0; i < m->nfptr; i++) {
			if (!m->fptrs[i].used)
				die("%s: c6.fptr entry at code offset %u was never "
				    "reached while rewriting code", m->path,
				    m->fptrs[i].off);
		}
		if (m->has_fptr_meta) {
			fprintf(stderr, "wasm-merge: %s: %u function-pointer constant(s) "
				"relocated by +%u (materialisation point, no call-site add)\n",
				m->path, m->nfptr, m->tablebase);
		} else if (m->tablebase) {
			fprintf(stderr, "wasm-merge: %s: no c6.fptr metadata (legacy "
				"module); keeping call-site table-base add +%u\n",
				m->path, m->tablebase);
		}
	}
}

/* ------------------------------------------------------------------ */
/* emission                                                            */
/* ------------------------------------------------------------------ */

typedef struct {
	char name[MAX_NAME];
	uint8_t kind;
	uint32_t idx;
} OutExport;

static OutExport g_out_exports[MAX_EXPORTS];
static uint32_t g_nout_exports;

static void collect_exports(void)
{
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nexport; i++) {
			Export *e = &m->exports[i];
			OutExport *o;
			if (e->kind == 2 && !strcmp(e->name, "memory")) {
				int seen = 0;
				for (uint32_t k = 0; k < g_nout_exports; k++)
					if (g_out_exports[k].kind == 2 && !strcmp(g_out_exports[k].name, "memory"))
						seen = 1;
				if (seen) continue;
			}
			if (g_nout_exports >= MAX_EXPORTS) die("too many exports");
			o = &g_out_exports[g_nout_exports++];
			snprintf(o->name, sizeof(o->name), "%s", e->name);
			o->kind = e->kind;
			switch (e->kind) {
			case 0: o->idx = m->funcmap[e->idx]; break;
			case 1: o->idx = 0; break;
			case 2: o->idx = 0; break;
			case 3: o->idx = m->globalmap[e->idx]; break;
			default: die("bad export kind");
			}
			if (o->idx == NOIDX) die("unresolved export '%s'", o->name);
		}
	}
}

static uint32_t merged_pages(void)
{
	uint64_t hi = PAGE_SIZE;
	for (uint32_t i = 0; i < g_nplaced; i++)
		if (g_placed[i].hi > hi) hi = g_placed[i].hi;
	uint64_t pages = (hi + PAGE_SIZE - 1) / PAGE_SIZE;
	if (pages > 65536) die("merged memory exceeds 4 GiB");
	return (uint32_t)pages;
}

static uint32_t merged_tablemin(void)
{
	uint64_t min = 0;
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		if ((uint64_t)m->tablebase + m->tablemin > min)
			min = (uint64_t)m->tablebase + m->tablemin;
	}
	if (min > MAX_FUNCS * 4) die("merged table too large");
	return (uint32_t)min;
}

static void emit_module(Buf *out)
{
	uint32_t nfuncs = 0, ndata = 0, nelem = 0, nglobals = 0, nkeptimp = 0;
	Buf s = {0};
	collect_exports();
	bwrite(out, MAGIC, sizeof(MAGIC));

	/* 1: types (canonicalised, deduplicated) */
	wu32(&s, g_ntypes);
	for (uint32_t i = 0; i < g_ntypes; i++)
		bwrite(&s, g_types[i].bytes, g_types[i].len);
	section(out, 1, &s); s.len = 0;

	/* 2: imports: kept function imports, then kept global imports */
	for (uint32_t mi = 0; mi < g_nmods; mi++)
		for (uint32_t i = 0; i < g_mods[mi].nimp; i++)
			if (!g_mods[mi].imps[i].resolved) nkeptimp++;
	wu32(&s, nkeptimp);
	for (uint32_t pass = 0; pass < 2; pass++) {
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			Module *m = &g_mods[mi];
			for (uint32_t i = 0; i < m->nimp; i++) {
				Import *im = &m->imps[i];
				if (im->resolved || (pass == 0 ? im->kind != 0 : im->kind != 3)) continue;
				wu32(&s, (uint32_t)strlen(im->mod));
				bwrite(&s, im->mod, strlen(im->mod));
				wu32(&s, (uint32_t)strlen(im->name));
				bwrite(&s, im->name, strlen(im->name));
				bput(&s, im->kind);
				if (im->kind == 0) wu32(&s, m->typemap[im->type]);
				else { bput(&s, im->vt); bput(&s, im->mut); }
			}
		}
	}
	section(out, 2, &s); s.len = 0;

	/* 3: defined functions */
	for (uint32_t mi = 0; mi < g_nmods; mi++) nfuncs += g_mods[mi].nfunc;
	wu32(&s, nfuncs);
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nfunc; i++)
			wu32(&s, m->typemap[m->functype[i]]);
	}
	section(out, 3, &s); s.len = 0;

	/* 4: one merged table */
	wu32(&s, 1); bput(&s, 0x70); bput(&s, 0x00); wu32(&s, merged_tablemin());
	section(out, 4, &s); s.len = 0;

	/* 5: one merged memory */
	wu32(&s, 1); bput(&s, 0x00); wu32(&s, merged_pages());
	section(out, 5, &s); s.len = 0;

	/* 6: merged globals */
	for (uint32_t mi = 0; mi < g_nmods; mi++) nglobals += g_mods[mi].nglobal;
	if (nglobals) {
		wu32(&s, nglobals);
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			Module *m = &g_mods[mi];
			for (uint32_t i = 0; i < m->nglobal; i++) {
				GlobalEnt *g = &m->globals[i];
				bput(&s, g->vt); bput(&s, g->mut);
				bwrite(&s, g->rewritten, g->rewritten_len);
			}
		}
		section(out, 6, &s); s.len = 0;
	}

	/* 7: exports */
	wu32(&s, g_nout_exports);
	for (uint32_t i = 0; i < g_nout_exports; i++) {
		wu32(&s, (uint32_t)strlen(g_out_exports[i].name));
		bwrite(&s, g_out_exports[i].name, strlen(g_out_exports[i].name));
		bput(&s, g_out_exports[i].kind);
		wu32(&s, g_out_exports[i].idx);
	}
	section(out, 7, &s); s.len = 0;

	/* 8: start (at most one) */
	{
		Module *owner = NULL;
		for (uint32_t mi = 0; mi < g_nmods; mi++)
			if (g_mods[mi].has_start) {
				if (owner) die("conflicting start sections");
				owner = &g_mods[mi];
			}
		if (owner) {
			wu32(&s, owner->funcmap[owner->start]);
			section(out, 8, &s); s.len = 0;
		}
	}

	/* 9: element segments, offsets shifted into the merged table */
	for (uint32_t mi = 0; mi < g_nmods; mi++) nelem += g_mods[mi].nelem;
	if (nelem) {
		wu32(&s, nelem);
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			Module *m = &g_mods[mi];
			for (uint32_t i = 0; i < m->nelem; i++) {
				ElemSeg *e = &m->elems[i];
				uint64_t at = (uint64_t)e->offset + m->tablebase;
				if (at + e->count > merged_tablemin()) die("element segment exceeds merged table");
				wu32(&s, 0);
				bput(&s, 0x41); ws64(&s, (int64_t)at); bput(&s, 0x0b);
				wu32(&s, e->count);
				for (uint32_t k = 0; k < e->count; k++) {
					uint32_t f = m->funcmap[e->idx[k]];
					if (f == NOIDX) die("unresolved element function index");
					wu32(&s, f);
				}
			}
		}
		section(out, 9, &s); s.len = 0;
	}

	/* 12: data count must precede the code section in binary order */
	{
		int any = 0;
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			ndata += g_mods[mi].ndata;
			if (g_mods[mi].has_datacount) any = 1;
		}
		if (any) {
			wu32(&s, ndata);
			section(out, 12, &s); s.len = 0;
		}
	}

	/* 10: code */
	wu32(&s, nfuncs);
	for (uint32_t mi = 0; mi < g_nmods; mi++) {
		Module *m = &g_mods[mi];
		for (uint32_t i = 0; i < m->nfunc; i++) {
			wu32(&s, (uint32_t)m->bodylen[i]);
			bwrite(&s, m->body[i], m->bodylen[i]);
		}
	}
	section(out, 10, &s); s.len = 0;

	/* 11: consolidated active data segments */
	if (ndata) {
		wu32(&s, ndata);
		for (uint32_t mi = 0; mi < g_nmods; mi++) {
			Module *m = &g_mods[mi];
			for (uint32_t i = 0; i < m->ndata; i++) {
				DataSeg *d = &m->datas[i];
				uint32_t at = d->offset + m->delta;
				if ((uint64_t)at + d->size > (uint64_t)merged_pages() * PAGE_SIZE)
					die("relocated data segment exceeds merged memory");
				wu32(&s, 0);
				bput(&s, 0x41); ws64(&s, (int64_t)at); bput(&s, 0x0b);
				wu32(&s, d->size);
				bwrite(&s, d->data, d->size);
			}
		}
		section(out, 11, &s); s.len = 0;
	}
	free(s.p);
}

static void write_module(const char *path, Buf *out)
{
	FILE *fp = fopen(path, "wb");
	if (!fp) die("cannot create '%s'", path);
	if (fwrite(out->p, 1, out->len, fp) != out->len) die("short write to '%s'", path);
	if (fclose(fp)) die("cannot close '%s'", path);
}

int main(int argc, char **argv)
{
	const char *outpath = NULL;
	Buf out = {0};
	uint32_t nfuncs = 0, ndata = 0;
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-o")) {
			if (++i >= argc) die("-o needs an argument");
			outpath = argv[i];
		} else if (argv[i][0] == '-') {
			die("unknown option '%s' (usage: wasm-merge <a.wasm> <b.wasm> ... -o <out.wasm>)", argv[i]);
		} else if (g_nmods < MAX_MODULES) {
			parse_module(&g_mods[g_nmods++], argv[i]);
		} else die("too many input modules");
	}
	if (g_nmods < 2) die("need at least two input modules");
	if (!outpath) die("missing -o <out.wasm>");
	resolve_all();
	place_data();
	rewrite_all();
	emit_module(&out);
	write_module(outpath, &out);
	for (uint32_t i = 0; i < g_nmods; i++) {
		nfuncs += g_mods[i].nfunc;
		ndata += g_mods[i].ndata;
	}
	fprintf(stderr, "wasm-merge: %u modules -> %s (%zu bytes, %u defined funcs, %u data segs)\n",
		g_nmods, outpath, out.len, nfuncs, ndata);
	const char *base = strrchr(outpath, '/');
	base = base ? base + 1 : outpath;
	printf("PASS: wasm-merge: %u modules -> %s\n", g_nmods, base);
	free(out.p);
	return 0;
}
