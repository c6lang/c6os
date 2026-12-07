#!/usr/bin/env node
/**
 * tools/x64lang/x87-group-audit.mjs
 *
 * Frequency audit of the x87 `d9 f0..ff` group in one ELF, for S4a'/S4b/S4c/S4d
 * (docs/x64lang-direct-d3-plan.md section S4 and 8.4).
 *
 *   node tools/x64lang/x87-group-audit.mjs <elf> [--json <out.json>] [--md <out.md>]
 *                                          [--verify] [--listing <file>]
 *
 * `--listing <file>` replays a saved `objdump -d <elf>` listing instead of
 * running objdump, so the whole audit (the error is only ever reported by this
 * script, and the bytes always come from the file, never from the listing) can
 * run on a machine with no binutils at all -- which is what lets the CI gate
 * pin these numbers without a toolchain.
 *
 * Why this exists: the direct backend refuses the whole group by name through
 * `X87_TRANS_REG` (src/x64/decode.c6:970) and the refusal carries the name
 * "x87", not the mnemonic. The survey therefore reports a single bucket
 * (`survey refusal x87=N`) and says nothing about *which* members of the group
 * the image actually uses. That is what decides the sub-task order, so it has
 * to be measured, not guessed.
 *
 * What it does, in this order:
 *
 *   1. `objdump -d` the image (raw bytes kept: the group is matched by opcode
 *      bytes, never by mnemonic text) and parse the listing;
 *   2. read the ELF section and symbol tables with no dependency beyond Node;
 *   3. identify every instruction whose opcode is `d9 f0` .. `d9 ff`, map it to
 *      the SDM mnemonic from a built-in 16-entry table, and cross-check the
 *      disassembler's text against that table (a disagreement is reported, not
 *      hidden);
 *   4. name the enclosing body from the symbol table (`.symtab` when the image
 *      still has one, `.dynsym` otherwise -- the musl libc of the image is
 *      stripped, so it is `.dynsym`, and that is printed rather than assumed),
 *      bound the body by the next function symbol the way the lifter does for
 *      a size-0 symbol, and count sites per body and per mnemonic;
 *   5. re-read the instructions out of the file at the section-derived offset
 *      and compare them with the disassembly (no objdump trust), and scan the
 *      executable sections for `d9 f0..ff` byte pairs so the pairs that are
 *      *not* instruction starts are counted instead of silently dropped;
 *   6. print the tables, and write them as JSON and/or Markdown on request.
 *
 * No lifter build, no network, no npm: Node plus the host `objdump`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// the group: D9 F0..FF, in opcode order (SDM vol. 2, "D9 F0+")
// ---------------------------------------------------------------------------

/* `what` is a one-line statement of what the instruction computes; `exact` says
 * whether an x87 model can produce the architecturally exact result without a
 * transcendental model (true) or needs the correctly-rounded 80-bit
 * transcendentals of S4a/S4b/S4c/S4d (false). It is the contract each sub-task
 * inherits, so it lives next to the opcode, not in a separate prose file. */
const GROUP = [
  { op: 0xf0, name: 'f2xm1', what: '2^ST(0) - 1, |ST(0)| <= 1', exact: false },
  { op: 0xf1, name: 'fyl2x', what: 'ST(1) * log2(ST(0))', exact: false },
  { op: 0xf2, name: 'fptan', what: 'tan(ST(0)), pushes 1.0', exact: false },
  { op: 0xf3, name: 'fpatan', what: 'atan2(ST(1), ST(0))', exact: false },
  { op: 0xf4, name: 'fxtract', what: 'split ST(0) into significand + exponent', exact: true },
  { op: 0xf5, name: 'fprem1', what: 'IEEE remainder ST(0) - ST(1)*round(..), C2 flag', exact: true },
  { op: 0xf6, name: 'fdecstp', what: 'TOP = (TOP - 1) & 7', exact: true },
  { op: 0xf7, name: 'fincstp', what: 'TOP = (TOP + 1) & 7', exact: true },
  { op: 0xf8, name: 'fprem', what: 'truncated remainder, C2 flag', exact: true },
  { op: 0xf9, name: 'fyl2xp1', what: 'ST(1) * log2(ST(0) + 1)', exact: false },
  { op: 0xfa, name: 'fsqrt', what: 'correctly rounded square root of ST(0)', exact: true },
  { op: 0xfb, name: 'fsincos', what: 'sin and cos of ST(0), two results', exact: false },
  { op: 0xfc, name: 'frndint', what: 'round ST(0) to integer per the rounding mode', exact: true },
  { op: 0xfd, name: 'fscale', what: 'ST(0) * 2^trunc(ST(1)), exact', exact: true },
  { op: 0xfe, name: 'fsin', what: 'sin(ST(0))', exact: false },
  { op: 0xff, name: 'fcos', what: 'cos(ST(0))', exact: false },
];

