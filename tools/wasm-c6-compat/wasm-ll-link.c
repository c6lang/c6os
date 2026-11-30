/*
 * wasm-ll-link.c -- guest-side, restricted LLVM IR -> wasm32 writer.
 *
 * This is the first concrete experiment of docs/wasm-guest-linker-feasibility.md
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
 *            (fixed offset from another global), declare lines,
 *            define <i32|i64|void> @name(<i32|i64 params>) { ... }
 *   body:    alloca (scalar/array), load, store (scalar or vector
 *            zeroinitializer), getelementptr (one constant/register index,
 *            local or global base), trunc/zext/sext, add/sub/mul/sdiv/udiv/
 *            srem/urem/and/or/xor/shl/lshr/ashr (i32 and i64),
 *            icmp eq/ne/lt/le/gt/ge with s/u variants, direct call of a
 *            function defined in the same module, unconditional forward
 *            `br label %X`, labels, ret.
 *   values:  %registers, integer literals (decimal or 0x, up to 64 bits),
 *            global addresses `@name`, zeroinitializer, true/false/null.
 *            Float types, phi, switch, indirect calls, appending globals and
 *            multi-block loops are rejected explicitly.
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
#define MAX_SYMS    512
#define MAX_GLOBALS 128
#define MAX_BRS     16
#define MAX_CODE    (1u << 20)
#define MAX_SRC     (8u << 20)
#define STACK_BASE  1024u
#define STACK_LIMIT (60u << 10)
#define MAX_TOK     48
#define GLOBAL_BASE 0x8000u
#define GLOBAL_LIMIT (64u << 10)
#define GLOBAL_BYTES 256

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
	int at;   /* body index of the br */
	int line; /* body index of its target label */
} Br;

