/*
 * wasm-ll-link.c -- guest-side, restricted LLVM IR -> wasm32 writer.
 *
 * This is the first concrete experiment of docs/archive/wasm-guest-linker-feasibility.md
 * section 5: a wasm32-linux program running INSIDE linux-host.mjs (hostExec
 * disabled) that reads a textual .ll from the guest VFS and writes a valid
 * .wasm into the same VFS.  No native clang/wasm-ld/llvm-as is used at run
 * time.  The emitted module has no imports (a subset of the allowed
 * {linux.syscall, linux.get_thread_area}), exports its memory and every
 * defined function, and implements the semantics of the IR it actually read.
 *
 * Supported IR subset (deliberately narrow, everything else is a hard error
 * naming the offending opcode):
 *   module:  target datalayout/triple, `@... = global ...` with i8-array
 *            byte-string / zero / integer initializers, `@... = alias ...`
 *            (fixed offset from another global), `llvm.global_ctors`
 *            (constructors invoked at the start of main), declare lines,
 *            define <i32|i64|void> @name(<i32|i64 params>) { ... }
 *   body:    alloca (scalar/array), load, store (scalar or vector
 *            zeroinitializer), getelementptr (one constant/register index,
 *            local or global base), trunc/zext/sext/inttoptr/ptrtoint,
 *            add/sub/mul/sdiv/udiv/srem/urem/and/or/xor/shl/lshr/ashr (i32
 *            and i64), icmp eq/ne/lt/le/gt/ge with s/u variants, select,
 *            direct call of a function defined in the same module, indirect
 *            call through a register (real c6 emits `call i32 (i32, i32) %fp`),
 *            conditional `br i1 %c, label %T, label %F`, unconditional
 *            forward `br label %X`, labels, ret.
 *   values:  %registers, integer literals (decimal or 0x, up to 64 bits),
 *            global addresses `@name`, zeroinitializer, true/false/null.
 *            Function pointers are represented as wasm table indices:
 *            `ptrtoint ptr @f to i64` materialises the index, and an
 *            indirect call emits `call_indirect` against table 0 with the
 *            type index of the call's signature.  Float types, phi, switch,
 *            appending globals other than llvm.global_ctors and multi-block
 *            loops are rejected explicitly.
 *
 * Pointer width is 32 bits, matching wasm32-linux and the `p:32:32` IR
 * datalayout emitted by guest c6 --target=wasm32-unknown-unknown.  Globals
 * live in the upper half of the single 64 KiB linear memory page, clear of
 * the synthetic stack area used for allocas.
 */
#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <ctype.h>

#define MAX_LINES   16384
#define MAX_FUNCS   64
#define MAX_SYMS    512 /* initial capacity hint; grown per function from the IR */
#define MAX_GLOBALS 128
#define MAX_BRS     1024 /* real c6os syscall bodies have ~370 branches */
#define MAX_LABELS  1024
#define MAX_CTORS   64
#define MAX_DECLS   32
#define MAX_CODE    (1u << 20)
#define MAX_SRC     (8u << 20)
#define STACK_BASE  1024u
#define STACK_LIMIT (60u << 10)
#define MAX_TOK     48
#define GLOBAL_BASE 0x8000u
#define GLOBAL_LIMIT (64u << 10)
#define GLOBAL_BYTES 8192 /* real c6os string pools are ~300 bytes, syscalls ~3 KiB */

enum {
	T_VOID = -1,
	T_I32  = 0,
	T_I64  = 1
};

static int g_lineno;

static void die(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	fprintf(stderr, "wasm-ll-link: ");
	vfprintf(stderr, fmt, ap);
	fprintf(stderr, "\n");
	va_end(ap);
	exit(1);
}

/* Every rejected instruction must be named in the diagnostic. */
static void unsupported(const char *op)
{
	fprintf(stderr, "wasm-ll-link: unsupported instruction '%s' at line %d\n",
		op, g_lineno);
	exit(3);
}

static int kind_from_type(const char *s)
{
	if (!s) return T_VOID;
	while (*s == '[' || *s == '<' || *s == ' ' || *s == '%') s++;
	if (!strncmp(s, "i64", 3)) return T_I64;
	if (!strncmp(s, "i1", 2) || !strncmp(s, "i8", 2) ||
	    !strncmp(s, "i16", 3) || !strncmp(s, "i32", 3) ||
	    !strncmp(s, "ptr", 3)) return T_I32;
	if (!strncmp(s, "void", 4)) return T_VOID;
	return -99; /* f32/f64/vector/aggregate */
}

static int sizeof_type(const char *s)
{
	int k = kind_from_type(s);
	if (k == T_I64) return 8;
	if (k == T_I32) {
		while (*s == '[' || *s == '<' || *s == ' ') s++;
		if (!strncmp(s, "i8,", 3) || !strncmp(s, "i8]", 3) ||
		    !strncmp(s, "i8>", 3) || !strcmp(s, "i8")) return 1;
		if (!strncmp(s, "i16", 3)) return 2;
		return 4;
	}
	return 0;
}

static char *trim(char *s)
{
	char *e;
	while (*s && isspace((unsigned char)*s)) s++;
	e = s + strlen(s);
	while (e > s && isspace((unsigned char)e[-1])) *--e = '\0';
	return s;
}

static int tokenize(char *line, char *tok[], int maxtok)
{
	int n = 0;
	char *p = line;
	while (*p) {
		while (*p && isspace((unsigned char)*p)) p++;
		if (!*p) break;
		if (n >= maxtok) die("too many tokens at line %d", g_lineno);
		tok[n++] = p;
		while (*p && !isspace((unsigned char)*p)) p++;
		if (*p) *p++ = '\0';
	}
	for (int i = 0; i < n; i++) {
		size_t l = strlen(tok[i]);
		while (l && (tok[i][l - 1] == ',' || tok[i][l - 1] == ';')) tok[i][--l] = '\0';
	}
	return n;
}

static const char *find_arg(const char *s)
{
	/* Return the first %register or @global token in a token string. */
	const char *p = s;
	while ((p = strchr(p, '%'))) {
		char c = p[1];
		if (isalnum((unsigned char)c) || c == '_' || c == '.' || c == '@') return p;
		p++;
	}
	p = s;
	while ((p = strchr(p, '@'))) {
		char c = p[1];
		if (isalnum((unsigned char)c) || c == '_' || c == '.' || c == '$') return p;
		p++;
	}
	return NULL;
}

static int parse_int(const char *s, int64_t *out)
{
	char *end = NULL;
	long long v;
	if (!s || !*s) return 0;
	v = strtoll(s, &end, 0);
	if (end == s || *end) return 0;
	*out = (int64_t)v;
	return 1;
}

/* Like parse_int, but tolerate trailing punctuation such as the ')' in
 * `getelementptr inbounds (i8, ptr @g, i64 0)`. */
static int64_t parse_int_prefix(const char *s)
{
	char *end = NULL;
	long long v;
	if (!s || !*s) return 0;
	v = strtoll(s, &end, 0);
	return end == s ? 0 : (int64_t)v;
}

/* ------------------------------------------------------------------ */
/* parsed module                                                       */
/* ------------------------------------------------------------------ */

typedef struct {
	char name[64];
	int kind;
	int local;
	int addr;
	int is_alloca;
	int is_param;
} Sym;

typedef struct {
	int at;      /* body index of the br */
	int ntarg;   /* 1 for `br label`, 2 for `br i1 ... label, label` */
	int targ[2]; /* body indices of its target labels */
} Br;

/* A wasm signature in the type section.  Function types are registered
 * first, then any extra signature needed by an indirect call. */
typedef struct {
	int nparams;
	int pkind[8];
	int retkind;
} Sig;

typedef struct {
	char name[64];
	int prio;
} Ctor;

/* A `declare` becomes a wasm import (intrinsics are handled inline instead). */
typedef struct {
	char name[64];
	int nparams;
	int pkind[8];
	int retkind;
	int type_index;
	int is_intrinsic;
} Decl;

typedef struct {
	char name[64];
	int nparams;
	int pkind[8];
	int retkind;
	int first_line;
	char **body;
	int nbody;
	Sym *syms; /* sized from the function body (wasm_syscall has >3600 values) */
	int symcap;
	int nsyms;
	int nlocals[2];
	int stack_off;
	int stack_local;  /* i32 local holding the frame base at runtime */
	Br brs[MAX_BRS];
	int nbr;
	int labels[MAX_LABELS]; /* sorted body indices of branch targets */
	int nlabels;
	int loop_at[MAX_LABELS];   /* body index of each backward-target label */
	int loop_exit[MAX_LABELS]; /* one past its last latch instruction */
	int nloops;
	int type_index;
	/* scratch locals for an inlined llvm.memset (added to the i32 group) */
	int mem_ptr, mem_val, mem_len;
} Func;

typedef struct {
	char name[64];
	char alias[64]; /* non-empty for `@... = alias ...` */
	int addr;
	int addend;
	int size;
	int nbytes;
	uint8_t bytes[GLOBAL_BYTES];
} Glob;

static char *g_lines[MAX_LINES];
static int g_nlines;
static Func g_funcs[MAX_FUNCS];
static int g_nfuncs;
static Glob g_globals[MAX_GLOBALS];
static int g_nglobals;
static int g_next_global = GLOBAL_BASE;
static Sig g_sigs[MAX_FUNCS * 2];
static int g_nsigs;
static Ctor g_ctors[MAX_CTORS];
static int g_nctors;
static Decl g_decls[MAX_DECLS];
static int g_ndecls;

/* Function-pointer relocation metadata ("c6.fptr" custom section).
 *
 * `ptrtoint ptr @f to i64` materialises `f`'s *local* wasm table slot, which
 * is only meaningful inside this module.  When several modules are merged
 * into one table, each module's element segment moves to its own table base,
 * so every such constant must be shifted by that base.  The merger cannot
 * recover which small integer is a function pointer from a stripped binary,
 * so the linker records it explicitly here:
 *
 *   custom-section payload = name("c6.fptr"), version(1), count(u32 LEB),
 *                            count * (code_off(u32 LEB), table_slot(u32 LEB))
 *
 * `code_off` is the offset of the `i64.const`/`i32.const` opcode byte measured
 * from the first byte of the *code section payload* (which starts with the
 * function-count LEB), i.e. the same coordinate the merger decodes.  Only
 * `ptrtoint ptr @function` constants are listed; data addresses from
 * `ptrtoint ptr getelementptr @global` are not (they are relocated by the
 * merger's data-placement delta instead).  The section is emitted even when
 * empty so a module can be identified as metadata-aware. */
#define MAX_FPTR 1024
typedef struct {
	uint32_t off;    /* offset in the module-wide code Buf, absolute after */
	uint32_t slot;   /* target function's local table slot */
	int func;        /* index in g_funcs of the function that materialises it */
} FptrRec;

