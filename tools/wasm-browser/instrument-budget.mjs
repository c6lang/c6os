#!/usr/bin/env node
/*
 * instrument-budget.mjs — load-time loop-edge instrumentation for wasm32 apps.
 *
 *   node tools/wasm-browser/instrument-budget.mjs <in.wasm> [out.wasm]
 *   node tools/wasm-browser/instrument-budget.mjs --count <in.wasm>
 *
 * WHY
 *   Wasm has no hardware preemption.  A guest `loop` that makes no import call
 *   cannot be interrupted from JavaScript: the Worker is inside one
 *   WebAssembly call and no page event, message or timer can run on that
 *   thread.  This rewriter splices `env.__budget(1)` after every `loop`
 *   header, i.e. exactly once per loop iteration (a loop with N back edges has
 *   N checks; the first iteration through the header also checks, which only
 *   makes the accounting slightly stricter).  The host import throws when the
 *   app has used its whole slice / was told to die, so a spinning app kills
 *   *itself as one process* inside the Worker the page already has — a real
 *   `Killed` / 137 for the shell — and the page can deliver ^C to it.
 *
 *   Insertion point choice (measured, see docs/wasm-app-interrupt-options.md):
 *   one check per loop HEADER rather than "before every branch targeting the
 *   loop".  Both are one check per iteration; the header form needs no block
 *   matching (the body bytes are edited while decoding, nothing else moves),
 *   it cannot miss a `br` that reaches the header indirectly (br_table, a loop
 *   result, an exception), and it is the form the research measured (1.9 ns per
 *   check in Node, 3.4-6.2 ns in Chromium, +13.7 % on a real awk loop).
 *
 * WHAT IT DOES, IN ORDER
 *   1. Parse the section table, the type section and the import section.
 *   2. Add `(func (param i32))` to the type section unless an identical type
 *      already exists, then append the import `env.__budget` with that type.
 *      The new import occupies function index N (N = existing function
 *      imports), so every *defined* function index shifts by +1.
 *   3. Decode the code section instruction by instruction.  Function indices
 *      in `call` / `return_call` / `ref.func` are re-encoded with the +1 shift;
 *      after every `loop` opcode and its block type the call is spliced in.
 *      Any opcode this decoder does not understand is a loud rejection with
 *      the byte offset — never a silently broken module.
 *   4. Rewrite the function-index references in the export, start, element and
 *      global sections for the same shift.
 *   5. Validate the result with WebAssembly.validate (and instantiate a
 *      WebAssembly.Module) before returning it.  If it does not validate, the
 *      caller gets an InstrumentError, not bytes.
 *
 * WHAT IT REFUSES (and why that is honest)
 *   * wasm exception handling (`try` / `try_table`): a `catch_all` around the
 *     loop head catches the budget throw, so the module would keep running and
 *     burn a core.  Known limitation; the page falls back to the watchdog.
 *   * SIMD (0xfd) and GC (0xfb) opcodes: not decoded here.  A mis-decoded
 *     immediate could corrupt a module, so they are rejected loudly instead.
 *   * truncated / malformed input, unknown sections, unknown opcodes: rejected
 *     with the byte offset.
 *
 * The decoder handles the wasm MVP, sign-extension, saturating-truncation,
 * bulk-memory, reference-types, threads/atomics and tail-call opcodes — the
 * set the repo's wasm32 userland (BusyBox, apk, clang-built user apps) uses.
 *
 * The result is cacheable by the caller: if the module already imports
 * `env.__budget` with the `(i32) -> ()` signature it is returned unchanged
 * with `alreadyInstrumented: true`, so instrumenting an already-instrumented
 * memfs file costs one import-section scan and never double-inserts.
 *
 * THE STAMP (installation, not just instrumentation)
 *   Every module this rewriter emits carries a `c6os.budget` custom section
 *   with `{"tool","rev","on","import"}`.  A content-keyed store
 *   (tools/wasm-alpine-pages/browser/app-store.mjs) can therefore prove *how*
 *   a cached `instr.wasm` was produced, not merely that it "looks
 *   instrumented", and `instrumenter_rev` becomes the one thing that
 *   invalidates an installed cache.  The stamp is the only part of the emitted
 *   bytes that does not depend on the input, so it is reported separately
 *   (`stampBytes`) and `bytesOut === bytesIn + insertedBytes + stampBytes`.
 *
 *   What invalidates a cached rewrite is `instrumenter_rev` plus the policy
 *   that changes emitted code (`on: 'loop'`, the import name and signature) —
 *   never the runtime slice/timeout/kill policy, which lives in the host.
 */
const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const VERSION = 1;
const IMPORT_MODULE = 'env';
const IMPORT_FIELD = '__budget';

/*
 * Installer-facing identity of the emitted code.  Bump INSTRUMENTER_REV for any
 * change that alters the bytes this rewriter emits for the same input (a new
 * insertion point, an extra check, a different shift, a new stamp shape) — that
 * is what makes an installed app rewrite exactly once instead of never.
 */
export const INSTRUMENTER_REV = 1;
export const BUDGET_SECTION = 'c6os.budget';
export const INSTRUMENTER_POLICY = Object.freeze({
	on: 'loop',                 // one check per loop header
	importModule: IMPORT_MODULE,
	importField: IMPORT_FIELD,
	signature: '(i32)->()',
});
/* Short, filename-safe tag for the parts of INSTRUMENTER_POLICY that change the
 * emitted code.  A cache key is sha256(raw) + rev + this tag; slice, timeout
 * and kill policy are runtime state and must not invalidate anything. */
export function emittedPolicyTag() {
	return INSTRUMENTER_POLICY.on + '-' +
		INSTRUMENTER_POLICY.importModule + '.' + INSTRUMENTER_POLICY.importField;
}

function stampBytes(rev = INSTRUMENTER_REV) {
	const json = JSON.stringify({
		tool: 'instrument-budget',
		rev,
		on: INSTRUMENTER_POLICY.on,
		import: INSTRUMENTER_POLICY.importModule + '.' + INSTRUMENTER_POLICY.importField,
	});
	const name = BUDGET_SECTION;
	const payload = new Uint8Array(1 + name.length + json.length);
	payload[0] = name.length; // one LEB byte: the name is 11 characters
	for (let i = 0; i < name.length; i += 1) payload[1 + i] = name.charCodeAt(i) & 0x7f;
	for (let i = 0; i < json.length; i += 1) payload[1 + name.length + i] = json.charCodeAt(i) & 0xff;
	const out = new Writer(payload.length + 8);
	out.u8(SECTION.CUSTOM);
	out.u32(payload.length);
	out.bytes(payload);
	return out.result();
}