const GROUP_BY_OP = new Map(GROUP.map((g) => [g.op, g]));

/* Instruction prefixes that may sit in front of `d9` and still name the same
 * group member (operand/address size, LOCK, the rep group, segment overrides,
 * REX). Kept as a byte set rather than a decoder: only the *offset* of the
 * opcode inside the instruction depends on this. */
const PREFIX_BYTES = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf0, 0xf2, 0xf3]);

const SHF_EXECINSTR = 0x4;
const SHT_PROGBITS = 1;
const SHT_SYMTAB = 2;
const SHT_DYNSYM = 11;
const STT_FUNC = 2;
const SHN_UNDEF = 0;

const TOOL = 'tools/x64lang/x87-group-audit.mjs';
const FORMAT_VERSION = 1;

// ---------------------------------------------------------------------------
// byte / hex helpers
// ---------------------------------------------------------------------------

function hex(v, width = 0) {
  const s = typeof v === 'bigint' ? v.toString(16) : Math.trunc(v).toString(16);
  return width > 0 ? s.padStart(width, '0') : s;
}

function u64(buf, off) {
  return buf.readBigUInt64LE(off);
}

function u32(buf, off) {
  return buf.readUInt32LE(off);
}

function u16(buf, off) {
  return buf.readUInt16LE(off);
}