static FptrRec g_fptrs[MAX_FPTR];
static int g_nfptrs;
static int g_cur_func = -1;

static int nimports(void)
{
	int n = 0;
	for (int i = 0; i < g_ndecls; i++) n += !g_decls[i].is_intrinsic;
	return n;
}

static Decl *find_decl(const char *name)
{
	for (int i = 0; i < g_ndecls; i++)
		if (!strcmp(g_decls[i].name, name)) return &g_decls[i];
	return NULL;
}

/* Imports skip intrinsic declarations, so their wasm index is not the raw
 * declaration index. */
static int decl_import_index(const Decl *d)
{
	int idx = 0;
	for (int i = 0; i < g_ndecls; i++) {
		if (&g_decls[i] == d) return idx;
		if (!g_decls[i].is_intrinsic) idx++;
	}
	die("declaration not found");
	return -1;
}

static int is_ident_char(char c)
{
	return isalnum((unsigned char)c) || c == '_' || c == '.' || c == '$';
}

static void parse_ident(const char *p, char *out, size_t cap)
{
	size_t n = 0;
	while (*p && is_ident_char(*p) && n + 1 < cap) out[n++] = *p++;
	out[n] = '\0';
}

static Sym *find_sym(Func *f, const char *name)
{
	for (int i = 0; i < f->nsyms; i++)
		if (!strcmp(f->syms[i].name, name)) return &f->syms[i];
	return NULL;
}

static Sym *add_sym(Func *f, const char *name, int kind)
{
	Sym *s;
	if (f->nsyms >= f->symcap) die("too many values in function %s", f->name);
	if (name[0] != '%') die("bad value name '%s' at line %d", name, g_lineno);
	if (find_sym(f, name)) die("duplicate value '%s' at line %d", name, g_lineno);
	s = &f->syms[f->nsyms++];
	memset(s, 0, sizeof(*s));
	snprintf(s->name, sizeof(s->name), "%s", name);
	s->kind = kind;
	s->local = -1;
	return s;
}

static Glob *find_global(const char *name)
{
	for (int i = 0; i < g_nglobals; i++)
		if (!strcmp(g_globals[i].name, name)) return &g_globals[i];
	return NULL;
}

static int find_func(const char *name)
{
	for (int i = 0; i < g_nfuncs; i++)
		if (!strcmp(g_funcs[i].name, name)) return i;
	return -1;
}

static int find_or_add_type(int nparams, const int *pkind, int retkind)
{
	for (int i = 0; i < g_nsigs; i++) {
		Sig *s = &g_sigs[i];
		if (s->nparams != nparams || s->retkind != retkind) continue;
		int same = 1;
		for (int p = 0; p < nparams; p++)
			if (s->pkind[p] != pkind[p]) { same = 0; break; }
		if (same) return i;
	}
	if (g_nsigs >= (int)(sizeof(g_sigs) / sizeof(g_sigs[0]))) die("too wasm signature types");
	Sig *s = &g_sigs[g_nsigs];
	s->nparams = nparams;
	s->retkind = retkind;
	for (int p = 0; p < nparams; p++) s->pkind[p] = pkind[p];
	return g_nsigs++;
}

static Glob *add_global(const char *name, int size, int align)
{
	Glob *g;
	if (g_nglobals >= MAX_GLOBALS) die("too many globals at line %d", g_lineno);
	if (find_global(name)) die("duplicate global '@%s' at line %d", name, g_lineno);
	g = &g_globals[g_nglobals++];
	memset(g, 0, sizeof(*g));
	snprintf(g->name, sizeof(g->name), "%s", name);
	g->size = size;
	if (size) {
		int a = align > 0 ? align : 16;
		int addr;
		if (a & (a - 1)) die("unsupported global alignment %d at line %d", a, g_lineno);
		addr = (g_next_global + a - 1) & ~(a - 1);
		if (addr + size > GLOBAL_LIMIT)
			die("global data exceeds linear memory at line %d", g_lineno);
		g->addr = addr;
		g_next_global = addr + size;
	}
	return g;
}

static void resolve_aliases(void)
{
	for (int i = 0; i < g_nglobals; i++) {
		Glob *g = &g_globals[i];
		Glob *t;
		int add = g->addend;
		if (!g->alias[0]) continue;
		t = find_global(g->alias);
		for (int hops = 0; hops < g_nglobals && t && t->alias[0]; hops++) {
			add += t->addend;
			t = find_global(t->alias);
		}
		if (!t) die("unresolved global alias '@%s'", g->alias);
		g->addr = t->addr + add;
	}
}

/* Parse the signature/target/arguments of a `call` line.  c6 emits direct
 * calls as `call i32 @f(i32 %a, ...)` and indirect calls with an explicit
 * function type: `call i32 (i32, i32) %fp(i32 %a, i32 %b)`. */
typedef struct {
	int retkind;
	int nparams;
	int pkind[8];
	char target[64];
	char args[512];
} CallInfo;

static void parse_call(const char *line, CallInfo *ci)
{
	/* Use the original line: tokenize() strips the argument-separating
	 * commas, which parse_call needs to split the operand list. */
	const char *c = strstr(line, "call ");
	if (!c) die("malformed call at line %d", g_lineno);
	char expr[1024] = {0};
	snprintf(expr, sizeof(expr), "%s", c + strlen("call "));
	char *closeall = strrchr(expr, ')');
	if (closeall) closeall[1] = '\0'; /* drop trailing attributes/flags */
	char *p = expr;
	while (*p == ' ') p++;
	char *q = p;
	while (*q && *q != ' ') q++;
	char rt[32] = {0};
	size_t rl = (size_t)(q - p);
	if (rl >= sizeof(rt)) die("malformed call at line %d", g_lineno);
	memcpy(rt, p, rl);
	ci->retkind = kind_from_type(rt);
	if (ci->retkind != T_I32 && ci->retkind != T_I64 && ci->retkind != T_VOID)
		unsupported("call of unsupported return type");
	p = q;
	while (*p == ' ') p++;
	ci->nparams = 0;
	int havesig = 0;
	if (*p == '(') {
		char *c = strchr(p, ')');
		if (!c) die("malformed call at line %d", g_lineno);
		char sig[256] = {0};
		size_t sl = (size_t)(c - p - 1);
		if (sl >= sizeof(sig)) die("call signature too long at line %d", g_lineno);
		memcpy(sig, p + 1, sl);
		char *save = NULL, *pa = strtok_r(sig, ",", &save);
		while (pa) {
			int k = kind_from_type(trim(pa));
			if (k != T_I32 && k != T_I64) unsupported("call parameter of unsupported type");
			if (ci->nparams >= 8) die("too many call arguments at line %d", g_lineno);
			ci->pkind[ci->nparams++] = k;
			pa = strtok_r(NULL, ",", &save);
		}
		havesig = 1;
		p = c + 1;
		while (*p == ' ') p++;
	}
	char *open = strchr(p, '(');
	if (!open) die("malformed call arguments at line %d", g_lineno);
	size_t tl = (size_t)(open - p);
	while (tl && p[tl - 1] == ' ') tl--;
	if (tl >= sizeof(ci->target)) die("call target too long at line %d", g_lineno);
	memcpy(ci->target, p, tl);
	ci->target[tl] = '\0';
	char *last = strrchr(open, ')');
	if (!last) die("malformed call arguments at line %d", g_lineno);
	size_t al = (size_t)(last - open - 1);
	if (al >= sizeof(ci->args)) die("call arguments too long at line %d", g_lineno);
	memcpy(ci->args, open + 1, al);
	ci->args[al] = '\0';
	if (!havesig) {
		if (ci->target[0] == '@') {
			int fi = find_func(ci->target + 1);
			Decl *d = fi < 0 ? find_decl(ci->target + 1) : NULL;
			if (fi < 0 && !d) {
				fprintf(stderr, "wasm-ll-link: unsupported call target '%s' at line %d\n",
					ci->target + 1, g_lineno);
				exit(3);
			}
			ci->nparams = fi >= 0 ? g_funcs[fi].nparams : d->nparams;
			for (int i = 0; i < ci->nparams; i++)
				ci->pkind[i] = fi >= 0 ? g_funcs[fi].pkind[i] : d->pkind[i];
		} else unsupported("call form");
	}
}

/* ------------------------------------------------------------------ */
/* byte buffer / LEB helpers                                           */
/* ------------------------------------------------------------------ */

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

static void uleb(Buf *b, uint64_t v)
{
	do {
		uint8_t c = (uint8_t)(v & 0x7f);
		v >>= 7;
		if (v) c |= 0x80;
		bput(b, c);
	} while (v);
}

static void sleb(Buf *b, int64_t v)
{
	int more;
	do {
		uint8_t c = (uint8_t)(v & 0x7f);
		v >>= 7;
		more = !((v == 0 && !(c & 0x40)) || (v == -1 && (c & 0x40)));
		if (more) c |= 0x80;
		bput(b, c);
	} while (more);
}

static int uleb_size(uint64_t v)
{
	int n = 1;
	while (v >= 0x80) { v >>= 7; n++; }
	return n;
}

static void op_local(Buf *b, uint8_t op, int idx)
{
	bput(b, op); uleb(b, (uint64_t)idx);
}

static void op_const(Buf *b, int kind, int64_t v)
{
	if (kind == T_I64) { bput(b, 0x42); sleb(b, v); }
	else { bput(b, 0x41); sleb(b, (int32_t)v); }
}

static void op_memarg(Buf *b, int align, int offset)
{
	uleb(b, (uint64_t)align); uleb(b, (uint64_t)offset);
}

static void section(Buf *out, uint8_t id, Buf *payload)
{
	uleb(out, id);
	uleb(out, payload->len);
	bwrite(out, payload->p, payload->len);
}

/* ------------------------------------------------------------------ */
/* static analysis of one function body                                */
/* ------------------------------------------------------------------ */

static int find_label(Func *f, const char *name)
{
	/* IR writes `br label %L1` but declares the block as `L1:`. */
	if (*name == '%') name++;
	for (int i = 0; i < f->nbody; i++) {
		char *p = trim(f->body[i]);
		size_t l = strlen(p);
		if (l && p[l - 1] == ':' && !strncmp(p, name, l - 1) && strlen(name) == l - 1)
			return i;
	}
	return -1;
}

static void add_label(Func *f, int at)
{
	int j;
	for (int i = 0; i < f->nlabels; i++)
		if (f->labels[i] == at) return;
	if (f->nlabels >= MAX_LABELS) die("too many branch labels in %s", f->name);
	j = f->nlabels++;
	while (j > 0 && f->labels[j - 1] > at) {
		f->labels[j] = f->labels[j - 1];
		j--;
	}
	f->labels[j] = at;
}