/**
 * Read the `c6os.budget` stamp out of an already-instrumented module.
 * @returns {{rev:number, on:string, import:string, tool:string}|null}
 */
export function readBudgetStamp(input) {
	const b = input instanceof Uint8Array ? input : new Uint8Array(input);
	let sections;
	try {
		sections = parseSections(b);
	} catch {
		return null;
	}
	for (const section of sections) {
		if (section.id !== SECTION.CUSTOM) continue;
		const nameLen = readU32(section.payload, 0, section.payload.length, section.start);
		const name = latin1(section.payload.subarray(nameLen.next, nameLen.next + nameLen.value));
		if (name !== BUDGET_SECTION) continue;
		const start = nameLen.next + nameLen.value;
		try {
			const parsed = JSON.parse(latin1(section.payload.subarray(start)));
			if (!parsed || typeof parsed !== 'object') return null;
			return {
				tool: String(parsed.tool || ''),
				rev: Number(parsed.rev) || 0,
				on: String(parsed.on || ''),
				import: String(parsed.import || ''),
			};
		} catch {
			return null;
		}
	}
	return null;
}
const SECTION = {
	CUSTOM: 0, TYPE: 1, IMPORT: 2, FUNCTION: 3, TABLE: 4, MEMORY: 5,
	GLOBAL: 6, EXPORT: 7, START: 8, ELEMENT: 9, CODE: 10, DATA: 11,
	DATA_COUNT: 12, TAG: 13,
};
const KNOWN_SECTIONS = new Set(Object.values(SECTION));
/* Block types that are a single byte: 0x40 (empty) and the value types. */
const SINGLE_BYTE_BLOCKTYPE = new Set([
	0x40, 0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f,
	0x6b, 0x6a, 0x69, 0x68, 0x67, 0x66, 0x65,
]);
const I32 = 0x7f;
const FUNC_FORM = 0x60;

function latin1(bytes) {
	let text = '';
	for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
	return text;
}

export class InstrumentError extends Error {
	constructor(message, offset = -1) {
		super(message + (offset >= 0 ? ' at byte offset ' + offset : ''));
		this.name = 'InstrumentError';
		this.reason = message;
		this.offset = offset;
	}
}

/* ---- byte helpers -------------------------------------------------------- */

function readU32(b, p, end, base) {
	let value = 0;
	let shift = 0;
	const start = p;
	for (;;) {
		if (p >= end) throw new InstrumentError('truncated LEB128', base + start);
		const byte = b[p++];
		value += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) break;
		shift += 7;
		if (shift > 35) throw new InstrumentError('LEB128 too long', base + start);
	}
	return { value, next: p };
}

function readS32(b, p, end, base) {
	let shift = 0;
	let value = 0;
	const start = p;
	for (;;) {
		if (p >= end) throw new InstrumentError('truncated signed LEB128', base + start);
		const byte = b[p++];
		value |= (byte & 0x7f) << shift;
		shift += 7;
		if ((byte & 0x80) === 0) {
			if (shift < 32 && (byte & 0x40)) value |= ~0 << shift;
			return { value, next: p };
		}
		if (shift > 35) throw new InstrumentError('signed LEB128 too long', base + start);
	}
}

function readName(b, p, end, base) {
	const len = readU32(b, p, end, base);
	if (len.next + len.value > end) {
		throw new InstrumentError('name extends past the section', base + len.next);
	}
	return { value: b.subarray(len.next, len.next + len.value), next: len.next + len.value };
}

class Writer {
	constructor(capacity = 256) {
		this.buf = new Uint8Array(Math.max(16, capacity));
		this.len = 0;
	}
	_ensure(n) {
		if (this.len + n <= this.buf.length) return;
		let size = this.buf.length * 2;
		while (size < this.len + n) size *= 2;
		const next = new Uint8Array(size);
		next.set(this.buf.subarray(0, this.len));
		this.buf = next;
	}
	u8(v) {
		this._ensure(1);
		this.buf[this.len++] = v & 0xff;
	}
	bytes(src) {
		this._ensure(src.length);
		this.buf.set(src, this.len);
		this.len += src.length;
	}
	u32(value) {
		let v = value >>> 0;
		this._ensure(5);
		do {
			let byte = v & 0x7f;
			v >>>= 7;
			if (v !== 0) byte |= 0x80;
			this.buf[this.len++] = byte;
		} while (v !== 0);
	}
	/*
	 * `u32` with a *minimum* width.  Compilers sometimes emit overlong LEBs on
	 * purpose (fixed-width slots the linker patches at a known offset), and
	 * this rewriter must not quietly resize them: keep the original width when
	 * the shifted value still fits, widen only when it no longer does.
	 */
	u32Padded(value, width) {
		let v = value >>> 0;
		const min = lebLength(v);
		const n = Math.max(min, width | 0);
		if (n > min) {
			this._ensure(n);
			for (let i = 0; i < n - 1; i += 1) {
				this.buf[this.len++] = (v & 0x7f) | 0x80;
				v = Math.floor(v / 128);
			}
			this.buf[this.len++] = v & 0x7f;
			return;
		}
		this.u32(value);
	}
	s32(value) {
		let v = value | 0;
		this._ensure(5);
		for (;;) {
			let byte = v & 0x7f;
			v >>= 7;
			const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
			if (!done) byte |= 0x80;
			this.buf[this.len++] = byte;
			if (done) break;
		}
	}
	section(id, payload) {
		this.u8(id);
		this.u32(payload.length);
		this.bytes(payload);
	}
	result() {
		return this.buf.subarray(0, this.len);
	}
}

/* ---- section table ------------------------------------------------------- */

