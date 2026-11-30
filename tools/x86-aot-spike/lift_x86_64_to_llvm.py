#!/usr/bin/env python3
"""Bounded static x86_64 -> LLVM IR lifter (feasibility spike).

This is deliberately NOT a general binary translator.  The supported
input is the intersection of what the two guests in guest/ need:

  * static ET_EXEC x86-64 ELF, entry symbol `_start`, every PT_LOAD
    virtual address below 4 GiB (so wasm32 linear memory can hold it);
  * integer instructions mov/movabs, lea with a lift-time constant
    address (RIP-relative or absolute), add, sub, inc, dec, xor, and,
    or, cmp, test, direct jcc/jmp, syscall, ret, nop, endbr64;
  * memory operands only with no base/index register (absolute) or with
    a RIP base, and only inside the embedded guest-memory window.

Everything else is a hard error that names the faulting instruction.
There are no calls, no PIE/relocations, no SSE/x87, no TLS/FS/GS, no
indirect jumps, no self-modifying code, no signal/syscall ABI recovery.

It emits LLVM IR for wasm32.  Guest memory is a single global byte array;
run_wasm.mjs maps guest addresses into it through the exported
guest_base() function.  Syscalls become calls to an imported `syscall`
function whose arguments are the x86-64 Linux syscall register values.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
from dataclasses import dataclass

try:
    from capstone import CS_ARCH_X86, CS_MODE_64, Cs
    from capstone.x86 import X86_OP_IMM, X86_OP_MEM, X86_OP_REG, X86_REG_RIP
except ImportError:  # pragma: no cover - environment check
    sys.exit("capstone is required: python3 -m pip install capstone")


MAX_WINDOW = 16 * 1024 * 1024
MAX_INSTRUCTIONS = 8000
PAGE = 0x1000


class LiftError(Exception):
    pass


@dataclass
class Segment:
    vaddr: int
    memsz: int
    filesz: int
    offset: int
    flags: int


@dataclass
class Elf:
    path: str
    data: bytes
    entry: int
    segments: list[Segment]

    @property
    def window_base(self) -> int:
        return min(s.vaddr for s in self.segments) & ~(PAGE - 1)

    @property
    def window_end(self) -> int:
        return max(s.vaddr + s.memsz for s in self.segments)

    @property
    def window_size(self) -> int:
        return self.window_end - self.window_base

    def read_vaddr(self, addr: int, size: int) -> bytes:
        for seg in self.segments:
            if seg.vaddr <= addr < seg.vaddr + seg.filesz:
                off = seg.offset + (addr - seg.vaddr)
                avail = seg.vaddr + seg.filesz - addr
                return self.data[off:off + min(size, avail)]
        return b""


def load_elf(path: str) -> Elf:
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != b"\x7fELF":
        raise LiftError(f"{path}: not an ELF file")
    if data[4] != 2 or data[5] != 1:
        raise LiftError(f"{path}: need ELF64 little-endian")
    (e_type, e_machine, _e_version, e_entry, e_phoff, _e_shoff, _e_flags,
     _e_ehsize, e_phentsize, e_phnum, *_rest) = struct.unpack_from(
        "<HHIQQQIHHHHHH", data, 16)
    if e_machine != 62:
        raise LiftError(f"{path}: need x86-64 (e_machine={e_machine})")
    if e_type != 2:
        raise LiftError(f"{path}: need ET_EXEC (static non-PIE); ET_DYN needs "
                        f"load-bias/relocation support, which is out of scope")
    segments = []
    for i in range(e_phnum):
        p_type, p_flags, p_offset, p_vaddr, _p_paddr, p_filesz, p_memsz, _p_align = \
            struct.unpack_from("<IIQQQQQQ", data, e_phoff + i * e_phentsize)
        if p_type == 1:  # PT_LOAD
            segments.append(Segment(p_vaddr, p_memsz, p_filesz, p_offset, p_flags))
    if not segments:
        raise LiftError(f"{path}: no PT_LOAD segments")
    elf = Elf(path, data, e_entry, segments)
    if elf.window_end >= 1 << 32:
        raise LiftError(f"{path}: PT_LOAD window ends above 4 GiB "
                        f"(0x{elf.window_end:x}); wasm32 cannot address it")
    if elf.window_size > MAX_WINDOW:
        raise LiftError(f"{path}: {elf.window_size} byte window exceeds the "
                        f"{MAX_WINDOW} byte embed limit of this spike")
    return elf


REGISTERS = {}
for _base, _names in {
    "rax": ["rax", "eax", "ax", "al"],
    "rbx": ["rbx", "ebx", "bx", "bl"],
    "rcx": ["rcx", "ecx", "cx", "cl"],
    "rdx": ["rdx", "edx", "dx", "dl"],
    "rsi": ["rsi", "esi", "si", "sil"],
    "rdi": ["rdi", "edi", "di", "dil"],
    "rbp": ["rbp", "ebp", "bp", "bpl"],
    "rsp": ["rsp", "esp", "sp", "spl"],
}.items():
    for _i, _name in enumerate(_names):
        REGISTERS[_name] = (_base, 8 >> _i)
for _n in range(8, 16):
    REGISTERS[f"r{_n}"] = (f"r{_n}", 8)
    REGISTERS[f"r{_n}d"] = (f"r{_n}", 4)
    REGISTERS[f"r{_n}w"] = (f"r{_n}", 2)
    REGISTERS[f"r{_n}b"] = (f"r{_n}", 1)

JCC = {
    "je", "jz", "jne", "jnz", "js", "jns", "jb", "jc", "jnae", "jae",
    "jnb", "jnc", "jbe", "jna", "ja", "jnbe", "jl", "jnge", "jge", "jnl",
    "jle", "jng", "jg", "jnle", "jo", "jno",
}


def bits(width: int) -> int:
    return width * 8


def mask(width: int) -> int:
    return (1 << bits(width)) - 1


class Emitter:
    def __init__(self, elf: Elf, md: Cs):
        self.elf = elf
        self.md = md
        self.lines: list[str] = []
        self.tmpn = 0
        self.cur = None

    # ---- small helpers -------------------------------------------------
    def emit(self, line: str) -> None:
        self.lines.append(line)

    def tmp(self) -> str:
        self.tmpn += 1
        return f"%t{self.tmpn}"

    def tmp_expr(self, expr: str) -> str:
        t = self.tmp()
        self.emit(f"  {t} = {expr}")
        return t

    def load_reg(self, name: str) -> str:
        return self.tmp_expr(f"load i64, ptr %{name}, align 8")

    def set_flag(self, name: str, value: str) -> None:
        self.emit(f"  store i1 {value}, ptr %{name}, align 1")

    def load_flag(self, name: str) -> str:
        return self.tmp_expr(f"load i1, ptr %{name}, align 1")

    @staticmethod
    def scalar(value: str, width: int) -> str:
        """Strip a leading `iN ` type from a constant operand, if present."""
        prefix = f"i{bits(width)} "
        return value[len(prefix):] if value.startswith(prefix) else value

    def set_reg(self, op, value: str, width: int) -> None:
        name = self.md.reg_name(op.reg)
        canon, natural = REGISTERS.get(name, (None, None))
        if canon is None:
            raise LiftError(f"unsupported register {name}")
        if width != natural:
            raise LiftError(f"register width mismatch for {name}: {width} vs {natural}")
        value = self.scalar(value, width)
        if width == 8:
            self.emit(f"  store i64 {value}, ptr %{canon}, align 8")
        elif width == 4:
            v = self.tmp_expr(f"zext i32 {value} to i64")
            self.emit(f"  store i64 {v}, ptr %{canon}, align 8")
        elif width in (1, 2):
            old = self.load_reg(canon)
            keep = mask(8) ^ mask(width)
            kept = self.tmp_expr(f"and i64 {old}, {keep}")
            wide = self.tmp_expr(f"zext i{bits(width)} {value} to i64")
            merged = self.tmp_expr(f"or i64 {kept}, {wide}")
            self.emit(f"  store i64 {merged}, ptr %{canon}, align 8")
        else:
            raise LiftError(f"unsupported store width {width}")

    # ---- operands ------------------------------------------------------
    def compute_ea(self, op) -> int:
        m = op.mem
        if getattr(m, "segment", 0):
            raise LiftError("segment-relative (TLS) memory operand is out of scope")
        if m.index:
            raise LiftError("indexed memory operand is out of scope")
        base = self.md.reg_name(m.base) if m.base else None
        if base == "rip":
            addr = self.cur.address + self.cur.size + m.disp
        elif base is None:
            addr = m.disp
        else:
            raise LiftError(f"register-indirect memory operand ({base}) is out of scope")
        addr &= 0xFFFFFFFFFFFFFFFF
        if addr >= 1 << 32:
            raise LiftError(f"guest address 0x{addr:x} does not fit in wasm32")
        return addr

    def guest_ptr(self, addr: int, size: int) -> str:
        lo = self.elf.window_base
        hi = lo + self.elf.window_size
        if addr < lo or addr + size > hi:
            raise LiftError(
                f"memory access 0x{addr:x}+{size} outside embedded guest window "
                f"0x{lo:x}..0x{hi:x}")
        off = addr - lo
        return self.tmp_expr(f"getelementptr i8, ptr @guest_mem, i32 {off}")

    def load_guest(self, addr: int, width: int) -> str:
        # volatile: guest memory is shared with the host/runtime, so LLVM must
        # not constant-fold loads out of the embedded initial image.  Without
        # this, a loop trip count stored in .data was folded to a constant and
        # the whole benchmark loop disappeared at -O2.
        ptr = self.guest_ptr(addr, width)
        return self.tmp_expr(f"load volatile i{bits(width)}, ptr {ptr}, align 1")

    def store_guest(self, addr: int, width: int, value: str) -> None:
        ptr = self.guest_ptr(addr, width)
        value = self.scalar(value, width)
        self.emit(f"  store volatile i{bits(width)} {value}, ptr {ptr}, align 1")

    def operand_value(self, op, width: int) -> str:
        if op.type == X86_OP_REG:
            raw = self.load_reg(REGISTERS[self.md.reg_name(op.reg)][0])
            if width == 8:
                return raw
            return self.tmp_expr(f"trunc i64 {raw} to i{bits(width)}")
        if op.type == X86_OP_IMM:
            return f"i{bits(width)} {op.imm & mask(width)}"
        if op.type == X86_OP_MEM:
            return self.load_guest(self.compute_ea(op), width)
        raise LiftError(f"unsupported operand type {op.type}")

    # ---- flags ---------------------------------------------------------
    def flags_add(self, a: str, b: str, res: str, width: int) -> None:
        n = bits(width)
        self.set_flag("zf", self.tmp_expr(f"icmp eq i{n} {res}, 0"))
        self.set_flag("sf", self.tmp_expr(f"icmp slt i{n} {res}, 0"))
        self.set_flag("cf", self.tmp_expr(f"icmp ult i{n} {res}, {a}"))
        x1 = self.tmp_expr(f"xor i{n} {a}, {res}")
        x2 = self.tmp_expr(f"xor i{n} {b}, {res}")
        x3 = self.tmp_expr(f"and i{n} {x1}, {x2}")
        self.set_flag("of", self.tmp_expr(f"icmp slt i{n} {x3}, 0"))

    def flags_sub(self, a: str, b: str, res: str, width: int) -> None:
        n = bits(width)
        self.set_flag("zf", self.tmp_expr(f"icmp eq i{n} {res}, 0"))
        self.set_flag("sf", self.tmp_expr(f"icmp slt i{n} {res}, 0"))
        self.set_flag("cf", self.tmp_expr(f"icmp ult i{n} {a}, {b}"))
        x1 = self.tmp_expr(f"xor i{n} {a}, {b}")
        x2 = self.tmp_expr(f"xor i{n} {a}, {res}")
        x3 = self.tmp_expr(f"and i{n} {x1}, {x2}")
        self.set_flag("of", self.tmp_expr(f"icmp slt i{n} {x3}, 0"))

    def flags_logic(self, res: str, width: int) -> None:
        n = bits(width)
        self.set_flag("zf", self.tmp_expr(f"icmp eq i{n} {res}, 0"))
        self.set_flag("sf", self.tmp_expr(f"icmp slt i{n} {res}, 0"))
        self.set_flag("cf", "false")
        self.set_flag("of", "false")

    def flags_incdec(self, a: str, res: str, width: int, is_inc: bool) -> None:
        n = bits(width)
        self.set_flag("zf", self.tmp_expr(f"icmp eq i{n} {res}, 0"))
        self.set_flag("sf", self.tmp_expr(f"icmp slt i{n} {res}, 0"))
        edge = (1 << (n - 1)) - 1 if is_inc else -(1 << (n - 1))
        self.set_flag("of", self.tmp_expr(f"icmp eq i{n} {a}, {edge}"))

    # ---- conditions ----------------------------------------------------
    def not1(self, v: str) -> str:
        return self.tmp_expr(f"xor i1 {v}, true")

    def cond(self, mnemonic: str) -> str:
        if mnemonic in ("je", "jz"):
            return self.load_flag("zf")
        if mnemonic in ("jne", "jnz"):
            return self.not1(self.load_flag("zf"))
        if mnemonic == "js":
            return self.load_flag("sf")
        if mnemonic == "jns":
            return self.not1(self.load_flag("sf"))
        if mnemonic in ("jb", "jc", "jnae"):
            return self.load_flag("cf")
        if mnemonic in ("jae", "jnb", "jnc"):
            return self.not1(self.load_flag("cf"))
        if mnemonic in ("jbe", "jna"):
            return self.tmp_expr(f"or i1 {self.load_flag('cf')}, {self.load_flag('zf')}")
        if mnemonic in ("ja", "jnbe"):
            return self.tmp_expr(f"and i1 {self.not1(self.load_flag('cf'))}, "
                                 f"{self.not1(self.load_flag('zf'))}")
        if mnemonic in ("jl", "jnge"):
            return self.tmp_expr(f"xor i1 {self.load_flag('sf')}, {self.load_flag('of')}")
        if mnemonic in ("jge", "jnl"):
            return self.tmp_expr(f"icmp eq i1 {self.load_flag('sf')}, {self.load_flag('of')}")
        if mnemonic in ("jle", "jng"):
            neq = self.tmp_expr(f"xor i1 {self.load_flag('sf')}, {self.load_flag('of')}")
            return self.tmp_expr(f"or i1 {self.load_flag('zf')}, {neq}")
        if mnemonic in ("jg", "jnle"):
            eq = self.tmp_expr(f"icmp eq i1 {self.load_flag('sf')}, {self.load_flag('of')}")
            return self.tmp_expr(f"and i1 {self.not1(self.load_flag('zf'))}, {eq}")
        if mnemonic == "jo":
            return self.load_flag("of")
        if mnemonic == "jno":
            return self.not1(self.load_flag("of"))
        raise LiftError(f"unsupported condition {mnemonic} (parity flag not modeled)")

    # ---- instruction emission -----------------------------------------
    def emit_instruction(self, ins) -> None:
        self.cur = ins
        m = ins.mnemonic
        ops = ins.operands

        # Control-flow terminators are emitted by emit_block().
        if m in ("ret", "jmp") or m in JCC:
            return

        if m in ("nop", "endbr64", "endbr32"):
            return

        if m == "syscall":
            nr = self.load_reg("rax")
            args = [self.load_reg(r) for r in ("rdi", "rsi", "rdx", "r10", "r8", "r9")]
            res = self.tmp()
            self.emit(f"  {res} = call i64 @syscall(i64 {nr}, " +
                      ", ".join(f"i64 {a}" for a in args) + ")")
            self.emit(f"  store i64 {res}, ptr %rax, align 8")
            return

        if m in ("mov", "movabs"):
            if len(ops) != 2:
                raise LiftError(f"{m} with {len(ops)} operands")
            dst, src = ops
            if dst.type == X86_OP_REG:
                width = dst.size
                value = self.operand_value(src, width)
                self.set_reg(dst, value, width)
                return
            if dst.type == X86_OP_MEM:
                width = dst.size
                if src.type == X86_OP_IMM:
                    value = f"i{bits(width)} {src.imm & mask(width)}"
                else:
                    value = self.operand_value(src, width)
                self.store_guest(self.compute_ea(dst), width, value)
                return
            raise LiftError(f"unsupported {m} destination")

        if m == "lea":
            if len(ops) != 2 or ops[0].type != X86_OP_REG or ops[1].type != X86_OP_MEM:
                raise LiftError("unsupported lea form")
            dst, src = ops
            addr = self.compute_ea(src)
            width = dst.size
            if width > 8:
                raise LiftError("unsupported lea width")
            self.set_reg(dst, f"i{bits(width)} {addr & mask(width)}", width)
            return

        if m in ("add", "sub", "xor", "and", "or", "cmp", "test"):
            if len(ops) != 2:
                raise LiftError(f"{m} with {len(ops)} operands")
            dst, src = ops
            width = dst.size if dst.type in (X86_OP_REG, X86_OP_MEM) else src.size
            a = self.operand_value(dst, width)
            b = self.operand_value(src, width)
            n = bits(width)
            if m == "add":
                res = self.tmp_expr(f"add i{n} {a}, {b}")
                if dst.type == X86_OP_REG:
                    self.set_reg(dst, res, width)
                else:
                    self.store_guest(self.compute_ea(dst), width, res)
                self.flags_add(a, b, res, width)
            elif m == "sub":
                res = self.tmp_expr(f"sub i{n} {a}, {b}")
                if dst.type == X86_OP_REG:
                    self.set_reg(dst, res, width)
                else:
                    self.store_guest(self.compute_ea(dst), width, res)
                self.flags_sub(a, b, res, width)
            elif m in ("xor", "and", "or", "test"):
                opname = {"xor": "xor", "and": "and", "or": "or", "test": "and"}[m]
                res = self.tmp_expr(f"{opname} i{n} {a}, {b}")
                if m != "test":
                    if dst.type == X86_OP_REG:
                        self.set_reg(dst, res, width)
                    else:
                        self.store_guest(self.compute_ea(dst), width, res)
                self.flags_logic(res, width)
            elif m == "cmp":
                res = self.tmp_expr(f"sub i{n} {a}, {b}")
                self.flags_sub(a, b, res, width)
            return

        if m in ("inc", "dec"):
            if len(ops) != 1:
                raise LiftError(f"{m} with {len(ops)} operands")
            dst = ops[0]
            width = dst.size
            a = self.operand_value(dst, width)
            n = bits(width)
            res = self.tmp_expr(f"{'add' if m == 'inc' else 'sub'} i{n} {a}, 1")
            if dst.type == X86_OP_REG:
                self.set_reg(dst, res, width)
            else:
                self.store_guest(self.compute_ea(dst), width, res)
            self.flags_incdec(a, res, width, m == "inc")
            return

        raise LiftError(f"unsupported instruction `{m} {ins.op_str}`")

    def emit_block(self, ins, successors: dict[int, list[int]]) -> None:
        self.cur = ins
        self.emit(f"L{ins.address:x}:")
        try:
            self.emit_instruction(ins)
        except LiftError as e:
            raw = ins.bytes.hex()
            raise LiftError(
                f"at 0x{ins.address:x} [{raw}] `{ins.mnemonic} {ins.op_str}`: {e}") from e
        succ = successors[ins.address]
        m = ins.mnemonic
        if m == "ret":
            self.emit("  ret void")
        elif m == "jmp":
            self.emit(f"  br label %L{succ[0]:x}")
        elif m in JCC:
            c = self.cond(m)
            self.emit(f"  br i1 {c}, label %L{succ[0]:x}, label %L{succ[1]:x}")
        else:
            if not succ:
                raise LiftError(f"0x{ins.address:x}: no fall-through block")
            self.emit(f"  br label %L{succ[0]:x}")


def decode_function(md: Cs, elf: Elf) -> list:
    insns = []
    addr = elf.entry
    while True:
        if len(insns) >= MAX_INSTRUCTIONS:
            raise LiftError(f"more than {MAX_INSTRUCTIONS} instructions from entry")
        blob = elf.read_vaddr(addr, 16)
        if not blob:
            raise LiftError(f"decode ran past the file-backed part of PT_LOAD at 0x{addr:x}")
        one = list(md.disasm(blob, addr, count=1))
        if not one:
            raise LiftError(f"cannot decode x86-64 instruction at 0x{addr:x} "
                            f"(bytes: {blob.hex()})")
        ins = one[0]
        insns.append(ins)
        if ins.mnemonic == "ret":
            break
        addr += ins.size
    return insns


def build_successors(insns: list) -> dict[int, list[int]]:
    by_addr = {ins.address: ins for ins in insns}
    succ = {}
    for ins in insns:
        nxt = ins.address + ins.size
        m = ins.mnemonic
        if m == "ret":
            succ[ins.address] = []
        elif m == "jmp":
            target = ins.operands[0].imm
            if target not in by_addr:
                raise LiftError(f"0x{ins.address:x}: jmp target 0x{target:x} "
                                f"outside the decoded entry function")
            succ[ins.address] = [target]
        elif m in JCC:
            target = ins.operands[0].imm
            if target not in by_addr:
                raise LiftError(f"0x{ins.address:x}: branch target 0x{target:x} "
                                f"outside the decoded entry function")
            if nxt not in by_addr:
                raise LiftError(f"0x{ins.address:x}: fall-through 0x{nxt:x} not decoded")
            succ[ins.address] = [target, nxt]
        else:
            if nxt not in by_addr:
                raise LiftError(f"0x{ins.address:x}: fall-through 0x{nxt:x} not decoded")
            succ[ins.address] = [nxt]
    return succ


def reachable_order(entry: int, succ: dict[int, list[int]]) -> list[int]:
    seen, order, stack = set(), [], [entry]
    while stack:
        a = stack.pop()
        if a in seen:
            continue
        seen.add(a)
        order.append(a)
        for s in succ[a]:
            if s not in seen:
                stack.append(s)
    return order


def c_string_literal(blob: bytes) -> str:
    return 'c"' + "".join(f"\\{b:02x}" for b in blob) + '"'


def lift(elf: Elf, out_ll: str, out_manifest: str, entry_symbol: str) -> dict:
    md = Cs(CS_ARCH_X86, CS_MODE_64)
    md.detail = True
    insns = decode_function(md, elf)
    succ = build_successors(insns)
    order = reachable_order(elf.entry, succ)
    by_addr = {ins.address: ins for ins in insns}

    image = bytearray(elf.window_size)
    for seg in elf.segments:
        off = seg.vaddr - elf.window_base
        n = min(seg.filesz, len(image) - off)
        if n > 0:
            image[off:off + n] = elf.data[seg.offset:seg.offset + n]

    em = Emitter(elf, md)
    em.emit(f"; generated by tools/x86-aot-spike/lift_x86_64_to_llvm.py")
    em.emit(f"; source: {elf.path}")
    em.emit(f"; sha256: {hashlib.sha256(elf.data).hexdigest()}")
    em.emit(f"; guest window: 0x{elf.window_base:x}..0x{elf.window_base + elf.window_size:x}")
    em.emit('; BOUNDED SPIKE: no calls/SSE/x87/TLS/relocations; see README.md')
    em.emit('target datalayout = "e-m:e-p:32:32-i64:64-n32:64-S128"')
    em.emit('target triple = "wasm32-unknown-unknown"')
    em.emit("")
    em.emit(f"@guest_mem = global [{elf.window_size} x i8] "
            f"{c_string_literal(bytes(image))}, align 16")
    em.emit("")
    em.emit("declare i64 @syscall(i64, i64, i64, i64, i64, i64)")
    em.emit("")
    em.emit("define i32 @guest_base() {")
    em.emit("  %p = ptrtoint ptr @guest_mem to i32")
    em.emit("  ret i32 %p")
    em.emit("}")
    em.emit("")
    em.emit(f"define void @{entry_symbol}() {{")
    em.emit("entry:")
    for reg in ("rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rbp", "rsp",
                "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"):
        em.emit(f"  %{reg} = alloca i64, align 8")
    for flag in ("zf", "sf", "cf", "of"):
        em.emit(f"  %{flag} = alloca i1, align 1")
        em.emit(f"  store i1 false, ptr %{flag}, align 1")
    em.emit("  store i64 4294967280, ptr %rsp, align 8")
    em.emit(f"  br label %L{elf.entry:x}")
    for addr in order:
        em.emit("")
        em.emit_block(by_addr[addr], succ)
    em.emit("}")
    em.emit("")

    with open(out_ll, "w", encoding="utf-8") as f:
        f.write("\n".join(em.lines))

    manifest = {
        "source_elf": elf.path,
        "sha256": hashlib.sha256(elf.data).hexdigest(),
        "entry_symbol": entry_symbol,
        "entry_address": elf.entry,
        "guest_base": elf.window_base,
        "guest_window_size": elf.window_size,
        "lifted_instruction_count": len(order),
        "decoded_instruction_count": len(insns),
        "mnemonics": sorted({ins.mnemonic for ins in insns}),
        "guest_base_export": "guest_base",
        "note": "bounded lifter: no calls/SSE/x87/TLS/relocations; guest "
                "addresses narrowed to wasm32",
    }
    with open(out_manifest, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("elf")
    ap.add_argument("--out-ll", required=True)
    ap.add_argument("--out-manifest", required=True)
    ap.add_argument("--entry-symbol", default="_start")
    args = ap.parse_args()
    try:
        elf = load_elf(args.elf)
        manifest = lift(elf, args.out_ll, args.out_manifest, args.entry_symbol)
    except (LiftError, OSError) as e:
        print(f"lift_x86_64_to_llvm: ERROR: {e}", file=sys.stderr)
        return 2
    print(f"lifted {manifest['lifted_instruction_count']} instructions "
          f"({manifest['decoded_instruction_count']} decoded), "
          f"window {manifest['guest_window_size']} bytes, "
          f"-> {args.out_ll}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