static int alloca_size(char *tok[], int n)
{
	/* tok[0] = result, tok[1] = '=', tok[2] = alloca */
	if (n < 4) die("malformed alloca at line %d", g_lineno);
	if (tok[3][0] == '[') { /* [N x T] */
		int64_t cnt = 0;
		if (n < 6 || !parse_int(tok[3] + 1, &cnt) || cnt <= 0)
			die("unsupported alloca array form at line %d", g_lineno);
		int es = sizeof_type(tok[5]);
		if (!es) unsupported("alloca array of unsupported type");
		return (int)(cnt * es);
	}
	int es = sizeof_type(tok[3]);
	if (!es) unsupported("alloca of unsupported type");
	/* `alloca i8, i64 33` -> tokens: alloca i8 i64 33 ... */
	for (int i = 4; i < n; i++) {
		int64_t cnt;
		if (parse_int(tok[i], &cnt) && cnt > 0 && cnt < 1 << 20) return (int)(cnt * es);
		if (!strcmp(tok[i], "align")) break;
	}
	return es;
}

static int result_kind(char *tok[], int n, const char *op)
{
	if (!strcmp(op, "alloca") || !strcmp(op, "getelementptr") ||
	    !strcmp(op, "icmp")) return T_I32;
	if (!strcmp(op, "load")) {
		if (n < 4) die("malformed load at line %d", g_lineno);
		int k = kind_from_type(tok[3]);
		if (k != T_I32 && k != T_I64) unsupported("load of unsupported type");
		return k;
	}
	if (!strcmp(op, "trunc") || !strcmp(op, "zext") || !strcmp(op, "sext") ||
	    !strcmp(op, "ptrtoint") || !strcmp(op, "inttoptr")) {
		for (int i = 3; i + 1 < n; i++)
			if (!strcmp(tok[i], "to")) {
				int k = kind_from_type(tok[i + 1]);
				if (k != T_I32 && k != T_I64) unsupported("cast to unsupported type");
				return k;
			}
		die("malformed cast at line %d", g_lineno);
	}
	if (!strcmp(op, "select")) {
		for (int i = 3; i + 1 < n; i++) {
			int k = kind_from_type(tok[i]);
			if (k == T_I32 || k == T_I64) return k;
		}
		unsupported("select of unsupported type");
	}
	if (!strcmp(op, "call")) {
		if (n < 4) die("malformed call at line %d", g_lineno);
		int k = kind_from_type(tok[3]);
		if (k != T_I32 && k != T_I64 && k != T_VOID) unsupported("call of unsupported return type");
		return k;
	}
	/* integer binary operations */
	static const char *bins[] = { "add", "sub", "mul", "sdiv", "udiv", "srem",
		"urem", "and", "or", "xor", "shl", "lshr", "ashr" };
	for (unsigned i = 0; i < sizeof(bins) / sizeof(bins[0]); i++)
		if (!strcmp(op, bins[i])) {
			int k = n > 3 ? kind_from_type(tok[3]) : -99;
			if (k != T_I32 && k != T_I64) unsupported("binary op on unsupported type");
			return k;
		}
	unsupported(op);
	return T_VOID;
}

static void analyze(Func *f, int first_line)
{
	for (int i = 0; i < f->nbody; i++) {
		char *line = trim(f->body[i]);
		g_lineno = first_line + i;
		char *copy = (char *)malloc(strlen(line) + 1);
		if (!copy) die("out of memory");
		strcpy(copy, line);
		char *tok[MAX_TOK];
		int n = tokenize(copy, tok, MAX_TOK);
		if (!n) { free(copy); continue; }
		size_t ll = strlen(tok[0]);
		if (ll && tok[0][ll - 1] == ':') {
			/* label: validated when a br refers to it */
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "ret") || !strcmp(tok[0], "store")) {
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "call")) {
			CallInfo ci;
			parse_call(line, &ci); /* rejects malformed / external calls */
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "br")) {
			int nt = 0, t[2] = {-1, -1};
			if (n >= 3 && !strcmp(tok[1], "label") && tok[2][0] == '%') {
				nt = 1;
				t[0] = find_label(f, tok[2]);
			} else if (n >= 7 && !strcmp(tok[1], "i1") &&
			           !strcmp(tok[3], "label") && !strcmp(tok[5], "label")) {
				nt = 2;
				t[0] = find_label(f, tok[4]);
				t[1] = find_label(f, tok[6]);
			} else unsupported("br (only label and i1 conditional branches are supported)");
			for (int j = 0; j < nt; j++) {
				if (t[j] < 0)
					unsupported("br to an undefined label");
				add_label(f, t[j]);
			}
			if (f->nbr >= MAX_BRS) die("too many branches in %s", f->name);
			f->brs[f->nbr].at = i;
			f->brs[f->nbr].ntarg = nt;
			f->brs[f->nbr].targ[0] = t[0];
			f->brs[f->nbr].targ[1] = t[1];
			f->nbr++;
			free(copy);
			continue;
		}
		if (n > 2 && !strcmp(tok[1], "=")) {
			const char *op = tok[2];
			int k = result_kind(tok, n, op);
			Sym *s = add_sym(f, tok[0], k);
			if (!strcmp(op, "call")) {
				CallInfo ci;
				parse_call(line, &ci);
			}
			if (!strcmp(op, "alloca")) {
				int size = alloca_size(tok, n);
				int addr = (f->stack_off + 15) & ~15u;
				if (addr + (unsigned)size > GLOBAL_BASE)
					die("stack allocation overflow in %s at line %d", f->name, g_lineno);
				f->stack_off = addr + size;
				s->addr = addr;
				s->is_alloca = 1;
			}
			free(copy);
			continue;
		}
		unsupported(tok[0]);
	}
	/* A label with a backward incoming edge is a loop header; its wasm `loop`
	 * ends just after the last latch.  A forward entry into a loop is only
	 * supported when the unconditional br sits immediately before the header
	 * (plain fallthrough), so no wasm branch has to jump *into* a loop. */
	for (int b = 0; b < f->nbr; b++) {
		Br *br = &f->brs[b];
		for (int j = 0; j < br->ntarg; j++) {
			int t = br->targ[j];
			if (t > br->at) continue;
			int li = -1;
			for (int k = 0; k < f->nloops; k++)
				if (f->loop_at[k] == t) li = k;
			if (li < 0) {
				if (f->nloops >= MAX_LABELS) die("too many loops in %s", f->name);
				li = f->nloops++;
				f->loop_at[li] = t;
				f->loop_exit[li] = br->at + 1;
			} else if (br->at + 1 > f->loop_exit[li])
				f->loop_exit[li] = br->at + 1;
		}
	}
	for (int b = 0; b < f->nbr; b++) {
		Br *br = &f->brs[b];
		for (int j = 0; j < br->ntarg; j++) {
			int t = br->targ[j];
			int isloop = 0;
			for (int k = 0; k < f->nloops; k++) isloop |= f->loop_at[k] == t;
			if (t > br->at && isloop &&
			    (br->ntarg != 1 || br->at + 1 != t))
				unsupported("br into loop header (only fallthrough entry supported)");
		}
	}

	/* Does this body call llvm.memset?  It is lowered inline and needs three
	 * i32 scratch locals (inside the i32 declaration group). */
	int needs_memset = 0;
	for (int i = 0; i < f->nbody; i++)
		if (strstr(f->body[i], "@llvm.memset.")) { needs_memset = 1; break; }

	/* Assign wasm local indices: parameters first (implicit), then all i32
	 * registers, then memset scratch slots, then i64 registers -- matching
	 * the declaration groups emitted in gen_function(). */
	int next = f->nparams;
	for (int i = 0; i < f->nsyms; i++) {
		Sym *s = &f->syms[i];
		if (s->is_param || s->kind != T_I32) continue;
		s->local = next++;
		f->nlocals[T_I32]++;
	}
	if (needs_memset) {
		f->mem_ptr = next++;
		f->mem_val = next++;
		f->mem_len = next++;
		f->nlocals[T_I32] += 3;
	}
	/* One extra i32 local holds this frame's base address; see the dynamic
	 * stack prologue in gen_function().  Functions without allocas do not
	 * need it (they never touch the stack pointer). */
	if (f->stack_off > 0) {
		f->stack_local = next++;
		f->nlocals[T_I32]++;
	}
	for (int i = 0; i < f->nsyms; i++) {
		Sym *s = &f->syms[i];
		if (s->is_param || s->kind != T_I64) continue;
		s->local = next++;
		f->nlocals[T_I64]++;
	}
}

/* ------------------------------------------------------------------ */
/* code generation                                                     */
/* ------------------------------------------------------------------ */

static Sym *need_sym(Func *f, const char *tok, int kind)
{
	if (!tok || tok[0] != '%') return NULL;
	Sym *s = find_sym(f, tok);
	if (!s) die("undefined value '%s' in %s at line %d", tok, f->name, g_lineno);
	if (kind != -1 && s->kind != kind)
		unsupported("value of mismatched integer width");
	return s;
}

static int global_addr(const char *tok)
{
	Glob *g;
	if (!tok || tok[0] != '@') die("not a global reference '%s'", tok ? tok : "(null)");
	g = find_global(tok + 1);
	if (!g) die("undefined global '%s' at line %d", tok, g_lineno);
	return g->addr;
}

/* Emit an i32 pointer: either an alloca/GEP register or a global address. */
static void emit_ptr(Func *f, Buf *b, const char *tok)
{
	if (!tok || !*tok) die("missing pointer in %s at line %d", f->name, g_lineno);
	if (tok[0] == '%') {
		Sym *s = need_sym(f, tok, T_I32);
		op_local(b, 0x20, s->local);
		return;
	}
	if (tok[0] == '@') { op_const(b, T_I32, global_addr(tok)); return; }
	unsupported(tok);
}

static void emit_value(Func *f, Buf *b, const char *tok, int kind)
{
	if (!tok || !*tok) die("missing value in %s at line %d", f->name, g_lineno);
	if (tok[0] == '%') {
		Sym *s = need_sym(f, tok, kind);
		op_local(b, 0x20, s->local);
		return;
	}
	if (tok[0] == '@') { op_const(b, kind, global_addr(tok)); return; }
	if (!strcmp(tok, "zeroinitializer") || !strcmp(tok, "null") ||
	    !strcmp(tok, "false")) { op_const(b, kind, 0); return; }
	if (!strcmp(tok, "true")) { op_const(b, kind, 1); return; }
	int64_t v;
	if (parse_int(tok, &v)) { op_const(b, kind, v); return; }
	unsupported(tok);
}

static void emit_zero_store(Buf *b, int addr_local, int size)
{
	/* addr is already on the stack; store `size` zero bytes. */
	while (size >= 8) {
		bput(b, 0x42); sleb(b, 0);
		bput(b, 0x37); op_memarg(b, 3, 0); /* i64.store */
		size -= 8;
		if (size) { op_local(b, 0x20, addr_local); bput(b, 0x41); sleb(b, 8); bput(b, 0x6a); }
	}
	if (size >= 4) {
		bput(b, 0x41); sleb(b, 0);
		bput(b, 0x36); op_memarg(b, 2, 0); /* i32.store */
		size -= 4;
	}
	if (size >= 2) {
		bput(b, 0x41); sleb(b, 0);
		bput(b, 0x3b); op_memarg(b, 1, 0); /* i32.store16 */
		size -= 2;
	}
	if (size) {
		bput(b, 0x41); sleb(b, 0);
		bput(b, 0x3a); op_memarg(b, 0, 0); /* i32.store8 */
	}
}