function hexBytes(buf) {
  const out = [];
  for (const b of buf) out.push(hex(b, 2));
  return out.join(' ');
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// ELF64 reader (section headers + both symbol tables)
// ---------------------------------------------------------------------------

function parseElf(buf, path) {
  if (buf.length < 0x40) throw new Error(`${path}: shorter than an ELF64 header`);
  if (!(buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46))
    throw new Error(`${path}: not an ELF file`);
  if (buf[4] !== 2) throw new Error(`${path}: not ELF64 (EI_CLASS=${buf[4]})`);
  if (buf[5] !== 1) throw new Error(`${path}: not little-endian (EI_DATA=${buf[5]})`);

  const etype = u16(buf, 0x10);
  const shoff = Number(u64(buf, 0x28));
  const shentsize = u16(buf, 0x3a);
  let shnum = u16(buf, 0x3c);
  const shstrndx = u16(buf, 0x3e);
  if (shoff === 0 || shentsize < 0x40)
    throw new Error(`${path}: no usable section header table`);

  const raw = [];
  const count = shnum === 0 ? Number(u64(buf, shoff + 0x20)) : shnum;
  for (let i = 0; i < count; i++) {
    const base = shoff + i * shentsize;
    if (base + 0x40 > buf.length) throw new Error(`${path}: section header ${i} runs past EOF`);
    raw.push({
      index: i,
      nameOff: u32(buf, base),
      type: u32(buf, base + 0x04),
      flags: Number(u64(buf, base + 0x08)),
      addr: Number(u64(buf, base + 0x10)),
      offset: Number(u64(buf, base + 0x18)),
      size: Number(u64(buf, base + 0x20)),
      link: u32(buf, base + 0x28),
      entsize: Number(u64(buf, base + 0x38)),
    });
  }
  shnum = count;

  const strsec = raw[shstrndx];
  function cstr(sec, off) {
    if (sec === undefined) return '';
    let end = sec.offset + off;
    const limit = sec.offset + sec.size;
    while (end < limit && end < buf.length && buf[end] !== 0) end++;
    return buf.toString('latin1', sec.offset + off, end);
  }
  for (const s of raw) s.name = cstr(strsec, s.nameOff);

  const sections = raw;

  function readSymbols(section) {
    const str = sections[section.link];
    const out = [];
    const entsize = section.entsize !== 0 ? section.entsize : 24;
    const n = Math.floor(section.size / entsize);
    for (let i = 0; i < n; i++) {
      const base = section.offset + i * entsize;
      if (base + 24 > buf.length) break;
      const info = buf[base + 4];
      const name = cstr(str, u32(buf, base));
      out.push({
        name,
        type: info & 0x0f,
        bind: info >> 4,
        other: buf[base + 5],
        shndx: u16(buf, base + 6),
        value: Number(u64(buf, base + 8)),
        size: Number(u64(buf, base + 0x10)),
      });
    }
    return out;
  }

  const symtabs = sections.filter((s) => s.type === SHT_SYMTAB);
  const dynsymtabs = sections.filter((s) => s.type === SHT_DYNSYM);
  const symtab = symtabs.length !== 0 ? readSymbols(symtabs[0]) : null;
  const dynsym = dynsymtabs.length !== 0 ? readSymbols(dynsymtabs[0]) : null;

  return {
    path,
    size: buf.length,
    sha256: sha256(buf),
    etype,
    sections,
    symtab,
    dynsym,
    /* The one table the report names bodies from. A static image (or a
     * development build) keeps `.symtab`; every official stripped image --
     * including the image's musl libc -- keeps only `.dynsym`. Saying which one
     * was used is the difference between "named the body" and "guessed". */
    hasSymtab: symtab !== null,
  };
}

function execSections(elf) {
  return elf.sections.filter(
    (s) => (s.flags & SHF_EXECINSTR) !== 0 && s.type === SHT_PROGBITS && s.size !== 0
  );
}

function sectionOf(elf, addr) {
  const secs = execSections(elf);
  for (const s of secs) {
    if (addr >= s.addr && addr < s.addr + s.size) return s;
  }
  return null;
}

/* The file offset of a virtual address, from the section that owns it. This is
 * the objdump-independent half of the byte check: the bytes come from the file,
 * the addresses come from the listing only to say *where* to look. */
function fileOffset(elf, addr) {
  const s = sectionOf(elf, addr);
  if (s === null) return -1;
  return s.offset + (addr - s.addr);
}

// ---------------------------------------------------------------------------
// symbol-based body naming and bounding
// ---------------------------------------------------------------------------

/* Every FUNC symbol of both tables, deduplicated by (value, name), restricted
 * to executable sections. A symbol with size 0 is the normal shape of a stripped
 * musl export (`acosl` is size 0 in the image's libc), so the body end has to
 * come from the *next* symbol at a higher address -- the same rule the lifter
 * uses for a size-0 symbol (lf_next_func_vaddr), which is what makes this
 * audit's bodies the ones the plan splits on. */
function functionSymbols(elf) {
  const out = [];
  const seen = new Set();
  const tables = [];
  if (elf.symtab !== null) tables.push(['symtab', elf.symtab]);
  if (elf.dynsym !== null) tables.push(['dynsym', elf.dynsym]);
  for (const [table, syms] of tables) {
    for (const s of syms) {
      if (s.type !== STT_FUNC || s.shndx === SHN_UNDEF || s.value === 0) continue;
      if (s.name === '' || s.name.charCodeAt(0) === 0) continue;
      const sec = sectionOf(elf, s.value);
      if (sec === null) continue;
      const key = `${s.value}:${s.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name: s.name, value: s.value, size: s.size, table, shndx: s.shndx });
    }
  }
  out.sort((a, b) => a.value - b.value || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/* (name, addr, size, end) for the body that owns `addr`: the greatest function
 * symbol at or below it, bounded by `size` when the symbol carries one and by
 * the next function symbol otherwise. */
function bodyOf(symbols, elf, addr) {
  let lo = -1;
  let hi = symbols.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (symbols[mid].value <= addr) lo = mid;
    else hi = mid;
  }
  const sec = sectionOf(elf, addr);
  const secEnd = sec === null ? addr + 1 : sec.addr + sec.size;
  if (lo < 0) return { name: `sub_${hex(addr, 16)}`, addr, size: 0, end: secEnd, table: 'none' };
  const sym = symbols[lo];
  let end;
  if (sym.size !== 0) {
    end = sym.value + sym.size;
    if (addr >= end) {
      /* Past the symbol's own bytes: not a body, so name it anonymously rather
       * than claim a neighbour's symbol. */
      return {
        name: `sub_${hex(addr, 16)}`,
        addr,
        size: 0,
        end: secEnd,
        table: 'none',
        outside: sym.name,
      };
    }
  } else {
    let next = hi < symbols.length ? symbols[hi].value : secEnd;
    if (next > secEnd) next = secEnd;
    end = next;
  }
  return { name: sym.name, addr: sym.value, size: sym.size, end, table: sym.table };
}

// ---------------------------------------------------------------------------
// disassembly
// ---------------------------------------------------------------------------

const RE_FUNC_HDR = /^([0-9a-f]{16}) <([^>]+)>:$/;
const RE_INSN = /^\s+([0-9a-f]+):\t([0-9a-f ]+?)\s*\t(.*)$/;

function disassemble(path, listing) {
  /* LC_ALL=C keeps the listing (and therefore this parse) locale-independent;
   * the header line objdump prints carries the file format in the locale's
   * words, which is not parsed anyway.  With `--listing` the text is replayed
   * from a file (a previous `objdump -d <elf>` run) and objdump is never
   * spawned; that only changes where the addresses/boundaries come from, the
   * bytes and the mnemonics are still checked against the file and the table. */
  const text = listing !== null
    ? readFileSync(listing, 'utf8')
    : execFileSync('objdump', ['-d', path], {
        encoding: 'utf8',
        maxBuffer: 1 << 30,
        env: { ...process.env, LC_ALL: 'C' },
      });
  const insns = [];
  let label = '';
  for (const line of text.split('\n')) {
    const h = RE_FUNC_HDR.exec(line);
    if (h !== null) {
      /* objdump prints `<sym+0xNN>` when it starts in the middle of a body; the
       * name before the '+' is still the symbol that owns the line. */
      label = h[2].replace(/\+0x[0-9a-f]+$/, '');
      continue;
    }
    const m = RE_INSN.exec(line);
    if (m === null) continue;
    const rawHex = m[2].replace(/\s+/g, '');
    if (rawHex.length < 2 || (rawHex.length & 1) !== 0) continue;
    insns.push({
      addr: parseInt(m[1], 16),
      bytes: Buffer.from(rawHex, 'hex'),
      text: m[3].trim(),
      label,
    });
  }
  return { insns };
}

/* Offset of the `d9` opcode inside an instruction whose prefixes are copied
 * verbatim from the listing; returns -1 when this is not a group member. */
function groupOpcode(insn) {
  const b = insn.bytes;
  let i = 0;
  while (i < b.length) {
    const v = b[i];
    if (PREFIX_BYTES.has(v)) {
      i++;
      continue;
    }
    if (v >= 0x40 && v <= 0x4f) {
      /* REX: only meaningful when it really is a prefix, i.e. when at least two
       * bytes follow it; a lone `0x4?` byte can never be all that is left of a
       * `d9` instruction, so the check below stays sound. */
      i++;
      continue;
    }
    break;
  }
  if (i + 1 >= b.length) return -1;
  if (b[i] !== 0xd9) return -1;
  if (b[i + 1] < 0xf0 || b[i + 1] > 0xff) return -1;
  return i;
}

/* The mnemonic text objdump printed, without operands (`fstp %st(1)` and
 * friends are not in this group, so a bare split is enough). */
function mnemonicText(text) {
  const sp = text.indexOf(' ');
  const t = sp < 0 ? text : text.slice(0, sp);
  return t === '' ? text : t;
}

// ---------------------------------------------------------------------------
// the audit
// ---------------------------------------------------------------------------

function audit(elf, buf, listing = null) {
  const { insns } = disassemble(elf.path, listing);
  const symbols = functionSymbols(elf);

  const sites = [];
  for (const insn of insns) {
    const opat = groupOpcode(insn);
    if (opat < 0) continue;
    const op = insn.bytes[opat + 1];
    const g = GROUP_BY_OP.get(op);
    const body = bodyOf(symbols, elf, insn.addr);
    const text = mnemonicText(insn.text);
    const off = fileOffset(elf, insn.addr);
    const atFile = off >= 0 && off + insn.bytes.length <= buf.length
      ? buf.subarray(off, off + insn.bytes.length)
      : null;
    sites.push({
      addr: insn.addr,
      hex: `0x${hex(insn.addr)}`,
      opcode: `d9 ${hex(op, 2)}`,
      mnemonic: g.name,
      /* objdump's own text, kept for the cross-check and for a reader who wants
       * to see the listing's opinion next to the table's. */
      text,
      text_agrees: text === g.name,
      prefix_len: opat,
      bytes: hexBytes(insn.bytes),
      file_offset: off,
      bytes_match_file: atFile !== null && atFile.equals(insn.bytes),
      body: body.name,
      body_addr: `0x${hex(body.addr)}`,
      body_size: body.size,
      body_end: `0x${hex(body.end)}`,
      body_symbol_table: body.table,
      body_delta: `0x${hex(insn.addr - body.addr)}`,
      objdump_label: insn.label,
      label_agrees: insn.label === '' || insn.label === body.name,
      exact: g.exact,
    });
  }
  sites.sort((a, b) => a.addr - b.addr);

  /* Per-body aggregation, ordered by body address (plan order is address
   * order inside a module, so this is also the order the emitter walks). */
  const byBody = new Map();
  for (const s of sites) {
    let b = byBody.get(s.body_addr);
    if (b === undefined) {
      b = {
        name: s.body,
        addr: s.body_addr,
        size: s.body_size,
        end: s.body_end,
        symbol_table: s.body_symbol_table,
        sites: [],
        mnemonics: new Set(),
      };
      byBody.set(s.body_addr, b);
    }
    b.sites.push(s);
    b.mnemonics.add(s.mnemonic);
  }
  const bodies = [...byBody.values()].sort((a, b) => Number(a.addr) - Number(b.addr));
  for (const b of bodies) {
    b.count = b.sites.length;
    b.first = b.sites[0].mnemonic;
    b.first_addr = b.sites[0].hex;
    b.mnemonic_list = [...b.mnemonics].sort();
    b.addresses = b.sites.map((s) => s.hex);
  }

  /* Per-mnemonic aggregation over all 16 members, zeros included: "which
   * mnemonics never appear" is part of the answer, not an omission. */
  const byMnemonic = new Map();
  for (const g of GROUP) {
    byMnemonic.set(g.name, {
      mnemonic: g.name,
      opcode: `d9 ${hex(g.op, 2)}`,
      what: g.what,
      exact: g.exact,
      sites: 0,
      bodies: [],
      addresses: [],
    });
  }
  for (const s of sites) {
    const e = byMnemonic.get(s.mnemonic);
    e.sites++;
    e.addresses.push(s.hex);
    if (!e.bodies.includes(s.body)) e.bodies.push(s.body);
  }
  const mnemonics = [...byMnemonic.values()];

  /* Raw byte scan of the executable sections: every `d9 f0..ff` pair, and how
   * many of those pairs are instruction starts. The difference is the price of
   * a byte search without a decoder, and it is reported, not swept up. */
  const rawPairs = [];
  for (const sec of execSections(elf)) {
    const end = sec.offset + sec.size;
    for (let off = sec.offset; off + 1 < end; off++) {
      if (buf[off] !== 0xd9) continue;
      const n = buf[off + 1];
      if (n < 0xf0 || n > 0xff) continue;
      rawPairs.push({ addr: sec.addr + (off - sec.offset), opcode: `d9 ${hex(n, 2)}` });
    }
  }
  const siteAddrs = new Set(sites.map((s) => s.addr));
  const rawNotInsn = rawPairs.filter((p) => !siteAddrs.has(p.addr));
  const rawInsideInsn = rawNotInsn.filter((p) => {
    /* A pair that is not an instruction start but does fall inside one is an
     * operand; the rest is data or padding. Both are reported by count. */
    for (const insn of insns) {
      if (insn.addr <= p.addr && p.addr < insn.addr + insn.bytes.length) return true;
    }
    return false;
  });
  const rawNotInInsn = rawNotInsn.filter((p) => !rawInsideInsn.includes(p));

  const absent = mnemonics.filter((m) => m.sites === 0).map((m) => m.mnemonic);

  return {
    tool: TOOL,
    format: FORMAT_VERSION,
    input: {
      path: elf.path,
      size: elf.size,
      sha256: elf.sha256,
      type: elf.etype === 3 ? 'ET_DYN' : elf.etype === 2 ? 'ET_EXEC' : `ET_${elf.etype}`,
      has_symtab: elf.hasSymtab,
      /* Which table named the bodies: the answer for the image's libc is
       * `.dynsym` (stripped), which is exactly why a `.symtab` cross-check is a
       * fallback here and not the primary source. */
      symbol_table: elf.hasSymtab ? '.symtab' : '.dynsym',
      function_symbols: symbols.length,
    },
    group: { opcodes: GROUP.length, members: GROUP.map((g) => `${hex(g.op, 2)} ${g.name}`) },
    totals: {
      sites: sites.length,
      bodies: bodies.length,
      mnemonics_present: mnemonics.filter((m) => m.sites !== 0).length,
      mnemonics_absent: absent,
      exact_sites: sites.filter((s) => s.exact).length,
      transcendental_sites: sites.filter((s) => !s.exact).length,
    },
    mnemonics,
    bodies,
    instructions: sites,
    raw_scan: {
      group_byte_pairs: rawPairs.length,
      instruction_starts: sites.length,
      inside_another_instruction: rawInsideInsn.length,
      data_or_padding: rawNotInInsn.length,
      not_instruction_starts: rawNotInsn.map((p) => ({
        addr: `0x${hex(p.addr)}`,
        opcode: p.opcode,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// self-checks (--verify)
// ---------------------------------------------------------------------------

function verify(report) {
  let count = 0;
  const failures = [];
  function ok(cond, what) {
    count++;
    if (cond) process.stdout.write(`ok ${String(count).padStart(2, '0')}: ${what}\n`);
    else {
      process.stdout.write(`FAIL ${String(count).padStart(2, '0')}: ${what}\n`);
      failures.push(what);
    }
  }

  const ins = report.instructions;
  ok(report.group.opcodes === 16, 'the group has 16 members (d9 f0 .. d9 ff)');
  ok(report.totals.sites === ins.length, 'per-mnemonic site total equals the instruction list');
  ok(
    report.mnemonics.reduce((n, m) => n + m.sites, 0) === ins.length,
    'the 16 rows of the mnemonic table sum to the site count'
  );
  ok(
    report.bodies.reduce((n, b) => n + b.count, 0) === ins.length,
    'the body rows sum to the site count'
  );
  ok(
    ins.every((s) => s.bytes_match_file),
    'every site re-reads from the file byte-for-byte (no objdump trust)'
  );
  ok(
    ins.every((s) => s.text_agrees),
    'objdump names every site the way the opcode table does'
  );
  ok(
    ins.every((s) => Number(s.addr) < Number(s.body_end)),
    'every site lies inside the body that owns it'
  );
  ok(
    ins.every((s) => s.body_delta !== undefined && s.file_offset > 0),
    'every site has a body offset and a file offset'
  );
  ok(new Set(ins.map((s) => s.addr)).size === ins.length, 'no site is counted twice');
  ok(
    ins.every((s) => /^d9 f[0-9a-f]$/.test(s.opcode)) &&
      ins.every((s) => s.bytes.split(' ').includes('d9')),
    'every site carries a d9 f0..ff opcode in its raw bytes'
  );
  ok(
    report.raw_scan.group_byte_pairs >= report.raw_scan.instruction_starts,
    'the raw scan finds at least as many byte pairs as there are instructions'
  );
  ok(
    report.raw_scan.inside_another_instruction + report.raw_scan.data_or_padding ===
      report.raw_scan.not_instruction_starts.length,
    'the non-instruction raw pairs are accounted for one by one'
  );
  ok(
    report.totals.bodies === report.bodies.length,
    'the body count in the totals is the number of body rows'
  );

  if (failures.length !== 0) {
    process.stdout.write(`verify FAILED: ${failures.length}/${count} assertions\n`);
    return 1;
  }
  process.stdout.write(`verify ok: ${count} assertions\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function pad(s, n) {
  return String(s).padEnd(n, ' ');
}

function padStart(s, n) {
  return String(s).padStart(n, ' ');
}

function renderSiteTable(report) {
  const out = [];
  out.push(
    `${pad('address', 12)} ${pad('opcode', 6)} ${pad('mnemonic', 9)} ${pad('body', 14)} ${padStart('+body', 6)}  bytes`
  );
  for (const s of report.instructions) {
    out.push(
      `${pad(s.hex, 12)} ${pad(s.opcode, 6)} ${pad(s.mnemonic, 9)} ${pad(s.body, 14)} ${padStart(
        s.body_delta,
        6
      )}  ${s.bytes}`
    );
  }
  return out.join('\n');
}

function renderMnemonicTable(report) {
  const out = [];
  out.push(
    `${pad('mnemonic', 9)} ${pad('opcode', 6)} ${padStart('sites', 5)} ${padStart('bodies', 6)}  exact  bodies`
  );
  for (const m of report.mnemonics) {
    out.push(
      `${pad(m.mnemonic, 9)} ${pad(m.opcode, 6)} ${padStart(m.sites, 5)} ${padStart(
        m.bodies.length,
        6
      )}  ${m.exact ? 'yes  ' : 'no   '}  ${m.bodies.join(', ') || '-'}`
    );
  }
  return out.join('\n');
}

function renderBodyTable(report) {
  const out = [];
  out.push(
    `${pad('body', 14)} ${pad('address', 12)} ${padStart('sites', 5)}  first     mnemonics`
  );
  for (const b of report.bodies) {
    out.push(
      `${pad(b.name, 14)} ${pad(b.addr, 12)} ${padStart(b.count, 5)}  ${pad(
        `${b.first}@${b.first_addr}`,
        22
      )}  ${b.mnemonic_list.join(', ')}`
    );
  }
  return out.join('\n');
}

function reportText(report) {
  const r = report;
  const out = [];
  out.push(`input ${r.input.path}`);
  out.push(
    `      ${r.input.type} ${r.input.size} bytes sha256=${r.input.sha256.slice(0, 16)}… ` +
      `symtab=${r.input.has_symtab ? 'yes' : 'no'} names-from=${r.input.symbol_table} ` +
      `function-symbols=${r.input.function_symbols}`
  );
  out.push('');
  out.push('per mnemonic (d9 f0..ff, all 16 members)');
  out.push(renderMnemonicTable(r));
  out.push('');
  out.push(
    `totals: ${r.totals.sites} sites in ${r.totals.bodies} bodies; ` +
      `${r.totals.exact_sites} exactly computable, ${r.totals.transcendental_sites} transcendental; ` +
      `absent: ${r.totals.mnemonics_absent.join(', ')}`
  );
  out.push('');
  out.push('per body');
  out.push(renderBodyTable(r));
  out.push('');
  out.push('sites');
  out.push(renderSiteTable(r));
  out.push('');
  out.push(
    `raw byte scan: ${r.raw_scan.group_byte_pairs} \`d9 f0..ff\` pairs in the executable sections, ` +
      `${r.raw_scan.instruction_starts} of them instruction starts, ` +
      `${r.raw_scan.inside_another_instruction} operand bytes, ` +
      `${r.raw_scan.data_or_padding} data/padding`
  );
  return out.join('\n');
}

function renderMarkdown(report) {
  const r = report;
  const out = [];
  out.push(`<!-- generated by ${TOOL} from ${r.input.path} (sha256 ${r.input.sha256}) -->`);
  out.push('');
  out.push(`Input \`${r.input.path}\`: ${r.input.type}, ${r.input.size} bytes, ` +
    `sha256 \`${r.input.sha256}\`, bodies named from \`${r.input.symbol_table}\` ` +
    `(${r.input.function_symbols} function symbols).`);
  out.push('');
  out.push('| mnemonic | opcode | sites | bodies | exact | bodies |');
  out.push('|---|---|---:|---:|:--:|---|');
  for (const m of r.mnemonics) {
    out.push(
      `| \`${m.mnemonic}\` | \`${m.opcode}\` | ${m.sites} | ${m.bodies.length} | ` +
        `${m.exact ? 'yes' : 'no'} | ${m.bodies.map((b) => `\`${b}\``).join(', ') || '—'} |`
    );
  }
  out.push('');
  out.push(`Total: **${r.totals.sites} sites** in **${r.totals.bodies} bodies**; ` +
    `${r.totals.exact_sites} exactly computable, ${r.totals.transcendental_sites} transcendental. ` +
    `Never appear: ${r.totals.mnemonics_absent.map((m) => `\`${m}\``).join(', ')}.`);
  out.push('');
  out.push('| body | address | sites | first site | mnemonics |');
  out.push('|---|---|---:|---|---|');
  for (const b of r.bodies) {
    out.push(
      `| \`${b.name}\` | \`${b.addr}\` | ${b.count} | \`${b.first}@${b.first_addr}\` | ` +
        `${b.mnemonic_list.map((m) => `\`${m}\``).join(', ')} |`
    );
  }
  out.push('');
  out.push('| address | opcode | mnemonic | body | +body | bytes |');
  out.push('|---|---|---|---|---:|---|');
  for (const s of r.instructions) {
    out.push(
      `| \`${s.hex}\` | \`${s.opcode}\` | \`${s.mnemonic}\` | \`${s.body}\` | ` +
        `\`${s.body_delta}\` | \`${s.bytes}\` |`
    );
  }
  out.push('');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function usage() {
  return (
    'usage:\n' +
    `  node ${TOOL} <elf> [--json <out.json>] [--md <out.md>] [--verify] [--quiet]\n` +
    `  node ${TOOL} <elf> --listing <objdump-d.txt> [--json <out.json>] [--md <out.md>]\n` +
    '                    [--verify] [--quiet]   (offline: objdump is not run)\n'
  );
}

function main(argv) {
  const args = argv.slice();
  let jsonPath = '';
  let mdPath = '';
  let listingPath = null;
  let verifyOnly = false;
  let quiet = false;
  let input = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json' || a === '--md' || a === '--listing') {
      const v = args[i + 1];
      if (v === undefined) throw new Error(`${a} needs a path`);
      if (a === '--json') jsonPath = v;
      else if (a === '--md') mdPath = v;
      else listingPath = v;
      i++;
    } else if (a === '--verify') verifyOnly = true;
    else if (a === '--quiet') quiet = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(usage());
      return 0;
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (input === '') input = a;
    else throw new Error(`more than one input: ${input} and ${a}`);
  }
  if (input === '') throw new Error('no input ELF given');

  const buf = readFileSync(input);
  const elf = parseElf(buf, input);
  const report = audit(elf, buf, listingPath);

  if (!quiet) process.stdout.write(`${reportText(report)}\n`);
  if (jsonPath !== '') writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  if (mdPath !== '') writeFileSync(mdPath, `${renderMarkdown(report)}\n`);
  if (jsonPath !== '') process.stdout.write(`wrote ${jsonPath}\n`);
  if (mdPath !== '') process.stdout.write(`wrote ${mdPath}\n`);
  if (verifyOnly) {
    if (!quiet) process.stdout.write('\n');
    return verify(report);
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`x87-group-audit: ${e && e.message ? e.message : e}\n`);
  if (e && e.message && /^(unknown option|no input|more than one|.* needs a path)/.test(e.message)) {
    process.stderr.write(usage());
  }
  process.exitCode = 2;
}