function parseSections(b) {
	if (b.length < 8) throw new InstrumentError('module shorter than the 8-byte header', 0);
	for (let i = 0; i < 4; i += 1) {
		if (b[i] !== MAGIC[i]) throw new InstrumentError('not a wasm module (bad magic)', i);
	}
	const version = b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24);
	if (version !== VERSION) {
		throw new InstrumentError('unsupported wasm binary version ' + version, 4);
	}
	const sections = [];
	const seen = new Set();
	let p = 8;
	while (p < b.length) {
		const idPos = p;
		const id = b[p++];
		if (!KNOWN_SECTIONS.has(id)) {
			throw new InstrumentError('unknown section id ' + id, idPos);
		}
		const size = readU32(b, p, b.length, 0);
		p = size.next;
		if (p + size.value > b.length) {
			throw new InstrumentError('section ' + id + ' extends past the module end', idPos);
		}
		if (id !== SECTION.CUSTOM) {
			if (seen.has(id)) throw new InstrumentError('duplicate section id ' + id, idPos);
			seen.add(id);
		}
		sections.push({ id, idPos, payload: b.subarray(p, p + size.value), start: p });
		p += size.value;
	}
	return sections;
}

/* ---- type / import sections --------------------------------------------- */

function parseTypeSection(payload, base) {
	const count = readU32(payload, 0, payload.length, base);
	const entries = [];
	let p = count.next;
	let budgetType = -1;
	for (let i = 0; i < count.value; i += 1) {
		const start = p;
		if (payload[p++] !== FUNC_FORM) {
			throw new InstrumentError('type ' + i + ' is not a function type', base + start);
		}
		const params = readU32(payload, p, payload.length, base);
		p = params.next;
		let isBudget = params.value === 1;
		for (let k = 0; k < params.value; k += 1) {
			if (payload[p] !== I32) isBudget = false;
			p += 1;
		}
		const results = readU32(payload, p, payload.length, base);
		p = results.next;
		if (results.value !== 0) isBudget = false;
		p += results.value;
		if (p > payload.length) throw new InstrumentError('truncated type entry', base + start);
		if (isBudget && budgetType < 0) budgetType = i;
		entries.push({ start, end: p, bytes: payload.subarray(start, p) });
	}
	if (p !== payload.length) {
		throw new InstrumentError('trailing bytes in the type section', base + p);
	}
	return { count: count.value, entries, budgetType };
}

function parseImportSection(payload, base) {
	const count = readU32(payload, 0, payload.length, base);
	const entries = [];
	let p = count.next;
	let funcImports = 0;
	let existingBudget = null;
	for (let i = 0; i < count.value; i += 1) {
		const start = p;
		const mod = readName(payload, p, payload.length, base);
		const field = readName(payload, mod.next, payload.length, base);
		p = field.next;
		const kind = readU32(payload, p, payload.length, base);
		p = kind.next;
		let typeIdx = -1;
		if (kind.value === 0) {
			const type = readU32(payload, p, payload.length, base);
			typeIdx = type.value;
			p = type.next;
			funcImports += 1;
		} else if (kind.value === 1) {
			const elemType = payload[p++];
			if (elemType === undefined) throw new InstrumentError('truncated table import', base + start);
			const limits = parseLimits(payload, p, payload.length, base);
			p = limits.next;
		} else if (kind.value === 2) {
			const limits = parseLimits(payload, p, payload.length, base);
			p = limits.next;
		} else if (kind.value === 3) {
			p += 2; // value type + mutability
		} else if (kind.value === 4) {
			p += 1; // tag attribute
			const type = readU32(payload, p, payload.length, base);
			p = type.next;
		} else {
			throw new InstrumentError('unknown import kind ' + kind.value, base + start);
		}
		if (p > payload.length) throw new InstrumentError('truncated import entry', base + start);
		const modName = latin1(mod.value);
		const fieldName = latin1(field.value);
		if (modName === IMPORT_MODULE && fieldName === IMPORT_FIELD) {
			existingBudget = { index: i, kind: kind.value, typeIdx };
		}
		entries.push({ start, end: p, bytes: payload.subarray(start, p) });
	}
	if (p !== payload.length) {
		throw new InstrumentError('trailing bytes in the import section', base + p);
	}
	return { count: count.value, entries, funcImports, existingBudget };
}

function parseLimits(b, p, end, base) {
	const flags = b[p++];
	if (flags === undefined) throw new InstrumentError('truncated limits', base + p - 1);
	if (flags > 7) throw new InstrumentError('unknown limits flags ' + flags, base + p - 1);
	const min = readU32(b, p, end, base);
	p = min.next;
	if (flags & 1) {
		const max = readU32(b, p, end, base);
		p = max.next;
	}
	return { next: p };
}

/* ---- instruction decoder ------------------------------------------------- */

/*
 * Walk one instruction and report where it ends, whether it was a `loop` (so
 * the caller can splice the budget call right after the block type) and where
 * its function-index immediate sits, if it has one.  Nothing is written here:
 * the caller copies the original bytes verbatim and re-encodes only the index,
 * which keeps every other instruction byte-for-byte identical to the input.
 */