/* c6 inlines constant addresses as
 * `ptr getelementptr inbounds (i8, ptr @__llvm_d4, i64 128)` in load/store
 * operands.  Fold only that exact form; every other GEP form is rejected by
 * name rather than silently treated as a zero address. */
static void emit_inline_gep(Func *f, Buf *b, char *tok[], int from, int n)
{
	Glob *g = NULL;
	int64_t off = 0;
	int sz = 1;
	for (int i = from; i < n; i++) {
		if (tok[i][0] == '@' && !g) {
			char name[64] = {0};
			parse_ident(tok[i] + 1, name, sizeof(name));
			g = find_global(name);
		}
		if (tok[i][0] == '(') {
			char ty[32] = {0};
			parse_ident(tok[i] + 1, ty, sizeof(ty));
			if (sizeof_type(ty)) sz = sizeof_type(ty);
		}
		if (!strcmp(tok[i], "i64") && i + 1 < n)
			off = parse_int_prefix(tok[i + 1]);
	}
	if (!g) unsupported("inline getelementptr without a global base");
	if (n - from > 12) unsupported("inline getelementptr with multiple indices");
	(void)f;
	op_const(b, T_I32, g->addr + off * sz);
}

/* Emit the pointer operand at token `at`; it is either a %register/@global
 * or one of the constant GEPs handled above. */
static void emit_ptr_tokens(Func *f, Buf *b, char *tok[], int n, int at)
{
	if (at >= n) die("missing pointer operand at line %d", g_lineno);
	if (!strcmp(tok[at], "getelementptr")) {
		emit_inline_gep(f, b, tok, at, n);
		return;
	}
	const char *p = find_arg(tok[at]);
	if (!p) unsupported("pointer operand form");
	emit_ptr(f, b, p);
}

static void emit_store(Func *f, Buf *b, char *tok[], int n)
{
	if (n < 3) die("malformed store at line %d", g_lineno);
	int pi = -1;
	for (int i = 2; i + 1 < n; i++)
		if (!strcmp(tok[i], "ptr")) { pi = i + 1; break; }
	if (pi < 0) die("store without a pointer at line %d", g_lineno);
	const char *ptr = find_arg(tok[pi]);

	if (tok[1][0] == '<') { /* <N x T> zeroinitializer */
		int64_t cnt = 0;
		int64_t elem = 0;
		int part = 0;
		if (!parse_int(tok[1] + 1, &cnt) || cnt <= 0) unsupported("store of vector type");
		for (int i = 2; i < n && part < 2; i++) {
			if (!strcmp(tok[i], "x")) { part = 1; continue; }
			if (part == 1) { elem = sizeof_type(tok[i]); part = 2; }
		}
		if (!elem || cnt > (1 << 20)) unsupported("store of vector type");
		int val_at = 3;
		while (val_at < n && tok[val_at][0] != 'z' && tok[val_at][0] != '%' &&
		       !isdigit((unsigned char)tok[val_at][0])) val_at++;
		if (val_at >= n || strcmp(tok[val_at], "zeroinitializer"))
			unsupported("store of vector value");
		if (!ptr || ptr[0] != '%') unsupported("vector store to a non-register address");
		Sym *ps = need_sym(f, ptr, T_I32);
		emit_ptr(f, b, ptr);
		emit_zero_store(b, ps->local, (int)(cnt * elem));
		return;
	}
	int kind = kind_from_type(tok[1]);
	if (kind != T_I32 && kind != T_I64) unsupported("store of unsupported type");
	emit_ptr_tokens(f, b, tok, n, pi);
	int vi = 2;
	if (kind == kind_from_type(tok[vi])) vi++; /* optional value type prefix */
	if (vi >= n) die("store without a value at line %d", g_lineno);
	emit_value(f, b, tok[vi], kind);
	if (kind == T_I64) { bput(b, 0x37); op_memarg(b, 3, 0); }
	else if (!strncmp(tok[1], "i8", 2)) { bput(b, 0x3a); op_memarg(b, 0, 0); }
	else if (!strncmp(tok[1], "i16", 3)) { bput(b, 0x3b); op_memarg(b, 1, 0); }
	else { bput(b, 0x36); op_memarg(b, 2, 0); }
}

static void emit_load(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 5) die("malformed load at line %d", g_lineno);
	int pi = -1;
	for (int i = 3; i < n; i++) {
		if (!strcmp(tok[i], "ptr") && i + 1 < n) { pi = i + 1; break; }
	}
	if (pi < 0) die("load without a pointer at line %d", g_lineno);
	emit_ptr_tokens(f, b, tok, n, pi);
	if (dst->kind == T_I64) bput(b, 0x29); /* i64.load */
	else if (!strncmp(tok[3], "i8", 2)) bput(b, 0x2d); /* i32.load8_u */
	else if (!strncmp(tok[3], "i16", 3)) bput(b, 0x2f); /* i32.load16_u */
	else bput(b, 0x28); /* i32.load */
	op_memarg(b, dst->kind == T_I64 ? 3 : (!strncmp(tok[3], "i8", 2) ? 0 :
		(!strncmp(tok[3], "i16", 3) ? 1 : 2)), 0);
	op_local(b, 0x21, dst->local);
}

static void emit_binary(Func *f, Buf *b, char *tok[], int n, const char *op, Sym *dst)
{
	if (n < 5) die("malformed %s at line %d", op, g_lineno);
	/* LLVM binary ops carry their operand type first: `add i64 %a, %b`. */
	int ai = 3;
	int opkind = kind_from_type(tok[3]);
	if (opkind == T_I32 || opkind == T_I64) ai = 4;
	if (ai + 1 >= n) die("malformed %s at line %d", op, g_lineno);
	if (opkind != T_I32 && opkind != T_I64) opkind = dst->kind;
	if (opkind != dst->kind) unsupported("binary op width mismatch");
	emit_value(f, b, tok[ai], opkind);
	emit_value(f, b, tok[ai + 1], opkind);
	int o32 = -1, o64 = -1;
	if (!strcmp(op, "add")) { o32 = 0x6a; o64 = 0x7c; }
	else if (!strcmp(op, "sub")) { o32 = 0x6b; o64 = 0x7d; }
	else if (!strcmp(op, "mul")) { o32 = 0x6c; o64 = 0x7e; }
	else if (!strcmp(op, "sdiv")) { o32 = 0x6d; o64 = 0x7f; }
	else if (!strcmp(op, "udiv")) { o32 = 0x6e; o64 = 0x80; }
	else if (!strcmp(op, "srem")) { o32 = 0x6f; o64 = 0x81; }
	else if (!strcmp(op, "urem")) { o32 = 0x70; o64 = 0x82; }
	else if (!strcmp(op, "and")) { o32 = 0x71; o64 = 0x83; }
	else if (!strcmp(op, "or")) { o32 = 0x72; o64 = 0x84; }
	else if (!strcmp(op, "xor")) { o32 = 0x73; o64 = 0x85; }
	else if (!strcmp(op, "shl")) { o32 = 0x74; o64 = 0x86; }
	else if (!strcmp(op, "ashr")) { o32 = 0x75; o64 = 0x87; }
	else if (!strcmp(op, "lshr")) { o32 = 0x76; o64 = 0x88; }
	else unsupported(op);
	bput(b, dst->kind == T_I64 ? (uint8_t)o64 : (uint8_t)o32);
	op_local(b, 0x21, dst->local);
}

static void emit_cast(Func *f, Buf *b, char *tok[], int n, const char *op, Sym *dst)
{
	const char *src = NULL, *to = NULL;
	for (int i = 3; i < n; i++) {
		if (!strcmp(tok[i], "to") && i + 1 < n) to = tok[i + 1];
		else if (!src && tok[i][0] == '%') src = tok[i];
		else if (!src && (isdigit((unsigned char)tok[i][0]) || tok[i][0] == '-')) src = tok[i];
	}
	if (!src || !to) die("malformed %s at line %d", op, g_lineno);
	int src_kind = kind_from_type(tok[3]);
	emit_value(f, b, src, src_kind);
	if (dst->kind == T_I64 && src_kind == T_I32)
		bput(b, !strcmp(op, "sext") ? 0xac : 0xad);
	else if (dst->kind == T_I32 && src_kind == T_I64)
		bput(b, 0xa7); /* i32.wrap_i64 */
	op_local(b, 0x21, dst->local);
}

/* Function pointers are wasm table indices.  c6 materialises them with
 * `ptrtoint ptr @function to i64`; a data-global pointer is deliberately
 * rejected so the unsupported case keeps its named diagnostic. */
static void emit_ptrtoint(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	const char *src = NULL;
	for (int i = 3; i < n; i++) {
		if (!strcmp(tok[i], "to")) break;
		if (tok[i][0] == '@' || tok[i][0] == '%') { src = tok[i]; break; }
	}
	/* Real c6 emits `ptrtoint ptr getelementptr inbounds (i8, ptr @g, i64 N)
	 * to i64` for a string-pool address.  That is a constant data address,
	 * not a function pointer: fold the GEP into one i64 constant. */
	if (n > 5 && !strcmp(tok[4], "getelementptr")) {
		Glob *g = NULL;
		int64_t off = 0, sz = 1;
		for (int i = 5; i < n; i++) {
			char *at = strchr(tok[i], '@');
			if (at && !g) {
				char name[64] = {0};
				parse_ident(at + 1, name, sizeof(name));
				g = find_global(name);
			}
			char *par = strchr(tok[i], '(');
			if (par && sz == 1) {
				char ty[32] = {0};
				parse_ident(par + 1, ty, sizeof(ty));
				if (sizeof_type(ty)) sz = sizeof_type(ty);
			}
			if (!strcmp(tok[i], "i64") && i + 1 < n)
				off = parse_int_prefix(tok[i + 1]);
		}
		if (!g) unsupported("ptrtoint");
		op_const(b, T_I64, g->addr + off * sz);
		op_local(b, 0x21, dst->local);
		return;
	}
	if (!src) die("malformed ptrtoint at line %d", g_lineno);
	if (src[0] == '@') {
		char name[64] = {0};
		parse_ident(src + 1, name, sizeof(name));
		int fi = find_func(name);
		if (fi < 0) unsupported("ptrtoint");
		/* Remember where this constant lands so the module merger can add
		 * this module's table base at the materialisation point instead of
		 * guessing at the eventual call_indirect site. */
		if (g_cur_func < 0) die("ptrtoint outside a function at line %d", g_lineno);
		if (g_nfptrs >= MAX_FPTR)
			die("too many function-pointer constants (max %d)", MAX_FPTR);
		g_fptrs[g_nfptrs].off = (uint32_t)b->len;
		g_fptrs[g_nfptrs].slot = (uint32_t)fi;
		g_fptrs[g_nfptrs].func = g_cur_func;
		g_nfptrs++;
		op_const(b, T_I64, fi);
	} else {
		Sym *s = need_sym(f, src, T_I32);
		op_local(b, 0x20, s->local);
		bput(b, 0xad); /* i64.extend_i32_u */
	}
	op_local(b, 0x21, dst->local);
}