typedef struct {
	char name[64];
	int nparams;
	int pkind[8];
	int retkind;
	int first_line;
	char **body;
	int nbody;
	Sym syms[MAX_SYMS];
	int nsyms;
	int nlocals[2];
	int stack_off;
	Br brs[MAX_BRS];
	int nbr;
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
	if (f->nsyms >= MAX_SYMS) die("too many values in function %s", f->name);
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
	for (int i = 0; i < f->nbody; i++) {
		char *p = trim(f->body[i]);
		size_t l = strlen(p);
		if (l && p[l - 1] == ':' && !strncmp(p, name, l - 1) && strlen(name) == l - 1)
			return i;
	}
	return -1;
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
	if (!strcmp(op, "trunc") || !strcmp(op, "zext") || !strcmp(op, "sext")) {
		for (int i = 3; i < n; i++)
			if (!strcmp(tok[i], "to") && i + 1 < n) {
				int k = kind_from_type(tok[i + 1]);
				if (k != T_I32 && k != T_I64) unsupported("cast to unsupported type");
				return k;
			}
		die("malformed cast at line %d", g_lineno);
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
		if (!strcmp(tok[0], "ret") || !strcmp(tok[0], "store") ||
		    !strcmp(tok[0], "call")) {
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "br")) {
			if (n < 3 || strcmp(tok[1], "label") || tok[2][0] != '%')
				unsupported("br (only unconditional forward br label is supported)");
			int target = find_label(f, tok[2]);
			if (target < 0 || target <= i || f->nbr >= MAX_BRS)
				unsupported("br (only forward labels are supported)");
			f->brs[f->nbr].at = i;
			f->brs[f->nbr++].line = target;
			free(copy);
			continue;
		}
		if (n > 2 && !strcmp(tok[1], "=")) {
			const char *op = tok[2];
			int k = result_kind(tok, n, op);
			Sym *s = add_sym(f, tok[0], k);
			if (!strcmp(op, "alloca")) {
				int size = alloca_size(tok, n);
				int addr = (f->stack_off + 15) & ~15u;
				if (addr + (unsigned)size > STACK_LIMIT)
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
	/* Assign wasm local indices: parameters first (implicit), then all i32
	 * registers, then all i64 registers -- matching the declaration groups. */
	int next = f->nparams;
	for (int k = 0; k < 2; k++)
		for (int i = 0; i < f->nsyms; i++) {
			Sym *s = &f->syms[i];
			if (s->is_param || s->kind != k) continue;
			s->local = next++;
			f->nlocals[k]++;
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

static void emit_store(Func *f, Buf *b, char *tok[], int n)
{
	if (n < 3) die("malformed store at line %d", g_lineno);
	const char *ptr = NULL;
	for (int i = 2; i + 1 < n; i++)
		if (!strcmp(tok[i], "ptr")) { ptr = find_arg(tok[i + 1]); break; }
	if (!ptr) die("store without a pointer at line %d", g_lineno);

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
		if (ptr[0] != '%') unsupported("vector store to a global");
		Sym *ps = need_sym(f, ptr, T_I32);
		emit_ptr(f, b, ptr);
		emit_zero_store(b, ps->local, (int)(cnt * elem));
		return;
	}
	int kind = kind_from_type(tok[1]);
	if (kind != T_I32 && kind != T_I64) unsupported("store of unsupported type");
	emit_ptr(f, b, ptr);
	int vi = 2;
	if (kind == kind_from_type(tok[vi])) vi++; /* optional value type prefix */
	if (vi >= n) die("store without a value at line %d", g_lineno);
	emit_value(f, b, tok[vi], kind);
	int align = 2;
	while (*tok[1] && !strncmp(tok[1], "i8", 2)) { align = 0; break; }
	if (!strncmp(tok[1], "i16", 3)) align = 1;
	if (kind == T_I64) { bput(b, 0x37); op_memarg(b, 3, 0); }
	else if (!strncmp(tok[1], "i8", 2)) { bput(b, 0x3a); op_memarg(b, 0, 0); }
	else if (!strncmp(tok[1], "i16", 3)) { bput(b, 0x3b); op_memarg(b, 1, 0); }
	else { bput(b, 0x36); op_memarg(b, 2, 0); }
	(void)align;
}

static void emit_load(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 5) die("malformed load at line %d", g_lineno);
	const char *ptr = find_arg(tok[n - 1]);
	for (int i = 3; i < n; i++) {
		if (!strcmp(tok[i], "ptr") && i + 1 < n) { ptr = find_arg(tok[i + 1]); break; }
	}
	if (!ptr) die("load without a pointer at line %d", g_lineno);
	emit_ptr(f, b, ptr);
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

static int find_func(const char *name)
{
	for (int i = 0; i < g_nfuncs; i++)
		if (!strcmp(g_funcs[i].name, name)) return i;
	return -1;
}

static void emit_call(Func *f, Buf *b, char *tok[], int n, Sym *dst)
{
	if (n < 4) die("malformed call at line %d", g_lineno);
	const char *at = strchr(tok[3], '@');
	if (!at) unsupported("call form");
	char name[64] = {0};
	size_t k = 0;
	for (const char *p = at + 1; is_ident_char(*p) && k + 1 < sizeof(name); p++) name[k++] = *p;
	int fi = find_func(name);
	if (fi < 0) { fprintf(stderr, "wasm-ll-link: unsupported call target '%s' at line %d\n",
		name, g_lineno); exit(3); }
	Func *callee = &g_funcs[fi];
	const char *open = strchr(tok[3], '(');
	if (!open) die("malformed call arguments at line %d", g_lineno);
	const char *close = strrchr(tok[3], ')');
	if (!close) die("malformed call arguments at line %d", g_lineno);
	/* Arguments may have overflowed into following tokens; join them. */
	char args[512] = {0};
	snprintf(args, sizeof(args), "%s", open + 1);
	for (int i = 4; i < n; i++) {
		size_t l = strlen(args);
		if (l + strlen(tok[i]) + 2 >= sizeof(args)) die("call arguments too long");
		snprintf(args + l, sizeof(args) - l, " %s", tok[i]);
	}
	char *endclose = strrchr(args, ')');
	if (endclose) *endclose = '\0';
	char *save = NULL;
	char *arg = strtok_r(args, ",", &save);
	int ai = 0;
	while (arg) {
		char *a = trim(arg);
		int kk = kind_from_type(a);
		if (kk == T_I32 || kk == T_I64) {
			/* skip one leading type token */
			char *sp = strpbrk(a, " \t");
			if (sp) a = trim(sp);
		}
		if (ai >= callee->nparams) die("too many call arguments at line %d", g_lineno);
		emit_value(f, b, a, callee->pkind[ai]);
		ai++;
		arg = strtok_r(NULL, ",", &save);
	}
	if (ai != callee->nparams) die("missing call arguments at line %d", g_lineno);
	bput(b, 0x10); uleb(b, (uint64_t)fi);
	if (dst) op_local(b, 0x21, dst->local);
}

static void gen_function(Func *f, int first_line, Buf *body)
{
	Buf code = {0};
	for (int i = 0; i < f->nsyms; i++) {
		Sym *s = &f->syms[i];
		if (s->is_alloca) {
			bput(&code, 0x41); sleb(&code, s->addr);
			op_local(&code, 0x21, s->local);
		}
	}
	int open_blocks = 0;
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
			for (int bi = 0; bi < f->nbr; bi++)
				if (f->brs[bi].line == i) { bput(&code, 0x0b); open_blocks--; }
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "ret")) {
			if (n > 1 && strcmp(tok[1], "void")) {
				int k = kind_from_type(tok[1]);
				const char *v = tok[2];
				if (k == kind_from_type(v) && n > 3) v = tok[3];
				emit_value(f, &code, v, f->retkind);
			}
			bput(&code, 0x0f); /* return */
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "br")) {
			bput(&code, 0x02); bput(&code, 0x40); /* block (empty type) */
			bput(&code, 0x0c); uleb(&code, 0);    /* br 0: skip to the label */
			open_blocks++;
			free(copy);
			continue;
		}
		if (!strcmp(tok[0], "store")) { emit_store(f, &code, tok, n); free(copy); continue; }
		if (!strcmp(tok[0], "call")) { emit_call(f, &code, tok, n, NULL); free(copy); continue; }
		if (n > 2 && !strcmp(tok[1], "=")) {
			Sym *dst = need_sym(f, tok[0], -1);
			const char *op = tok[2];
			if (!strcmp(op, "alloca") || !strcmp(op, "getelementptr")) {
				/* alloca addresses are emitted in the prologue */
				if (!strcmp(op, "getelementptr")) emit_gep(f, &code, tok, n, dst);
			} else if (!strcmp(op, "load")) emit_load(f, &code, tok, n, dst);
			else if (!strcmp(op, "trunc") || !strcmp(op, "zext") || !strcmp(op, "sext"))
				emit_cast(f, &code, tok, n, op, dst);
			else if (!strcmp(op, "icmp")) emit_icmp(f, &code, tok, n, dst);
			else if (!strcmp(op, "call")) emit_call(f, &code, tok, n, dst);
			else emit_binary(f, &code, tok, n, op, dst);
			free(copy);
			continue;
		}
		unsupported(tok[0]);
	}
	if (open_blocks) unsupported("br (unclosed forward branch)");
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
	uleb(body, locals.len + code.len);
	bwrite(body, locals.p, locals.len);
	bwrite(body, code.p, code.len);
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
			else die("bad escape in global initializer at line %d", line_no);
		} else {
			out[n++] = (uint8_t)*p++;
		}
	}
	*nout = n;
}