function scanInstruction(b, p, end, base) {
	const at = p;
	const op = b[p++];
	// `funcIdx` marks a function index immediate: the caller re-encodes just
	// that LEB (indices of defined functions shift by one) and copies every
	// other byte of the instruction verbatim.
	const res = { next: p, loop: false, funcIdx: -1, funcIdxAt: -1, funcIdxEnd: -1 };
	const ret = (next, loop) => {
		res.next = next;
		res.loop = loop === true;
		return res;
	};
	switch (op) {
		case 0x00: // unreachable
		case 0x01: // nop
		case 0x05: // else
		case 0x0b: // end
		case 0x0f: // return
		case 0x1a: // drop
		case 0x1b: // select
			return ret(p);
		case 0x02: // block
		case 0x04: { // if
			p = scanBlockType(b, p, end, base);
			return ret(p);
		}
		case 0x03: { // loop: the budget check goes right after the header
			p = scanBlockType(b, p, end, base);
			return ret(p, true);
		}
		case 0x0c: // br
		case 0x0d: // br_if
		case 0x20: // local.get
		case 0x21: // local.set
		case 0x22: // local.tee
		case 0x23: // global.get
		case 0x24: // global.set
		case 0x25: // table.get
		case 0x26: // table.set
		case 0x3f: // memory.size
		case 0x40: // memory.grow
		case 0xd5: // br_on_null
		case 0xd6: { // br_on_non_null
			const v = readU32(b, p, end, base);
			return ret(v.next);
		}
		case 0x0e: { // br_table
			const n = readU32(b, p, end, base);
			p = n.next;
			for (let i = 0; i <= n.value; i += 1) {
				const label = readU32(b, p, end, base);
				p = label.next;
			}
			return ret(p);
		}
		case 0x10: // call
		case 0x12: // return_call
		case 0xd2: { // ref.func
			const f = readU32(b, p, end, base);
			res.funcIdx = f.value;
			res.funcIdxAt = p;
			res.funcIdxEnd = f.next;
			return ret(f.next);
		}
		case 0x11: // call_indirect
		case 0x13: // return_call_indirect
		case 0x14: // call_ref
		case 0x15: { // return_call_ref
			const type = readU32(b, p, end, base);
			p = type.next;
			if (op === 0x11 || op === 0x13) {
				const table = readU32(b, p, end, base);
				p = table.next;
			}
			return ret(p);
		}
		case 0x1c: { // select with result types
			const n = readU32(b, p, end, base);
			p = n.next;
			for (let i = 0; i < n.value; i += 1) {
				p += 1;
			}
			return ret(p);
		}
		case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: case 0x2e:
		case 0x2f: case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35:
		case 0x36: case 0x37: case 0x38: case 0x39: case 0x3a: case 0x3b: case 0x3c:
		case 0x3d: case 0x3e: { // loads and stores: memarg
			const align = readU32(b, p, end, base);
			const offset = readU32(b, align.next, end, base);
			return ret(offset.next);
		}
		case 0x41: { // i32.const
			const c = readS32(b, p, end, base);
			return ret(c.next);
		}
		case 0x42: { // i64.const: copy the raw signed LEB bytes
			const start = p;
			let byte;
			do {
				if (p >= end) throw new InstrumentError('truncated i64.const', base + start);
				byte = b[p++];
			} while (byte & 0x80);
			return ret(p);
		}
		case 0x43: { // f32.const
			return ret(p + 4);
		}
		case 0x44: { // f64.const
			return ret(p + 8);
		}
		case 0xd0: { // ref.null <heaptype>
			const t = readS32(b, p, end, base);
			p = t.next;
			return ret(p);
		}
		case 0xd1: // ref.is_null
		case 0xd3: // ref.eq
		case 0xd4: // ref.as_non_null
			return ret(p);
		case 0x1f: // try_table: wasm exception handling
			throw new InstrumentError(
				'wasm exception handling (try_table) — a catch_all around a loop ' +
				'head would swallow the budget throw, so this module cannot be ' +
				'killed this way', base + at);
		case 0x06: // legacy try
		case 0x07: // legacy catch
			throw new InstrumentError(
				'legacy wasm exception handling (try/catch) — same limitation as ' +
				'try_table', base + at);
		case 0x08: { // throw
			const tag = readU32(b, p, end, base);
			return ret(tag.next);
		}
		case 0x09: { // rethrow
			const label = readU32(b, p, end, base);
			return ret(label.next);
		}
		case 0x0a: // throw_ref
			return ret(p);
		case 0xfc: { // 0xfc-prefixed (bulk memory / saturating truncation)
			const sub = readU32(b, p, end, base);
			p = sub.next;
			let count = 0;
			if (sub.value === 8) count = 2; // memory.init dataidx memidx
			else if (sub.value === 9) count = 1; // data.drop
			else if (sub.value === 10) count = 2; // memory.copy src dst
			else if (sub.value === 11) count = 1; // memory.fill
			else if (sub.value === 12) count = 2; // table.init elemidx tableidx
			else if (sub.value === 13) count = 1; // elem.drop
			else if (sub.value === 14) count = 2; // table.copy
			else if (sub.value === 15 || sub.value === 16 || sub.value === 17) count = 1;
			else if (sub.value <= 7) count = 0; // i32/i64/f32/f64 trunc_sat
			else throw new InstrumentError('unknown 0xfc opcode ' + sub.value, base + at);
			for (let i = 0; i < count; i += 1) {
				const v = readU32(b, p, end, base);
				p = v.next;
			}
			return ret(p);
		}
		case 0xfe: { // threads / atomics
			const sub = readU32(b, p, end, base);
			p = sub.next;
			if (sub.value === 3) {
				// atomic.fence: one reserved byte
				p += 1;
			} else if (sub.value <= 2 || (sub.value >= 0x10 && sub.value <= 0x4e)) {
				const align = readU32(b, p, end, base);
				const offset = readU32(b, align.next, end, base);
				p = offset.next;
			} else {
				throw new InstrumentError('unknown 0xfe opcode ' + sub.value, base + at);
			}
			return ret(p);
		}
		case 0xfd:
			throw new InstrumentError(
				'SIMD opcode (0xfd) — this decoder does not model its immediates, ' +
				'so it refuses instead of corrupting the module', base + at);
		case 0xfb:
			throw new InstrumentError('GC opcode (0xfb)', base + at);
		default: {
			// Plain numeric instructions 0x45..0xc4 have no immediates.
			if (op >= 0x45 && op <= 0xc4) {
				return ret(p);
			}
			throw new InstrumentError(
				'unknown opcode 0x' + op.toString(16).padStart(2, '0'), base + at);
		}
	}
}

function scanBlockType(b, p, end, base) {
	const first = b[p];
	if (first === undefined) throw new InstrumentError('truncated block type', base + p);
	if (SINGLE_BYTE_BLOCKTYPE.has(first)) {
		return p + 1;
	}
	// Type index, signed 33-bit LEB (always a non-negative type index here).
	const start = p;
	let byte;
	do {
		if (p >= end) throw new InstrumentError('truncated block type', base + start);
		byte = b[p++];
	} while (byte & 0x80);
	return p;
}

/*
 * Copy one instruction verbatim, re-encoding only a function-index immediate
 * that has to follow the +1 shift of every defined function.
 */
function copyInstruction(b, p, end, out, base, shift, funcImports, stats) {
	const ins = scanInstruction(b, p, end, base);
	if (ins.funcIdx >= funcImports) {
		stats.funcRefsShifted += 1;
		out.bytes(b.subarray(p, ins.funcIdxAt));
		out.u32Padded(ins.funcIdx + shift, ins.funcIdxEnd - ins.funcIdxAt);
		out.bytes(b.subarray(ins.funcIdxEnd, ins.next));
	} else {
		out.bytes(b.subarray(p, ins.next));
	}
	return { next: ins.next, loop: ins.loop };
}

/* ---- code section -------------------------------------------------------- */