static void emit_inttoptr(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	const char *src = NULL;
	for (int i = 4; i < n; i++) {
		if (!strcmp(tok[i], "to")) break;
		if (tok[i][0] == '%' || isdigit((unsigned char)tok[i][0]) ||
		    tok[i][0] == '-') { src = tok[i]; break; }
	}
	if (!src) die("malformed inttoptr at line %d", g_lineno);
	int sk = kind_from_type(tok[3]);
	emit_value(f, b, src, sk);
	if (sk == T_I64 && dst->kind == T_I32) bput(b, 0xa7); /* i32.wrap_i64 */
	else if (sk == T_I32 && dst->kind == T_I64) bput(b, 0xad);
	op_local(b, 0x21, dst->local);
}

static void emit_select(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 9) die("malformed select at line %d", g_lineno);
	emit_value(f, b, tok[4], T_I32);   /* condition */
	emit_value(f, b, tok[6], dst->kind); /* true value */
	emit_value(f, b, tok[8], dst->kind); /* false value */
	bput(b, 0x1b); /* select */
	op_local(b, 0x21, dst->local);
}

static void emit_icmp(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 5) die("malformed icmp at line %d", g_lineno);
	const char *cond = tok[3];
	/* `icmp eq i64 %a, 0`: the operand width is the type token, not the
	 * i32 type of the comparison result. */
	int ai = 4;
	int opkind = kind_from_type(tok[4]);
	if (opkind == T_I32 || opkind == T_I64) ai = 5;
	if (ai + 1 >= n) die("malformed icmp at line %d", g_lineno);
	if (opkind != T_I32 && opkind != T_I64) opkind = T_I32;
	emit_value(f, b, tok[ai], opkind);
	emit_value(f, b, tok[ai + 1], opkind);
	int o32 = -1, o64 = -1;
	if (!strcmp(cond, "eq")) { o32 = 0x46; o64 = 0x51; }
	else if (!strcmp(cond, "ne")) { o32 = 0x47; o64 = 0x52; }
	else if (!strcmp(cond, "slt")) { o32 = 0x48; o64 = 0x53; }
	else if (!strcmp(cond, "ult")) { o32 = 0x49; o64 = 0x54; }
	else if (!strcmp(cond, "sgt")) { o32 = 0x4a; o64 = 0x55; }
	else if (!strcmp(cond, "ugt")) { o32 = 0x4b; o64 = 0x56; }
	else if (!strcmp(cond, "sle")) { o32 = 0x4c; o64 = 0x57; }
	else if (!strcmp(cond, "ule")) { o32 = 0x4d; o64 = 0x58; }
	else if (!strcmp(cond, "sge")) { o32 = 0x4e; o64 = 0x59; }
	else if (!strcmp(cond, "uge")) { o32 = 0x4f; o64 = 0x5a; }
	else unsupported("icmp condition");
	bput(b, opkind == T_I64 ? (uint8_t)o64 : (uint8_t)o32);
	op_local(b, 0x21, dst->local);
}

static void emit_gep(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 6) die("malformed getelementptr at line %d", g_lineno);
	const char *base = NULL, *idx = NULL;
	int base_at = -1, idx_at = -1, elem_at = -1;
	for (int i = 2; i < n; i++) {
		if (!strcmp(tok[i], "ptr") && i + 1 < n) {
			base = find_arg(tok[i + 1]);
			base_at = i;
			if (i > 0) elem_at = i - 1; /* skip optional `inbounds` below */
			break;
		}
	}
	if (!base) unsupported("getelementptr form");
	/* `getelementptr inbounds i8, ptr @g, i64 4` has `inbounds` before the
	 * element type; the type always sits immediately before `ptr`. */
	if (elem_at >= 3 && !strcmp(tok[elem_at], "inbounds") && elem_at > 3) elem_at--;
	for (int i = base_at + 2; i < n; i++) {
		if (idx) {
			if (!strcmp(tok[i], "align")) break;
			if (tok[i][0] == '%' || tok[i][0] == '@' ||
			    isdigit((unsigned char)tok[i][0]) || tok[i][0] == '-')
				unsupported("getelementptr with multiple indices");
			continue;
		}
		if (tok[i][0] == '%' || isdigit((unsigned char)tok[i][0]) || tok[i][0] == '-') {
			idx = tok[i];
			idx_at = i;
		}
	}
	if (!idx) unsupported("getelementptr form");
	(void)idx_at;
	int sz = elem_at >= 3 ? sizeof_type(tok[elem_at]) : 0;
	if (!sz) unsupported("getelementptr element type");
	emit_ptr(f, b, base);
	emit_value(f, b, idx, T_I32);
	if (sz != 1) { bput(b, 0x41); sleb(b, sz); bput(b, 0x6c); }
	bput(b, 0x6a); /* i32.add */
	op_local(b, 0x21, dst->local);
}

/* LLVM intrinsic operands are pure values, so the leading type token can be
 * skipped without evaluating it. */
static const char *arg_value(const char *a)
{
	const char *sp = strpbrk(a, " \t");
	return sp ? trim((char *)sp) : a;
}

/* Lower `call void @llvm.memset.p0.i32(ptr %p, i8 %v, i32 %n, i1 ...)` to a
 * real byte-store loop; no host stub and no silently skipped instruction. */
static void emit_memset(Func *f, Buf *b, CallInfo *ci)
{
	char *save = NULL;
	char *dst = strtok_r(ci->args, ",", &save);
	char *val = dst ? strtok_r(NULL, ",", &save) : NULL;
	char *len = val ? strtok_r(NULL, ",", &save) : NULL;
	if (!dst || !val || !len || f->mem_len < 0)
		die("malformed llvm.memset call at line %d", g_lineno);
	emit_ptr(f, b, arg_value(trim(dst)));
	op_local(b, 0x21, f->mem_ptr);
	emit_value(f, b, arg_value(trim(val)), T_I32);
	op_local(b, 0x21, f->mem_val);
	emit_value(f, b, arg_value(trim(len)), T_I32);
	op_local(b, 0x21, f->mem_len);
	/* block $done / loop $again
	 * `br` depths are counted from the innermost enclosing label, and the
	 * `if` below is itself a label: inside it, depth 0 = if, 1 = loop,
	 * 2 = block $done.  Exiting the block therefore needs `br 2`; `br 1`
	 * would jump back to the loop header and spin forever once len hits 0. */
	bput(b, 0x02); bput(b, 0x40);
	bput(b, 0x03); bput(b, 0x40);
	op_local(b, 0x20, f->mem_len);
	bput(b, 0x45); /* i32.eqz */
	bput(b, 0x04); bput(b, 0x40); /* if (void) */
	bput(b, 0x0c); uleb(b, 2); /* br $done */
	bput(b, 0x0b); /* end if */
	op_local(b, 0x20, f->mem_ptr);
	op_local(b, 0x20, f->mem_val);
	bput(b, 0x3a); op_memarg(b, 0, 0); /* i32.store8 */
	op_local(b, 0x20, f->mem_ptr);
	bput(b, 0x41); sleb(b, 1); bput(b, 0x6a); op_local(b, 0x21, f->mem_ptr);
	op_local(b, 0x20, f->mem_len);
	bput(b, 0x41); sleb(b, 1); bput(b, 0x6b); op_local(b, 0x21, f->mem_len);
	bput(b, 0x0c); uleb(b, 0); /* br $again */
	bput(b, 0x0b); /* end loop */
	bput(b, 0x0b); /* end block */
}

static void emit_call(Func *f, Buf *b, const char *line, Sym *dst)
{
	CallInfo ci;
	parse_call(line, &ci);
	if (ci.target[0] == '@' && !strncmp(ci.target + 1, "llvm.", 5)) {
		if (!strncmp(ci.target + 1, "llvm.lifetime.", 14)) {
			/* lifetime markers are allocator hints, not memory writes */
			return;
		}
		if (!strncmp(ci.target + 1, "llvm.memset.", 12)) {
			emit_memset(f, b, &ci);
			return;
		}
		unsupported(ci.target + 1);
	}
	char *save = NULL;
	char *arg = strtok_r(ci.args, ",", &save);
	int ai = 0;
	while (arg) {
		char *a = trim(arg);
		int kk = kind_from_type(a);
		if (kk == T_I32 || kk == T_I64) {
			/* skip one leading type token */
			char *sp = strpbrk(a, " \t");
			if (sp) a = trim(sp);
		}
		if (ai >= ci.nparams) die("too many call arguments at line %d", g_lineno);
		emit_value(f, b, a, ci.pkind[ai]);
		ai++;
		arg = strtok_r(NULL, ",", &save);
	}
	if (ai != ci.nparams) die("missing call arguments at line %d", g_lineno);
	int ti = find_or_add_type(ci.nparams, ci.pkind, ci.retkind);
	if (ci.target[0] == '%') {
		/* call_indirect takes the i32 table index on top of the args. */
		emit_ptr(f, b, ci.target);
		bput(b, 0x11); uleb(b, (uint64_t)ti); uleb(b, 0); /* table 0 */
	} else if (ci.target[0] == '@') {
		int fi = find_func(ci.target + 1);
		Decl *d = fi < 0 ? find_decl(ci.target + 1) : NULL;
		if (fi < 0 && !d) {
			fprintf(stderr, "wasm-ll-link: unsupported call target '%s' at line %d\n",
				ci.target + 1, g_lineno);
			exit(3);
		}
		/* Imported functions occupy indices [0, nimports); defined ones
		 * follow them, so a direct call to a local function is shifted. */
		int idx = d ? decl_import_index(d) : fi + nimports();
		bput(b, 0x10); uleb(b, (uint64_t)idx);
	} else unsupported("call form");
	if (dst) op_local(b, 0x21, dst->local);
}

static Br *br_at(Func *f, int at)
{
	for (int i = 0; i < f->nbr; i++)
		if (f->brs[i].at == at) return &f->brs[i];
	return NULL;
}

/* One wasm control structure per branch target: a `block` for a forward-only
 * label, a `loop` for a label with backward incoming edges.  Blocks are
 * opened outermost-first before the body; loops open at their header so a
 * backward br restarts at the header, not at the function prologue. */
typedef struct { int label, exit, is_loop; } Ctrl;