static void parse_global(char *line, int line_no)
{
	char name[64], rhs[1024], *copy;
	char *tok[MAX_TOK];
	char *eq = strchr(line, '=');
	int n, gi = -1, ai = -1;
	if (!eq) die("malformed global declaration at line %d", line_no);
	parse_ident(line + 1, name, sizeof(name));
	if (!*name) die("malformed global name at line %d", line_no);
	snprintf(rhs, sizeof(rhs), "%s", trim(eq + 1));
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
		if (tok[init_at][0] == 'c' && tok[init_at][1] == '"')
			parse_c_bytes(tok[init_at] + 2, g->bytes, &g->nbytes, size, line_no);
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
	char *ret = trim(line + strlen("define"));
	int rk = T_VOID;
	char *rsave = NULL;
	char *rtok = strtok_r(ret, " \t", &rsave);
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
			parse_header(f, line, g_lineno);
			int start = i + 1;
			while (i + 1 < g_nlines && strcmp(trim(g_lines[i + 1]), "}")) i++;
			if (i + 1 >= g_nlines) die("unterminated define at line %d", g_lineno);
			f->nbody = i + 1 - start;
			f->body = &g_lines[start];
			f->first_line = start + 2; /* 1-based line of the first body line */
			analyze(f, f->first_line);
			continue;
		}
		if (!strncmp(line, "target ", 7) || !strncmp(line, "declare ", 8) ||
		    !strncmp(line, "attributes ", 11) || line[0] == '!' ||
		    line[0] == '}') continue;
		if (line[0] == '@') { parse_global(line, g_lineno); continue; }
		unsupported(line[0] == ';' ? "comment" : line);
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
	bwrite(out, magic, sizeof(magic));

	Buf sec = {0};
	/* type section: one signature per parsed function */
	uleb(&sec, g_nfuncs);
	for (int i = 0; i < g_nfuncs; i++) {
		Func *f = &g_funcs[i];
		bput(&sec, 0x60);
		uleb(&sec, (uint64_t)f->nparams);
		for (int p = 0; p < f->nparams; p++) bput(&sec, f->pkind[p] == T_I64 ? 0x7e : 0x7f);
		if (f->retkind == T_VOID) bput(&sec, 0);
		else { bput(&sec, 1); bput(&sec, f->retkind == T_I64 ? 0x7e : 0x7f); }
	}
	section(out, 1, &sec);
	sec.len = 0;

	/* function section */
	uleb(&sec, g_nfuncs);
	for (int i = 0; i < g_nfuncs; i++) uleb(&sec, (uint64_t)i);
	section(out, 3, &sec);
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
		bput(&sec, 0x00); uleb(&sec, (uint64_t)i);
	}
	section(out, 7, &sec);
	sec.len = 0;

	/* code section */
	uleb(&sec, g_nfuncs);
	for (int i = 0; i < g_nfuncs; i++) {
		Func *f = &g_funcs[i];
		gen_function(f, f->first_line, &sec);
	}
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
	free(out.p);
	free(src);
	return 0;
}