function instrumentCodeBody(body, base, shift, funcImports, budgetIndex, stats) {
	let p = 0;
	const end = body.length;
	const locals = readU32(body, p, end, base);
	p = locals.next;
	for (let i = 0; i < locals.value; i += 1) {
		const n = readU32(body, p, end, base);
		p = n.next + 1; // count + value type
	}
	if (p > end) throw new InstrumentError('truncated locals declaration', base);
	const out = new Writer(body.length + 64);
	out.bytes(body.subarray(0, p)); // body size excluded; locals vec verbatim
	while (p < end) {
		const before = out.len;
		const res = copyInstruction(body, p, end, out, base, shift, funcImports, stats);
		if (res.next <= p) throw new InstrumentError('decoder made no progress', base + p);
		if (res.loop) {
			stats.loops += 1;
			// i32.const (2) + call (1) + the import index LEB
			stats.insertedBytes += 3 + lebLength(budgetIndex);
			out.u8(0x41); // i32.const 1  (one back edge)
			out.u8(0x01);
			out.u8(0x10); // call
			out.u32(budgetIndex);
		}
		if (out.len === before) throw new InstrumentError('instruction copied nothing', base + p);
		p = res.next;
	}
	if (p !== end) {
		throw new InstrumentError(
			'instruction stream did not end on the body boundary', base + p);
	}
	return out.result();
}

function lebLength(value) {
	let v = value >>> 0;
	let n = 1;
	while (v >= 0x80) {
		v >>>= 7;
		n += 1;
	}
	return n;
}

/* ---- const expressions (element / global initialisers) ------------------- */

function rewriteConstExpr(b, p, end, out, base, stats) {
	// A const expression is a short instruction sequence terminated by `end`.
	for (;;) {
		const res = copyInstruction(b, p, end, out, base, 1, 0, stats);
		const wasEnd = b[p] === 0x0b;
		p = res.next;
		if (wasEnd) return p;
	}
}

/* ---- name section (custom, function indices must follow the shift) ------- */

/*
 * The `name` custom section maps *function indices* to names, so inserting an
 * import invalidates it exactly like an export.  Remap subsections 1 (function
 * names) and 2 (local names, keyed by function index); every other subsection
 * is copied verbatim.  Names are diagnostic only, so a section this decoder
 * cannot parse is DROPPED rather than kept with wrong indices (that is what
 * the text round trip did to every custom section anyway).
 */
function rewriteNameSection(payload, base, funcImports, stats) {
	const nameLen = readU32(payload, 0, payload.length, base);
	if (nameLen.value !== 4 || latin1(payload.subarray(nameLen.next, nameLen.next + 4)) !== 'name') {
		return { dropped: true };
	}
	const out = new Writer(payload.length + 64);
	out.bytes(payload.subarray(0, nameLen.next + 4));
	let p = nameLen.next + 4;
	let dropped = false;
	while (p < payload.length) {
		const id = payload[p++];
		const size = readU32(payload, p, payload.length, base);
		p = size.next;
		const sub = payload.subarray(p, p + size.value);
		if (p + size.value > payload.length) return { dropped: true };
		p += size.value;
		if (id !== 1 && id !== 2) {
			out.u8(id);
			out.u32(sub.length);
			out.bytes(sub);
			continue;
		}
		try {
			const rewritten = id === 1
				? remapNameAssoc(sub, base, funcImports, stats)
				: remapIndirectNames(sub, base, funcImports, stats);
			out.u8(id);
			out.u32(rewritten.length);
			out.bytes(rewritten);
		} catch {
			dropped = true;
		}
	}
	return { payload: dropped ? null : out.result(), dropped };
}

function remapNameAssoc(payload, base, funcImports, stats) {
	const count = readU32(payload, 0, payload.length, base);
	const out = new Writer(payload.length + 16);
	out.u32(count.value);
	let p = count.next;
	for (let i = 0; i < count.value; i += 1) {
		const idx = readU32(payload, p, payload.length, base);
		p = idx.next;
		const name = readName(payload, p, payload.length, base);
		p = name.next;
		const next = idx.value >= funcImports ? idx.value + 1 : idx.value;
		if (next !== idx.value) stats.funcRefsShifted += 1;
		out.u32(next);
		out.u32(name.value.length);
		out.bytes(name.value);
	}
	if (p !== payload.length) throw new InstrumentError('trailing bytes in the name subsection', base + p);
	return out.result();
}

function remapIndirectNames(payload, base, funcImports, stats) {
	const count = readU32(payload, 0, payload.length, base);
	const out = new Writer(payload.length + 16);
	out.u32(count.value);
	let p = count.next;
	for (let i = 0; i < count.value; i += 1) {
		const idx = readU32(payload, p, payload.length, base);
		p = idx.next;
		const next = idx.value >= funcImports ? idx.value + 1 : idx.value;
		if (next !== idx.value) stats.funcRefsShifted += 1;
		out.u32(next);
		const names = readU32(payload, p, payload.length, base);
		p = names.next;
		out.u32(names.value);
		for (let k = 0; k < names.value; k += 1) {
			const nIdx = readU32(payload, p, payload.length, base);
			p = nIdx.next;
			const nm = readName(payload, p, payload.length, base);
			p = nm.next;
			out.u32(nIdx.value);
			out.u32(nm.value.length);
			out.bytes(nm.value);
		}
	}
	if (p !== payload.length) {
		throw new InstrumentError('trailing bytes in the local-name subsection', base + p);
	}
	return out.result();
}

/* ---- section rewrites ---------------------------------------------------- */

function rebuildTypeSection(parsed, addBudgetType) {
	const out = new Writer(64);
	out.u32(parsed.count + (addBudgetType ? 1 : 0));
	for (const entry of parsed.entries) out.bytes(entry.bytes);
	if (addBudgetType) {
		out.u8(FUNC_FORM);
		out.u32(1);
		out.u8(I32);
		out.u32(0);
	}
	return out.result();
}

function rebuildImportSection(parsed, budgetTypeIndex) {
	const out = new Writer(64);
	out.u32(parsed.count + 1);
	for (const entry of parsed.entries) out.bytes(entry.bytes);
	const modBytes = Buffer.from(IMPORT_MODULE, 'latin1');
	const fieldBytes = Buffer.from(IMPORT_FIELD, 'latin1');
	out.u32(modBytes.length);
	out.bytes(modBytes);
	out.u32(fieldBytes.length);
	out.bytes(fieldBytes);
	out.u32(0); // function import
	out.u32(budgetTypeIndex);
	return out.result();
}