static int loop_exit_at(Func *f, int at)
{
	for (int k = 0; k < f->nloops; k++)
		if (f->loop_at[k] == at) return f->loop_exit[k];
	return -1;
}

static int ctrl_depth(Ctrl *stack, int sp, int target, int want_loop)
{
	for (int i = sp - 1; i >= 0; i--)
		if (stack[i].label == target && stack[i].is_loop == want_loop)
			return sp - 1 - i;
	return -1;
}

/* Which loop (header body index) contains a forward label?  A label inside a
 * loop must get its block *inside* that loop: opening it in the prologue would
 * put the block outside the loop, so a branch to its end would skip the whole
 * loop body instead of landing at the label. */
static int enclosing_loop(Func *f, int at)
{
	int h = -1;
	for (int k = 0; k < f->nloops; k++)
		if (f->loop_at[k] < at && at < f->loop_exit[k] &&
		    (h < 0 || f->loop_at[k] > h)) h = f->loop_at[k];
	return h;
}

/* Restore the shared stack pointer to this frame's base before leaving.  Any
 * return value is already on the operand stack and stays there: the store
 * only consumes the address and value pushed on top of it. */
static void emit_stack_restore(Func *f, Buf *b)
{
	if (f->stack_off <= 0) return;
	bput(b, 0x41); sleb(b, 0);              /* address 0 */
	op_local(b, 0x20, f->stack_local);      /* this frame's base */
	bput(b, 0x36); op_memarg(b, 2, 0);      /* memory[0] = base */
}

static void gen_function(Func *f, int first_line, Buf *body)
{
	Buf code = {0};	Ctrl stack[MAX_LABELS + 8];
	int sp = 0;
	int label_loop[MAX_LABELS];
	g_cur_func = (int)(f - g_funcs);
	for (int k = 0; k < f->nlabels; k++)
		label_loop[k] = enclosing_loop(f, f->labels[k]);
	/* llvm.global_ctors: invoke constructors before the exported main body.
	 * wasm has no ELF startup section, so this is the honest equivalent. */
	if (!strcmp(f->name, "main")) {
		for (int c = 0; c < g_nctors; c++) {
			int fi = find_func(g_ctors[c].name);
			if (fi < 0) continue;
			bput(&code, 0x10); uleb(&code, (uint64_t)(fi + nimports()));
		}
	}
	/* Dynamic frame allocation.  memory[0] holds the shared stack pointer, so
	 * frames nest correctly across calls -- including calls that cross module
	 * boundaries after wasm-merge, where a fixed per-function address would
	 * make the two modules' frames overlap.  base = memory[0] ?: STACK_BASE,
	 * and the pointer is advanced by this function's frame size. */
	if (f->stack_off > 0) {
		int frame = (f->stack_off + 15) & ~15;
		bput(&code, 0x41); sleb(&code, STACK_BASE);         /* a = STACK_BASE */
		bput(&code, 0x41); sleb(&code, 0);                  /* address 0 */
		bput(&code, 0x28); op_memarg(&code, 2, 0);          /* b = memory[0] */
		bput(&code, 0x41); sleb(&code, 0);
		bput(&code, 0x28); op_memarg(&code, 2, 0);
		bput(&code, 0x45);                                  /* b == 0 */
		bput(&code, 0x1b);                                  /* select -> sp */
		op_local(&code, 0x21, f->stack_local);              /* base = sp */
		bput(&code, 0x41); sleb(&code, 0);                  /* address 0 */
		op_local(&code, 0x20, f->stack_local);
		bput(&code, 0x41); sleb(&code, frame);
		bput(&code, 0x6a);                                  /* base + frame */
		bput(&code, 0x36); op_memarg(&code, 2, 0);          /* memory[0] = sp */
	}
	for (int i = 0; i < f->nsyms; i++) {
		Sym *s = &f->syms[i];
		if (s->is_alloca) {
			if (f->stack_off > 0) {
				op_local(&code, 0x20, f->stack_local);
				bput(&code, 0x41); sleb(&code, s->addr);
				bput(&code, 0x6a);              /* base + local offset */
			} else {
				bput(&code, 0x41); sleb(&code, s->addr);
			}
			op_local(&code, 0x21, s->local);
		}
	}
	for (int k = f->nlabels - 1; k >= 0; k--) {
		int at = f->labels[k];
		if (loop_exit_at(f, at) >= 0 || label_loop[k] >= 0) continue;
		stack[sp].label = at; stack[sp].exit = at; stack[sp].is_loop = 0;
		sp++;
		bput(&code, 0x02); bput(&code, 0x40); /* empty block */
	}
	for (int i = 0; i < f->nbody; i++) {
		/* Close structures whose region ended before this instruction. */
		while (sp > 0 && stack[sp - 1].exit <= i) {
			bput(&code, 0x0b); /* end */
			sp--;
		}
		int lexit = loop_exit_at(f, i);
		if (lexit >= 0) {
			if (sp >= (int)(sizeof(stack) / sizeof(stack[0])))
				die("control nesting too deep in %s", f->name);
			stack[sp].label = i; stack[sp].exit = lexit; stack[sp].is_loop = 1;
			sp++;
			bput(&code, 0x03); bput(&code, 0x40); /* loop */
			/* Forward labels within this loop are opened here, so their
			 * block ends land inside the loop (see enclosing_loop()). */
			for (int k = f->nlabels - 1; k >= 0; k--) {
				int at = f->labels[k];
				if (label_loop[k] != i || loop_exit_at(f, at) >= 0) continue;
				if (sp >= (int)(sizeof(stack) / sizeof(stack[0])))
					die("control nesting too deep in %s", f->name);
				stack[sp].label = at; stack[sp].exit = at; stack[sp].is_loop = 0;
				sp++;
				bput(&code, 0x02); bput(&code, 0x40);
			}
		}
		char *line = trim(f->body[i]);
		g_lineno = first_line + i;
		char *copy = (char *)malloc(strlen(line) + 1);
		if (!copy) die("out of memory");
		strcpy(copy, line);
		char *tok[MAX_TOK];
		int n = tokenize(copy, tok, MAX_TOK);
		if (!n) { free(copy); continue; }
		size_t ll = strlen(tok[0]);
		if (ll && tok[0][ll - 1] == ':') {
			free(copy);
			continue; /* a label is a wasm control boundary, not an opcode */
		}
		if (!strcmp(tok[0], "ret")) {
			if (n > 1 && strcmp(tok[1], "void")) {
				int k = kind_from_type(tok[1]);
				const char *v = tok[2];
				if (k == kind_from_type(v) && n > 3) v = tok[3];
				emit_value(f, &code, v, f->retkind);
			}
			emit_stack_restore(f, &code);
			bput(&code, 0x0f); /* return */
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "br")) {
			Br *br = br_at(f, i);
			if (!br) unsupported("br");
			int t0 = br->targ[0], t1 = br->targ[1];
			/* Fallthrough into a loop header: the `loop` opens at the next
			 * instruction, so no branch instruction is needed. */
			if (br->ntarg == 1 && t0 == i + 1 && loop_exit_at(f, t0) >= 0) {
				free(copy);
				continue;
			}
			int d0 = ctrl_depth(stack, sp, t0, t0 <= i);
			if (d0 < 0) unsupported("br target label out of scope");
			if (br->ntarg == 2) {
				int d1 = ctrl_depth(stack, sp, t1, t1 <= i);
				if (d1 < 0) unsupported("br target label out of scope");
				emit_value(f, &code, tok[2], T_I32);
				bput(&code, 0x04); bput(&code, 0x40); /* if (void) */
				/* +1: the if arm is itself a wasm block, so depth 0 would
				 * only exit that arm, not the target control structure. */
				bput(&code, 0x0c); uleb(&code, (uint64_t)(d0 + 1));
				bput(&code, 0x05); /* else */
				bput(&code, 0x0c); uleb(&code, (uint64_t)(d1 + 1));
				bput(&code, 0x0b); /* end if */
			} else {
				bput(&code, 0x0c); uleb(&code, (uint64_t)d0);
			}
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "store")) { emit_store(f, &code, tok, n); free(copy); continue; }
		if (!strcmp(tok[0], "call")) { emit_call(f, &code, line, NULL); free(copy); continue; }
		if (n > 2 && !strcmp(tok[1], "=")) {
			Sym *dst = need_sym(f, tok[0], -1);
			const char *op = tok[2];
			if (!strcmp(op, "alloca") || !strcmp(op, "getelementptr")) {
				/* alloca addresses are emitted in the prologue */
				if (!strcmp(op, "getelementptr")) emit_gep(f, &code, tok, n, dst);
			} else if (!strcmp(op, "load")) emit_load(f, &code, tok, n, dst);
			else if (!strcmp(op, "trunc") || !strcmp(op, "zext") || !strcmp(op, "sext"))
				emit_cast(f, &code, tok, n, op, dst);
			else if (!strcmp(op, "ptrtoint")) emit_ptrtoint(f, &code, tok, n, dst);
			else if (!strcmp(op, "inttoptr")) emit_inttoptr(f, &code, tok, n, dst);
			else if (!strcmp(op, "select")) emit_select(f, &code, tok, n, dst);
			else if (!strcmp(op, "icmp")) emit_icmp(f, &code, tok, n, dst);
			else if (!strcmp(op, "call")) emit_call(f, &code, line, dst);
			else emit_binary(f, &code, tok, n, op, dst);
			free(copy);
			continue;
		}
		unsupported(tok[0]);
	}
	while (sp > 0) { bput(&code, 0x0b); sp--; } /* close open control regions */
	emit_stack_restore(f, &code); /* fallthrough exit (no-op after a ret) */
	bput(&code, 0x0b); /* function end */
	if (!strcmp(f->name, "main") && g_nfuncs == 1 && f->retkind != T_I32)
		die("main must return i32");
	if (code.len > MAX_CODE) die("function %s too large", f->name);

	/* function body = size, local declaration groups, code.
	 * Parameters are implicit locals and must not be declared again. */
	Buf locals = {0};
	int ngroups = (f->nlocals[0] > 0) + (f->nlocals[1] > 0);
	uleb(&locals, (uint64_t)ngroups);
	for (int k = 0; k < 2; k++) {
		if (!f->nlocals[k]) continue;
		uleb(&locals, (uint64_t)f->nlocals[k]);
		bput(&locals, k == T_I64 ? 0x7e : 0x7f);
	}
	/* Convert this function's function-pointer records from offsets inside
	 * the instruction stream to offsets relative to the start of the encoded
	 * module code buffer: [body_start][size LEB][locals][code].  emit_module
	 * finally adds the code-section's function-count LEB to make them
	 * absolute code-section-payload offsets. */
	size_t body_len = locals.len + code.len;
	int prefix = uleb_size((uint64_t)body_len);
	size_t body_start = body->len;
	for (int i = 0; i < g_nfptrs; i++)
		if (g_fptrs[i].func == g_cur_func)
			g_fptrs[i].off = (uint32_t)(body_start + (size_t)prefix +
						    locals.len + g_fptrs[i].off);
	uleb(body, body_len);
	bwrite(body, locals.p, locals.len);
	bwrite(body, code.p, code.len);
	g_cur_func = -1;
	free(locals.p);
	free(code.p);
}