function rebuildExportSection(payload, base, shift, funcImports, stats) {
	const count = readU32(payload, 0, payload.length, base);
	const out = new Writer(payload.length + 8);
	out.u32(count.value);
	let p = count.next;
	for (let i = 0; i < count.value; i += 1) {
		const name = readName(payload, p, payload.length, base);
		out.u32(name.value.length);
		out.bytes(name.value);
		p = name.next;
		const kind = payload[p++];
		out.u8(kind);
		const idx = readU32(payload, p, payload.length, base);
		p = idx.next;
		if (kind === 0 && idx.value >= funcImports) {
			if (shift !== 1) throw new InstrumentError('unexpected function index shift', base);
			out.u32(idx.value + 1);
			stats.funcRefsShifted += 1;
		} else {
			out.u32(idx.value);
		}
	}
	if (p !== payload.length) throw new InstrumentError('trailing bytes in export section', base + p);
	return out.result();
}

function rebuildStartSection(payload, base, funcImports, stats) {
	const idx = readU32(payload, 0, payload.length, base);
	const out = new Writer(8);
	if (idx.value >= funcImports) {
		out.u32(idx.value + 1);
		stats.funcRefsShifted += 1;
	} else {
		out.u32(idx.value);
	}
	if (idx.next !== payload.length) throw new InstrumentError('trailing bytes in start section', base);
	return out.result();
}

function rebuildGlobalSection(payload, base, funcImports, stats) {
	const count = readU32(payload, 0, payload.length, base);
	const out = new Writer(payload.length + 8);
	out.u32(count.value);
	let p = count.next;
	for (let i = 0; i < count.value; i += 1) {
		out.u8(payload[p]); // value type
		out.u8(payload[p + 1]); // mutability
		p += 2;
		p = rewriteConstExpr(payload, p, payload.length, out, base, stats);
	}
	if (p !== payload.length) throw new InstrumentError('trailing bytes in global section', base + p);
	return out.result();
}

function rebuildElementSection(payload, base, funcImports, stats) {
	const count = readU32(payload, 0, payload.length, base);
	const out = new Writer(payload.length + 8);
	out.u32(count.value);
	let p = count.next;
	for (let i = 0; i < count.value; i += 1) {
		const flags = readU32(payload, p, payload.length, base);
		p = flags.next;
		out.u32(flags.value);
		if (flags.value > 7) throw new InstrumentError('unknown element segment flags', base + p);
		let exprForm = false;
		if (flags.value === 2 || flags.value === 6) {
			const table = readU32(payload, p, payload.length, base);
			out.u32(table.value);
			p = table.next;
		}
		if (flags.value === 0 || flags.value === 2 || flags.value === 4 || flags.value === 6) {
			p = rewriteConstExpr(payload, p, payload.length, out, base, stats); // offset
		}
		if (flags.value === 1 || flags.value === 2 || flags.value === 3) {
			out.u8(payload[p]); // elemkind (0x00)
			p += 1;
		} else if (flags.value >= 4) {
			exprForm = true;
			/* flags 4 carries no reftype (implicitly funcref); 5/6/7 do. */
			if (flags.value === 4) {
				/* nothing to copy */
			} else if (payload[p] === 0x63 || payload[p] === 0x64) {
				const ht = readS32(payload, p + 1, payload.length, base);
				out.bytes(payload.subarray(p, ht.next));
				p = ht.next;
			} else {
				out.u8(payload[p]);
				p += 1;
			}
		}
		const n = readU32(payload, p, payload.length, base);
		out.u32(n.value);
		p = n.next;
		if (exprForm) {
			for (let k = 0; k < n.value; k += 1) {
				p = rewriteConstExpr(payload, p, payload.length, out, base, stats);
			}
		} else {
			for (let k = 0; k < n.value; k += 1) {
				const f = readU32(payload, p, payload.length, base);
				p = f.next;
				if (f.value >= funcImports) {
					out.u32(f.value + 1);
					stats.funcRefsShifted += 1;
				} else {
					out.u32(f.value);
				}
			}
		}
	}
	if (p !== payload.length) throw new InstrumentError('trailing bytes in element section', base + p);
	return out.result();
}

/* ---- public API ---------------------------------------------------------- */

/**
 * Instrument a wasm module so every loop back edge calls `env.__budget(1)`.
 *
 * @param {Uint8Array|ArrayBuffer} input module bytes
 * @param {{funcImports?: number}} [options]
 * @returns {{bytes: Uint8Array, loops: number|null, alreadyInstrumented: boolean,
 *            bytesIn: number, bytesOut: number, elapsedMs: number,
 *            stats: object}}
 * @throws {InstrumentError} when the module cannot be instrumented safely
 */
export function instrumentModule(input, options = {}) {
	const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
	const b = input instanceof Uint8Array ? input : new Uint8Array(input);
	const elapsed = () => {
		const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
		return Math.round((now - started) * 1000) / 1000;
	};

	/*
	 * `options.rev` lets the installer declare which instrumenter revision it
	 * is emitting (the acceptance gate stands in `?storeRev=`), so the stamp in
	 * the bytes and the revision recorded in the store agree.  Without it a
	 * claimed bump would rewrite forever: the bytes would keep stamping the
	 * compiled-in constant.
	 */
	const emittedRev = Number(options.rev) > 0
		? Math.floor(Number(options.rev)) : INSTRUMENTER_REV;

	const sections = parseSections(b);
	const typeSection = sections.find((s) => s.id === SECTION.TYPE);
	if (!typeSection) {
		// No type section means no functions at all: nothing to instrument.
		return {
			bytes: b, loops: 0, alreadyInstrumented: false, bytesIn: b.length,
			bytesOut: b.length, elapsedMs: elapsed(),
			stats: { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] },
		};
	}
	const types = parseTypeSection(typeSection.payload, typeSection.start);
	const importSection = sections.find((s) => s.id === SECTION.IMPORT);
	const imports = importSection
		? parseImportSection(importSection.payload, importSection.start)
		: { count: 0, entries: [], funcImports: 0, existingBudget: null };

	let budgetTypeIndex = types.budgetType;
	let addBudgetType = false;
	if (imports.existingBudget) {
		const entry = imports.existingBudget;
		if (entry.kind === 0 && entry.typeIdx === types.budgetType) {
			return {
				bytes: b, loops: null, alreadyInstrumented: true, bytesIn: b.length,
				bytesOut: b.length, elapsedMs: elapsed(),
				rev: readBudgetStamp(b) ? readBudgetStamp(b).rev : emittedRev,
				stamp: readBudgetStamp(b),
				stats: { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] },
			};
		}
		throw new InstrumentError(
			'module already imports env.__budget but not as (i32) -> () ' +
			'(kind ' + entry.kind + ', type ' + entry.typeIdx + ')', -1);
	}
	if (budgetTypeIndex < 0) {
		budgetTypeIndex = types.count;
		addBudgetType = true;
	}
	const funcImports = imports.funcImports + (options.extraFunctionImports || 0);
	const budgetIndex = funcImports;
	const stats = { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] };

	// Rebuild the body of every section in its original order (only the type
	// and import sections move to the front, which is where wasm requires them
	// and where they already are in any canonical module).
	const out = new Writer(b.length + 1024 * 1024);
	for (const m of MAGIC) out.u8(m);
	out.u8(VERSION & 0xff); // the version field is fixed-width, not LEB128
	out.u8((VERSION >>> 8) & 0xff);
	out.u8((VERSION >>> 16) & 0xff);
	out.u8((VERSION >>> 24) & 0xff);
	for (const section of sections) {
		switch (section.id) {
			case SECTION.TYPE:
				out.section(SECTION.TYPE, rebuildTypeSection(types, addBudgetType));
				break;
			case SECTION.IMPORT:
				out.section(SECTION.IMPORT, rebuildImportSection(imports, budgetTypeIndex));
				break;
			case SECTION.CODE: {
				const payload = section.payload;
				const base = section.start;
				const count = readU32(payload, 0, payload.length, base);
				const bodies = new Writer(payload.length + 4096);
				bodies.u32(count.value);
				let p = count.next;
				for (let i = 0; i < count.value; i += 1) {
					const size = readU32(payload, p, payload.length, base);
					p = size.next;
					if (p + size.value > payload.length) {
						throw new InstrumentError('function body ' + i + ' extends past the code section', base + p);
					}
					const body = instrumentCodeBody(
						payload.subarray(p, p + size.value), base + p,
						/* shift */ 1, funcImports, budgetIndex, stats);
					bodies.u32(body.length);
					bodies.bytes(body);
					p += size.value;
				}
				if (p !== payload.length) throw new InstrumentError('trailing bytes in the code section', base + p);
				out.section(SECTION.CODE, bodies.result());
				break;
			}
			case SECTION.EXPORT:
				out.section(SECTION.EXPORT,
					rebuildExportSection(section.payload, section.start, 1, funcImports, stats));
				break;
			case SECTION.START:
				out.section(SECTION.START,
					rebuildStartSection(section.payload, section.start, funcImports, stats));
				break;
			case SECTION.GLOBAL:
				out.section(SECTION.GLOBAL,
					rebuildGlobalSection(section.payload, section.start, funcImports, stats));
				break;
			case SECTION.ELEMENT:
				out.section(SECTION.ELEMENT,
					rebuildElementSection(section.payload, section.start, funcImports, stats));
				break;
			case SECTION.CUSTOM: {
				const nameLen = readU32(section.payload, 0, section.payload.length, section.start);
				const customName = nameLen.next + nameLen.value <= section.payload.length
					? latin1(section.payload.subarray(nameLen.next, nameLen.next + nameLen.value))
					: '';
				if (customName === 'name') {
					const rewritten = rewriteNameSection(section.payload, section.start,
						funcImports, stats);
					if (rewritten.payload) {
						out.section(SECTION.CUSTOM, rewritten.payload);
					} else {
						stats.droppedSections.push('name');
					}
					break;
				}
				/* Never emit two stamps: a re-emitted module keeps exactly one
				 * (the fresh one appended below), so the section is unique and
				 * the cache can read it without guessing. */
				if (customName === BUDGET_SECTION) {
					stats.replacedStamp = true;
					break;
				}
				out.section(SECTION.CUSTOM, section.payload);
				break;
			}
			default:
				out.section(section.id, section.payload);
				break;
		}
	}
	if (!importSection) {
		// A module with code always has imports in practice (the linux syscall
		// import); a module without an import section would need the new import
		// inserted in order, which this path never takes because there is no
		// import section to append to.
		throw new InstrumentError('module has no import section to extend', -1);
	}
	/* Installation identity: the one part of the output that does not depend on
	 * the input.  Appended last so no existing section index moves. */
	const stamp = stampBytes(emittedRev);
	out.bytes(stamp);
	stats.stampBytes = stamp.length;
	const bytes = out.result();
	const copy = new Uint8Array(bytes.length);
	copy.set(bytes);
	/* Exact accounting: the code splice (insertedBytes), the stamp, and the
	 * new type/import entries (sectionBytes) must add up to the growth. */
	stats.sectionBytes = copy.length - b.length - stats.insertedBytes - stats.stampBytes;
	if (options.validate !== false &&
		typeof WebAssembly.validate === 'function' && !WebAssembly.validate(copy)) {
		throw new InstrumentError(
			'rewritten module does not validate — refusing to emit broken bytes', -1);
	}
	// Compile as well: validate() catches structure, a Module catches encoding
	// limits the validator only reports at compile time.
	try {
		if (options.validate !== false) new WebAssembly.Module(copy);
	} catch (error) {
		throw new InstrumentError('rewritten module does not compile: ' +
			(error && error.message ? error.message : String(error)), -1);
	}
	return {
		bytes: copy,
		loops: stats.loops,
		alreadyInstrumented: false,
		bytesIn: b.length,
		bytesOut: copy.length,
		elapsedMs: elapsed(),
		rev: emittedRev,
		stamp: { tool: 'instrument-budget', rev: emittedRev,
			on: INSTRUMENTER_POLICY.on,
			import: INSTRUMENTER_POLICY.importModule + '.' + INSTRUMENTER_POLICY.importField },
		stats,
	};
}

/** Count `loop` headers without rewriting (same decoder, all bytes copied). */
export function countLoops(input) {
	const b = input instanceof Uint8Array ? input : new Uint8Array(input);
	const sections = parseSections(b);
	const typeSection = sections.find((s) => s.id === SECTION.TYPE);
	const importSection = sections.find((s) => s.id === SECTION.IMPORT);
	const imports = importSection
		? parseImportSection(importSection.payload, importSection.start)
		: { funcImports: 0 };
	const code = sections.find((s) => s.id === SECTION.CODE);
	if (!code) return 0;
	const count = readU32(code.payload, 0, code.payload.length, code.start);
	let loops = 0;
	let p = count.next;
	const sink = new Writer(16);
	const stats = { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] };
	for (let i = 0; i < count.value; i += 1) {
		const size = readU32(code.payload, p, code.payload.length, code.start);
		p = size.next;
		const end = p + size.value;
		let q = p;
		const locals = readU32(code.payload, q, end, code.start);
		q = locals.next + 0;
		for (let k = 0; k < locals.value; k += 1) {
			const n = readU32(code.payload, q, end, code.start);
			q = n.next + 1;
		}
		while (q < end) {
			sink.len = 0;
			const res = copyInstruction(code.payload, q, end, sink, code.start, 0,
				imports.funcImports, stats);
			if (res.loop) loops += 1;
			q = res.next;
		}
		p = end;
	}
	return loops;
}