/* ------------------------------------------------------------------ */
/* module / IR parsing                                                  */
/* ------------------------------------------------------------------ */

static char *read_file(const char *path, size_t *len)
{
	FILE *fp = fopen(path, "rb");
	if (!fp) die("cannot open '%s'", path);
	size_t cap = 4096, n = 0;
	char *p = (char *)malloc(cap);
	if (!p) die("out of memory");
	for (;;) {
		if (n == cap) {
			if (cap >= MAX_SRC) die("input too large");
			cap *= 2;
			char *q = (char *)realloc(p, cap);
			if (!q) die("out of memory");
			p = q;
		}
		size_t r = fread(p + n, 1, cap - n, fp);
		n += r;
		if (r == 0) break;
	}
	fclose(fp);
	p[n] = '\0';
	*len = n;
	return p;
}

static void split_lines(char *src, size_t len)
{
	char *p = src;
	char *end = src + len;
	while (p < end && g_nlines < MAX_LINES) {
		char *nl = (char *)memchr(p, '\n', (size_t)(end - p));
		if (nl) *nl = '\0';
		char *line = trim(p);
		char *semi = strchr(line, ';');
		if (semi) *semi = '\0'; /* LLVM IR line comments */
		line = trim(line);
		g_lines[g_nlines++] = line;
		if (!nl) break;
		p = nl + 1;
	}
}

/* Decode LLVM's c"..." byte-string literal (\HH hex escapes). */
static void parse_c_bytes(const char *p, uint8_t *out, int *nout, int cap, int line_no)
{
	int n = 0;
	while (*p && *p != '"') {
		if (n >= cap) die("global initializer too long at line %d", line_no);
		if (*p == '\\') {
			p++;
			if (isxdigit((unsigned char)p[0]) && isxdigit((unsigned char)p[1])) {
				char hex[3] = { p[0], p[1], 0 };
				out[n++] = (uint8_t)strtol(hex, NULL, 16);
				p += 2;
			} else if (*p == 'n') { out[n++] = '\n'; p++; }
			else if (*p == 't') { out[n++] = '\t'; p++; }
			else if (*p == 'r') { out[n++] = '\r'; p++; }
			else if (*p == '\\') { out[n++] = '\\'; p++; }
			else if (*p == '"') { out[n++] = '"'; p++; }
			else die("bad escape '\\%c' in global initializer at line %d",
				*p ? *p : '?', line_no);
		} else {
			out[n++] = (uint8_t)*p++;
		}
	}
	*nout = n;
}

/* `@llvm.global_ctors = appending global [N x { i32, ptr, ptr }] [...]`.
 * Collect the constructor names and priorities; they are invoked from main. */
static void parse_ctors(const char *rhs, int line_no)
{
	const char *p = rhs;
	while ((p = strstr(p, "ptr @")) != NULL) {
		p += 5;
		char name[64] = {0};
		parse_ident(p, name, sizeof(name));
		if (!*name || !strcmp(name, "null")) { p += strlen(name); continue; }
		if (g_nctors >= MAX_CTORS) die("too many global constructors at line %d", line_no);
		int prio = 65535;
		const char *q = strstr(rhs, "i32 ");
		if (q) prio = (int)parse_int_prefix(q + 4);
		snprintf(g_ctors[g_nctors].name, sizeof(g_ctors[g_nctors].name), "%s", name);
		g_ctors[g_nctors++].prio = prio;
		p += strlen(name);
	}
}

static void parse_global(char *line, int line_no)
{
	char name[64], rhs[16384], *copy;
	char *tok[MAX_TOK];
	char *eq = strchr(line, '=');
	int n, gi = -1, ai = -1;
	if (!eq) die("malformed global declaration at line %d", line_no);
	parse_ident(line + 1, name, sizeof(name));
	if (!*name) die("malformed global name at line %d", line_no);
	/* Real c6 string pools are multi-kilobyte c"..." literals; truncating
	 * the text here used to split a \HH escape and produce bogus bytes. */
	if (strlen(trim(eq + 1)) >= sizeof(rhs)) unsupported("global initializer too long");
	snprintf(rhs, sizeof(rhs), "%s", trim(eq + 1));
	if (!strcmp(name, "llvm.global_ctors")) {
		parse_ctors(rhs, line_no);
		return;
	}
	copy = (char *)malloc(strlen(rhs) + 1);
	if (!copy) die("out of memory");
	strcpy(copy, rhs);
	n = tokenize(copy, tok, MAX_TOK);
	for (int i = 0; i < n; i++) {
		if (!strcmp(tok[i], "global") && gi < 0) gi = i;
		if (!strcmp(tok[i], "alias") && ai < 0) ai = i;
	}
	if (gi >= 0) {
		int size, align = 16, init_at, ty_is_array;
		Glob *g;
		int64_t cnt = 0, val = 0;
		if (gi > 0 && !strcmp(tok[gi - 1], "appending"))
			unsupported("appending global");
		if (gi + 1 >= n) die("malformed global at line %d", line_no);
		ty_is_array = tok[gi + 1][0] == '[';
		if (ty_is_array) {
			if (gi + 3 >= n || !parse_int(tok[gi + 1] + 1, &cnt) ||
			    cnt <= 0 || cnt > GLOBAL_BYTES)
				unsupported("global array type");
			int es = sizeof_type(tok[gi + 3]);
			if (!es || cnt * es > GLOBAL_BYTES) unsupported("global of unsupported type");
			size = (int)(cnt * es);
		} else if (!strcmp(tok[gi + 1], "i32")) size = 4;
		else if (!strcmp(tok[gi + 1], "i64")) size = 8;
		else unsupported("global of unsupported type");
		for (int i = gi + 2; i + 1 < n; i++)
			if (!strcmp(tok[i], "align")) {
				int64_t a;
				if (parse_int(tok[i + 1], &a) && a > 0 && a <= 4096)
					align = (int)a;
			}
		g = add_global(name, size, align);
		init_at = gi + (ty_is_array ? 4 : 2);
		if (init_at >= n) { free(copy); return; } /* declared, no initializer */
		if (tok[init_at][0] == 'c' && tok[init_at][1] == '"') {
			/* The byte string contains spaces: tokenize() split it, so
			 * re-read the literal from the original declaration text. */
			const char *lit = strstr(rhs, "c\"");
			if (!lit) unsupported("global initializer");
			parse_c_bytes(lit + 2, g->bytes, &g->nbytes, size, line_no);
		}
		else if (!strcmp(tok[init_at], "zeroinitializer"))
			g->nbytes = size; /* bytes are already zero */
		else if (parse_int(tok[init_at], &val)) {
			for (int b = 0; b < size; b++)
				g->bytes[b] = (uint8_t)((uint64_t)val >> (8 * b));
			g->nbytes = size;
		} else unsupported("global initializer");
		free(copy);
		return;
	}
	if (ai >= 0) {
		const char *target = NULL;
		Glob *g;
		for (int i = ai + 1; i < n; i++)
			if (tok[i][0] == '@') { target = tok[i]; break; }
		if (!target) unsupported("global alias");
		g = add_global(name, 0, 1);
		parse_ident(target + 1, g->alias, sizeof(g->alias));
		for (int i = ai + 1; i + 1 < n; i++)
			if (!strcmp(tok[i], "i64")) {
				g->addend = (int)parse_int_prefix(tok[i + 1]);
				break;
			}
		free(copy);
		return;
	}
	unsupported("global declaration form");
}

static void parse_header(Func *f, char *line, int line_no)
{
	char *at = strchr(line, '@');
	char *open = strchr(line, '(');
	if (!at || !open || open < at) die("malformed define at line %d", line_no);
	size_t nl = 0;
	for (char *p = at + 1; is_ident_char(*p) && nl + 1 < sizeof(f->name); p++) f->name[nl++] = *p;
	char *close = strrchr(line, ')');
	if (!close) die("malformed define at line %d", line_no);
	/* strtok_r inserts NULs, so never tokenise the line in place: the
	 * parameter text between '(' and ')' must stay intact for parse_header. */
	char rettmp[512] = {0};
	/* Only the text before '@name(' is the return type; scanning the whole
	 * define would let a parameter type (`i32 %a0`) override a void return. */
	size_t rlen = (size_t)(at - (line + strlen("define")));
	if (rlen >= sizeof(rettmp)) die("define too long at line %d", line_no);
	memcpy(rettmp, line + strlen("define"), rlen);
	int rk = T_VOID;
	char *rsave = NULL;
	char *rtok = strtok_r(rettmp, " \t", &rsave);
	while (rtok) {
		int k = kind_from_type(rtok);
		if (k == T_I32 || k == T_I64 || k == T_VOID) rk = k;
		rtok = strtok_r(NULL, " \t", &rsave);
	}
	f->retkind = rk;
	char params[512] = {0};
	size_t plen = (size_t)(close - open - 1);
	if (plen >= sizeof(params)) die("too many parameters at line %d", line_no);
	memcpy(params, open + 1, plen);
	params[plen] = '\0';
	char *save = NULL;
	char *pa = strtok_r(params, ",", &save);
	while (pa) {
		char *pp = trim(pa);
		if (!strcmp(pp, "...")) unsupported("varargs");
		if (f->nparams >= 8) die("too many parameters in %s", f->name);
		int pk = kind_from_type(pp);
		if (pk != T_I32 && pk != T_I64) unsupported("parameter of unsupported type");
		f->pkind[f->nparams] = pk;
		char *pn = strchr(pp, '%');
		int local = f->nparams++;
		if (pn) {
			Sym *s = &f->syms[f->nsyms++];
			memset(s, 0, sizeof(*s));
			snprintf(s->name, sizeof(s->name), "%s", pn);
			s->kind = pk;
			s->local = local;
			s->is_param = 1;
		}
		pa = strtok_r(NULL, ",", &save);
	}
}

/* `declare i64 @wasm_syscall(i64, ...)` and `declare void @llvm.memset...`.
 * Real c6os IR imports kernel/ABI functions this way; intrinsic declarations
 * stay in the module but are lowered inline at their call sites. */
static void parse_declare(char *line, int line_no)
{
	char *at = strchr(line, '@');
	char *open = strchr(line, '(');
	char *close = strrchr(line, ')');
	Decl d;
	char params[512] = {0};
	char *save = NULL, *pa;
	if (!at || !open || !close || open < at || close < open)
		die("malformed declare at line %d", line_no);
	memset(&d, 0, sizeof(d));
	parse_ident(at + 1, d.name, sizeof(d.name));
	if (!*d.name) die("malformed declare at line %d", line_no);
	d.is_intrinsic = !strncmp(d.name, "llvm.", 5);
	char rt[128] = {0};
	size_t rl = (size_t)(at - line - strlen("declare"));
	if (rl >= sizeof(rt)) die("declare too long at line %d", line_no);
	memcpy(rt, line + strlen("declare"), rl);
	char *rtok = strtok_r(rt, " \t", &save);
	while (rtok) {
		int k = kind_from_type(rtok);
		if (k == T_I32 || k == T_I64 || k == T_VOID) d.retkind = k;
		rtok = strtok_r(NULL, " \t", &save);
	}
	size_t plen = (size_t)(close - open - 1);
	if (plen >= sizeof(params)) die("too many declare parameters at line %d", line_no);
	memcpy(params, open + 1, plen);
	save = NULL;
	pa = strtok_r(params, ",", &save);
	while (pa) {
		int k = kind_from_type(trim(pa));
		if (k != T_I32 && k != T_I64)
			unsupported("declare parameter of unsupported type");
		if (d.nparams >= 8) die("too many declare parameters at line %d", line_no);
		d.pkind[d.nparams++] = k;
		pa = strtok_r(NULL, ",", &save);
	}
	if (find_decl(d.name)) die("duplicate declaration '@%s' at line %d", d.name, line_no);
	if (g_ndecls >= MAX_DECLS) die("too many declarations at line %d", line_no);
	g_decls[g_ndecls++] = d;
}

static void parse_module(void)
{
	for (int i = 0; i < g_nlines; i++) {
		char *line = g_lines[i];
		g_lineno = i + 1;
		if (!*line) continue;
		if (!strncmp(line, "define ", 7)) {
			if (g_nfuncs >= MAX_FUNCS) die("too many functions");
			Func *f = &g_funcs[g_nfuncs++];
			memset(f, 0, sizeof(*f));
			/* Size the value table from this body: a fixed 512-entry
			 * table rejected real wasm_syscall with >3600 values. */
			int cap = MAX_SYMS;
			for (int j = i + 1; j < g_nlines && strcmp(trim(g_lines[j]), "}"); j++)
				cap += strchr(g_lines[j], '%') != NULL;
			f->syms = (Sym *)calloc((size_t)cap, sizeof(Sym));
			if (!f->syms) die("out of memory");
			f->symcap = cap;
			parse_header(f, line, g_lineno);
			int start = i + 1;
			while (i + 1 < g_nlines && strcmp(trim(g_lines[i + 1]), "}")) i++;
			if (i + 1 >= g_nlines) die("unterminated define at line %d", g_lineno);
			f->nbody = i + 1 - start;
			f->body = &g_lines[start];
			f->first_line = start + 1; /* 1-based line of the first body line */
			analyze(f, f->first_line);
			continue;
		}
		if (!strncmp(line, "declare ", 8)) { parse_declare(line, g_lineno); continue; }
		if (!strncmp(line, "target ", 7) ||
		    !strncmp(line, "attributes ", 11) || line[0] == '!' ||
		    line[0] == '}') continue;
		if (line[0] == '@') { parse_global(line, g_lineno); continue; }
		unsupported(line[0] == ';' ? "comment" : line);
	}
	/* Install function signatures first; indirect calls add extra types. */
	for (int i = 0; i < g_nfuncs; i++) {
		Func *f = &g_funcs[i];
		f->type_index = find_or_add_type(f->nparams, f->pkind, f->retkind);
	}
	for (int i = 0; i < g_ndecls; i++) {
		Decl *d = &g_decls[i];
		d->type_index = find_or_add_type(d->nparams, d->pkind, d->retkind);
	}
	for (int c = 0; c < g_nctors; c++)
		for (int j = c + 1; j < g_nctors; j++)
			if (g_ctors[j].prio < g_ctors[c].prio) {
				Ctor t = g_ctors[c]; g_ctors[c] = g_ctors[j]; g_ctors[j] = t;
			}
	resolve_aliases();
}

static void write_module(const char *path, Buf *out)
{
	FILE *fp = fopen(path, "wb");
	if (!fp) die("cannot create '%s'", path);
	if (fwrite(out->p, 1, out->len, fp) != out->len) die("short write to '%s'", path);
	if (fclose(fp)) die("cannot close '%s'", path);
}

static void emit_module(Buf *out)
{
	const uint8_t magic[8] = {0, 0x61, 0x73, 0x6d, 1, 0, 0, 0};
	/* Generate code first: an indirect call may register an extra wasm type. */
	Buf code = {0};
	for (int i = 0; i < g_nfuncs; i++)
		gen_function(&g_funcs[i], g_funcs[i].first_line, &code);
	bwrite(out, magic, sizeof(magic));

	Buf sec = {0};
	/* type section */
	uleb(&sec, (uint64_t)g_nsigs);
	for (int i = 0; i < g_nsigs; i++) {
		Sig *s = &g_sigs[i];
		bput(&sec, 0x60);
		uleb(&sec, (uint64_t)s->nparams);
		for (int p = 0; p < s->nparams; p++) bput(&sec, s->pkind[p] == T_I64 ? 0x7e : 0x7f);
		if (s->retkind == T_VOID) bput(&sec, 0);
		else { bput(&sec, 1); bput(&sec, s->retkind == T_I64 ? 0x7e : 0x7f); }
	}
	section(out, 1, &sec);
	sec.len = 0;

	/* import section: declared (non-intrinsic) functions from real c6os IR */
	int ni = nimports();
	if (ni) {
		uleb(&sec, (uint64_t)ni);
		for (int i = 0; i < g_ndecls; i++) {
			Decl *d = &g_decls[i];
			if (d->is_intrinsic) continue;
			uleb(&sec, 3); bwrite(&sec, "env", 3);
			uleb(&sec, strlen(d->name)); bwrite(&sec, d->name, strlen(d->name));
			bput(&sec, 0x00); /* function */
			uleb(&sec, (uint64_t)d->type_index);
		}
		section(out, 2, &sec);
		sec.len = 0;
	}

	/* function section: one entry per defined function, by its type index */
	uleb(&sec, g_nfuncs);
	for (int i = 0; i < g_nfuncs; i++) uleb(&sec, (uint64_t)g_funcs[i].type_index);
	section(out, 3, &sec);
	sec.len = 0;

	/* table section: function pointers are indices into this table */
	uleb(&sec, 1); bput(&sec, 0x70); bput(&sec, 0x00); uleb(&sec, g_nfuncs);
	section(out, 4, &sec);
	sec.len = 0;

	/* memory section: one 64 KiB page */
	uleb(&sec, 1); bput(&sec, 0); uleb(&sec, 1);
	section(out, 5, &sec);
	sec.len = 0;

	/* exports: memory + every defined function (incl. main) */
	uleb(&sec, (uint64_t)(g_nfuncs + 1));
	uleb(&sec, 6); bwrite(&sec, "memory", 6); bput(&sec, 0x02); uleb(&sec, 0);
	for (int i = 0; i < g_nfuncs; i++) {
		size_t l = strlen(g_funcs[i].name);
		uleb(&sec, l); bwrite(&sec, g_funcs[i].name, l);
		bput(&sec, 0x00); uleb(&sec, (uint64_t)(i + ni));
	}
	section(out, 7, &sec);
	sec.len = 0;

	/* element section: initialise table 0 with every defined function */
	uleb(&sec, 1); uleb(&sec, 0);
	bput(&sec, 0x41); sleb(&sec, 0); bput(&sec, 0x0b);
	uleb(&sec, g_nfuncs);
	for (int i = 0; i < g_nfuncs; i++) uleb(&sec, (uint64_t)(i + ni));
	section(out, 9, &sec);
	sec.len = 0;

	/* code section */
	uleb(&sec, g_nfuncs);
	bwrite(&sec, code.p, code.len);
	section(out, 10, &sec);
	sec.len = 0;

	/* data section: one active segment per initialized global */
	int nseg = 0;
	for (int i = 0; i < g_nglobals; i++) nseg += g_globals[i].nbytes > 0;
	if (nseg) {
		uleb(&sec, (uint64_t)nseg);
		for (int i = 0; i < g_nglobals; i++) {
			Glob *g = &g_globals[i];
			if (!g->nbytes) continue;
			uleb(&sec, 0); /* memory 0 */
			bput(&sec, 0x41); sleb(&sec, g->addr); bput(&sec, 0x0b);
			uleb(&sec, (uint64_t)g->nbytes);
			bwrite(&sec, g->bytes, (size_t)g->nbytes);
		}
		section(out, 11, &sec);
		sec.len = 0;
	}

	/* custom section: function-pointer relocation metadata.  Always emitted
	 * (even with zero entries) so a merger can tell metadata-aware modules
	 * from legacy ones.  Offsets are absolute in the code-section payload. */
	{
		int prefix = uleb_size((uint64_t)g_nfuncs);
		Buf cs = {0};
		uleb(&cs, 7); bwrite(&cs, "c6.fptr", 7);
		bput(&cs, 1); /* version */
		uleb(&cs, (uint64_t)g_nfptrs);
		for (int i = 0; i < g_nfptrs; i++) {
			uleb(&cs, (uint64_t)((uint32_t)prefix + g_fptrs[i].off));
			uleb(&cs, (uint64_t)g_fptrs[i].slot);
		}
		section(out, 0, &cs);
		free(cs.p);
	}
	free(code.p);
	free(sec.p);
}

int main(int argc, char **argv)
{
	const char *in = NULL, *outpath = NULL;
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-o")) {
			if (++i >= argc) die("-o needs an argument");
			outpath = argv[i];
		} else if (argv[i][0] == '-') {
			die("unknown option '%s' (usage: wasm-ll-link <in.ll> -o <out.wasm>)", argv[i]);
		} else if (!in) in = argv[i];
		else die("unexpected argument '%s'", argv[i]);
	}
	if (!in) die("usage: wasm-ll-link <in.ll> -o <out.wasm>");
	if (!outpath) {
		size_t l = strlen(in);
		char *p = (char *)malloc(l + 8);
		if (!p) die("out of memory");
		memcpy(p, in, l);
		if (l >= 3 && !strcmp(in + l - 3, ".ll")) l -= 3;
		memcpy(p + l, ".wasm", 6);
		p[l + 5] = '\0';
		outpath = p;
	}
	size_t len = 0;
	char *src = read_file(in, &len);
	split_lines(src, len);
	parse_module();
	if (!g_nfuncs) die("no function definitions in '%s'", in);
	Buf out = {0};
	emit_module(&out);
	write_module(outpath, &out);
	fprintf(stderr, "wasm-ll-link: %s -> %s (%zu bytes, %d function(s), %d global(s))\n",
		in, outpath, out.len, g_nfuncs, g_nglobals);
	fprintf(stderr, "wasm-ll-link: %d function-pointer constant(s) recorded in c6.fptr\n",
		g_nfptrs);
	free(out.p);
	free(src);
	return 0;
}