/* ---- CLI ----------------------------------------------------------------- */

/* Node-only helper for the CLI cross-check; never reached in a browser
 * Worker, so node:child_process is loaded lazily and is not part of the
 * page bundle's dependency graph.  wasm-opt's text form of an 11 MB module is
 * >500 MB, so the loop count goes through a shell pipeline instead of a
 * captured string. */
async function wasmOptLoopCount(file) {
	let spawnSync;
	try {
		({ spawnSync } = await import('node:child_process'));
	} catch (error) {
		return { ok: false, reason: String((error && error.message) || error) };
	}
	const quoted = "'" + String(file).replace(/'/g, "'\\''") + "'";
	for (const flags of ['--all-features', '']) {
		const checked = spawnSync('bash', ['-c',
			'wasm-opt ' + flags + ' --print ' + quoted + ' > /dev/null 2>/tmp/wasm-opt-err'],
			{ encoding: 'utf8' });
		if (checked.status !== 0) continue;
		const counted = spawnSync('bash', ['-c',
			'wasm-opt ' + flags + ' --print ' + quoted + " 2>/dev/null | grep -a -c '(loop'"],
			{ encoding: 'utf8', maxBuffer: 1 << 20 });
		const loops = parseInt(String(counted.stdout || '').trim(), 10);
		if (Number.isInteger(loops) && loops >= 0) return { ok: true, loops };
		return { ok: false, reason: 'wasm-opt loop count failed' };
	}
	return { ok: false, reason: 'wasm-opt could not parse the module' };
}

function countTextLoops(text) {
	const matches = text.match(/\(loop\b/g);
	return matches ? matches.length : 0;
}

async function mainCli(fs) {
	const args = process.argv.slice(2);
	let countOnly = false;
	let input = null;
	let output = null;
	let json = false;
	let crossCheck = true;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === '--count') countOnly = true;
		else if (arg === '--json') json = true;
		else if (arg === '--no-crosscheck') crossCheck = false;
		else if (!input) input = arg;
		else if (!output) output = arg;
		else throw new Error('unexpected argument: ' + arg);
	}
	if (!input) {
		console.error('usage: node ' + process.argv[1] + ' <in.wasm> [out.wasm] [--count] [--json]');
		process.exit(2);
	}
	const bytes = new Uint8Array(fs.readFileSync(input));
	if (countOnly) {
		const loops = countLoops(bytes);
		console.log(JSON.stringify({ file: input, bytes: bytes.length, loops }, null, 1));
		return;
	}
	let result;
	try {
		result = instrumentModule(bytes);
	} catch (error) {
		if (error instanceof InstrumentError) {
			console.error('[instrument-budget] REJECT: ' + error.message);
			if (json) console.log(JSON.stringify({ file: input, rejected: true, reason: error.reason, offset: error.offset }, null, 1));
			process.exit(3);
		}
		throw error;
	}
	let cross = null;
	if (crossCheck && !result.alreadyInstrumented) {
		cross = await wasmOptLoopCount(input);
	}
	const report = {
		file: input,
		out: output || null,
		bytesIn: result.bytesIn,
		bytesOut: result.bytesOut,
		alreadyInstrumented: result.alreadyInstrumented === true,
		loops: result.loops,
		wasmOptLoops: cross && cross.ok ? cross.loops : null,
		wasmOptReason: cross && !cross.ok ? cross.reason : null,
		loopsAgree: cross && cross.ok ? cross.loops === result.loops : null,
		funcRefsShifted: result.stats.funcRefsShifted,
		insertedBytes: result.stats.insertedBytes,
		droppedSections: result.stats.droppedSections || [],
		elapsedMs: result.elapsedMs,
		valid: true,
	};
	if (output) fs.writeFileSync(output, result.bytes);
	if (json) console.log(JSON.stringify(report, null, 1));
	else {
		if (result.alreadyInstrumented) {
			console.log('[instrument-budget] ' + input + ': already instrumented, ' +
				'copying unchanged (' + result.bytesOut + ' bytes)');
		} else
		console.log('[instrument-budget] ' + input + ': ' + result.bytesIn + ' -> ' +
			result.bytesOut + ' bytes, ' + result.loops + ' loops (+' +
			result.stats.insertedBytes + ' B), ' + result.stats.funcRefsShifted +
			' function refs shifted, ' + result.elapsedMs + ' ms' +
			(cross && cross.ok
				? ', wasm-opt agrees: ' + (cross.loops === result.loops ? 'yes' : 'NO (' + cross.loops + ')')
				: '') + (output ? ' -> ' + output : ''));
	}
	if (cross && cross.ok && cross.loops !== result.loops) {
		console.error('[instrument-budget] loop count mismatch: decoder ' +
			result.loops + ' vs wasm-opt ' + cross.loops);
		process.exitCode = 4;
	}
}

/* CLI only.  Kept behind a dynamic import so this module adds no Node builtin
 * to the browser Worker bundle (esbuild would otherwise have to shim it). */
function invokedAsCli() {
	try {
		if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
		const entry = process.argv[1];
		if (!entry) return false;
		if (!/^file:/.test(import.meta.url)) return false;
		return import.meta.url === new URL('file://' + entry).href ||
			import.meta.url.endsWith(entry);
	} catch {
		return false;
	}
}

if (invokedAsCli()) {
	Promise.all([import('node:fs'), import('node:url')]).then(async ([fs, url]) => {
		if (!process.argv[1]) return;
		const entryHref = url.pathToFileURL(process.argv[1]).href;
		if (import.meta.url !== entryHref) return;
		await mainCli(fs.default ?? fs);
	}).catch((error) => {
		console.error('[instrument-budget] fatal: ' + ((error && error.stack) || error));
		process.exitCode = 1;
	});
}