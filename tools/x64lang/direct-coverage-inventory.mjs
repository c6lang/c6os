#!/usr/bin/env node
/**
 * direct-coverage-inventory.mjs — the burn-down list for the direct backend.
 *
 * S4 of docs/x64lang-direct-d3-plan.md says every instruction the backend cannot
 * encode must be implemented (a hard error, never a warning).  `--survey` is the
 * only thing that reports those refusals without stopping at the first one, but
 * it reports per *program*.  This tool turns a whole rootfs into one table:
 *
 *   node tools/x64lang/direct-coverage-inventory.mjs \
 *     --x64lang /tmp/d3v3/build/x64lang \
 *     --rootfs /tmp/dynroot \
 *     [--libs lib/libc.musl-x86_64.so.1] [--json out.json] [--md out.md]
 *
 * and the same table without a lifter build (offline / CI):
 *
 *   node tools/x64lang/direct-coverage-inventory.mjs --rootfs /tmp/dynroot \
 *     --replay survey-log.json [--libs ...] [--json out.json] [--md out.md]
 *
 * `--record <file>` writes that transcript during a real run, `--replay <file>`
 * feeds it back in place of spawning x64lang.  Everything else -- the rootfs
 * walk, inode dedupe and aliases, the ELF classification, the DT_NEEDED
 * closure, the `survey ...` parsing, the histogram aggregation and both
 * renderers -- is the same code path, so the recorded numbers stay reproducible
 * on a machine with no toolchain (which is the only way a CI gate can pin
 * them).  A planned program whose run is missing from the transcript is a
 * survey *error*, never a silent zero.
 *
 * Design decisions (they matter for reading the numbers):
 *
 *  - Coverage unit is a *program*: one `<x64lang> <elf> --backend=direct
 *    --survey` run.  Dynamic programs get their DT_NEEDED closure through
 *    `--lib`, so the survey reaches the DSO bodies the program actually
 *    loads.  A library that some program already loads is not surveyed a
 *    second time on its own (that would double every count in the table);
 *    it is listed as "covered by <program>" instead.  A library no program
 *    references is its own survey.
 *  - `--soft-mmu` is always passed: a multi-module program is refused without
 *    it (`d3: a multi-module program needs --soft-mmu`), and it does not change
 *    the instruction histogram of a single-module program.
 *  - The refusal histogram is program-level.  `--survey` prints exactly one
 *    `refusal_first` site per run, so only that mnemonic gets a concrete
 *    address+bytes row in the "example" columns; the other mnemonics are still
 *    counted (that is what the histogram is for).  When the site's bytes can be
 *    found in one of the program's ELFs, the address is reported as the ELF's
 *    own vaddr (directly usable with objdump/readelf), otherwise as the
 *    relocated guest address `--survey` printed.
 *  - Symlinks are followed (alpine is full of applet links to busybox) and the
 *    walk dedupes by inode (content hash when inode is unavailable).  Every
 *    alias is reported, never surveyed twice.
 *  - Pure Node ESM, no dependencies, no network, never writes outside the
 *    --json/--md paths.
 *
 * Exit status: 0 when the scan completed (refusals are data, not errors),
 * 1 for a tool error during the scan (unwritable report, ...), 2 for bad usage
 * (missing --x64lang/--rootfs, non-x64lang binary, rootfs without ELFs).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const TOOL = 'direct-coverage-inventory';
const SCHEMA = 1;
const REPLAY_FORMAT = 'direct-coverage-survey-log';
const REPLAY_VERSION = 1;

const EXIT_OK = 0;
const EXIT_TOOL = 1;
const EXIT_USAGE = 2;

/* ELF constants used here.  Kept local on purpose: this file has no imports
 * from the lifter and must keep working when the lifter moves. */
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
const DT_SONAME = 14;
const ET_EXEC = 2;
const ET_DYN = 3;
const EM_X86_64 = 62;

/** A failure that ends the run with a one-line diagnostic. */
class Fail extends Error {
    constructor(message, code = EXIT_TOOL) {
        super(message);
        this.code = code;
    }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE =
    `usage: node tools/x64lang/direct-coverage-inventory.mjs --x64lang <path> --rootfs <dir>\n` +
    `         [--libs <rootfs-relative lib>[,<lib>...]] [--json <file>] [--md <file>]\n` +
    `         [--no-soft-mmu] [--verbose] [--record <survey-log.json>]\n` +
    `       node tools/x64lang/direct-coverage-inventory.mjs --rootfs <dir> --replay <survey-log.json>\n` +
    `         [--libs <rootfs-relative lib>[,<lib>...]] [--json <file>] [--md <file>]\n` +
    `         [--no-soft-mmu] [--verbose]        (offline: x64lang is not run)\n`;

function parseArgs(argv) {
    const opts = {
        x64lang: null,
        rootfs: null,
        libs: [],
        json: null,
        md: null,
        replay: null,
        record: null,
        softMmu: true,
        verbose: false,
        help: false,
    };
    let i = 0;
    const value = (name, inline) => {
        if (inline !== null) return inline;
        if (i + 1 >= argv.length) throw new Fail(`${name} needs a value`, EXIT_USAGE);
        i += 1;
        return argv[i];
    };
    while (i < argv.length) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            opts.help = true;
            i += 1;
            continue;
        }
        if (!arg.startsWith('--')) throw new Fail(`unexpected argument: ${arg}`, EXIT_USAGE);
        const eq = arg.indexOf('=');
        const name = eq >= 0 ? arg.slice(0, eq) : arg;
        const inline = eq >= 0 ? arg.slice(eq + 1) : null;
        switch (name) {
            case '--x64lang':
                opts.x64lang = value(name, inline);
                break;
            case '--rootfs':
                opts.rootfs = value(name, inline);
                break;
            case '--json':
                opts.json = value(name, inline);
                break;
            case '--md':
                opts.md = value(name, inline);
                break;
            case '--replay':
                opts.replay = value(name, inline);
                break;
            case '--record':
                opts.record = value(name, inline);
                break;
            case '--libs':
                for (const part of value(name, inline).split(',')) {
                    const lib = part.trim();
                    if (lib) opts.libs.push(lib);
                }
                break;
            case '--soft-mmu':
                opts.softMmu = true;
                break;
            case '--no-soft-mmu':
                opts.softMmu = false;
                break;
            case '--verbose':
                opts.verbose = true;
                break;
            default:
                throw new Fail(`unknown option: ${name}`, EXIT_USAGE);
        }
        i += 1;
    }
    return opts;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function firstLine(text) {
    if (!text) return '';
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (t) return t.length > 300 ? `${t.slice(0, 297)}...` : t;
    }
    return '';
}

function toPosix(p) {
    return p.split(path.sep).join('/');
}

function normalizePosix(p) {
    return path.posix.normalize(p).replace(/^\.\//, '');
}

function cmp(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function normHex(value) {
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
    const n = BigInt(value);
    return `0x${n.toString(16)}`;
}

function intOf(value) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
}

function formatMs(ms) {
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
}

function shellQuote(arg) {
    return /^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

function commandLine(bin, args) {
    return [bin, ...args].map(shellQuote).join(' ');
}

// ---------------------------------------------------------------------------
// ELF reading
// ---------------------------------------------------------------------------

function hasElfMagic(buf) {
    return (
        buf.length >= 4 &&
        buf[0] === 0x7f &&
        buf[1] === 0x45 &&
        buf[2] === 0x4c &&
        buf[3] === 0x46
    );
}

function cstr(buf, start, end) {
    const limit = Math.min(end, buf.length);
    let i = start;
    while (i < limit && buf[i] !== 0) i += 1;
    return buf.toString('utf8', start, i);
}

function vaddrToOffset(phdrs, vaddr) {
    for (const p of phdrs) {
        if (p.type === PT_LOAD && vaddr >= p.vaddr && vaddr < p.vaddr + p.filesz) {
            return p.offset + (vaddr - p.vaddr);
        }
    }
    return -1;
}

function offsetToVaddr(phdrs, offset) {
    for (const p of phdrs) {
        if (p.type === PT_LOAD && offset >= p.offset && offset < p.offset + p.filesz) {
            return p.vaddr + (offset - p.offset);
        }
    }
    return -1;
}

/**
 * Parse the parts of an ELF64 the inventory needs: program headers, PT_INTERP,
 * and the DT_NEEDED / DT_SONAME names (via PT_DYNAMIC + PT_LOAD mapping).
 * Returns {skip} for ELFs the direct backend does not survey, {error} for a
 * malformed one, and the record otherwise.  A malformed ELF still gets a
 * survey run so the lifter's own diagnostic lands in the report.
 */
function parseElf(buf) {
    if (buf.length < 64) return { error: 'truncated ELF header' };
    if (buf[4] !== 2) return { skip: `ELF class ${buf[4]} (the direct backend surveys ELF64 only)` };
    if (buf[5] !== 1) return { skip: 'big-endian ELF (the direct backend surveys little-endian only)' };
    const eType = buf.readUInt16LE(16);
    const eMachine = buf.readUInt16LE(18);
    if (eMachine !== EM_X86_64) return { skip: `e_machine=${eMachine} (the direct backend surveys x86-64 only)` };
    if (eType !== ET_EXEC && eType !== ET_DYN) {
        return { skip: `e_type=${eType} (only ET_EXEC/ET_DYN carry a program image)` };
    }
    const eEntry = Number(buf.readBigUInt64LE(24));
    const ePhoff = Number(buf.readBigUInt64LE(32));
    const ePhentsize = buf.readUInt16LE(54);
    const ePhnum = buf.readUInt16LE(56);
    if (ePhnum === 0 || ePhoff === 0) return { error: 'no program headers' };
    if (ePhentsize < 56) return { error: `unexpected e_phentsize=${ePhentsize}` };
    if (ePhoff + ePhnum * ePhentsize > buf.length) return { error: 'program header table is truncated' };

    const phdrs = [];
    for (let i = 0; i < ePhnum; i += 1) {
        const off = ePhoff + i * ePhentsize;
        phdrs.push({
            type: buf.readUInt32LE(off),
            offset: Number(buf.readBigUInt64LE(off + 8)),
            vaddr: Number(buf.readBigUInt64LE(off + 16)),
            filesz: Number(buf.readBigUInt64LE(off + 32)),
            memsz: Number(buf.readBigUInt64LE(off + 40)),
        });
    }

    const interpPh = phdrs.find(
        (p) => p.type === PT_INTERP && p.filesz > 1 && p.offset + p.filesz <= buf.length,
    );
    const interp = interpPh ? cstr(buf, interpPh.offset, interpPh.offset + interpPh.filesz) : null;

    const needed = [];
    let soname = null;
    const dynPh = phdrs.find(
        (p) => p.type === PT_DYNAMIC && p.filesz >= 16 && p.offset + p.filesz <= buf.length,
    );
    if (dynPh) {
        const entries = Math.min(Math.floor(dynPh.filesz / 16), 16384);
        let strtabVaddr = null;
        let strsz = 0;
        let sonameOff = null;
        const neededOffsets = [];
        for (let i = 0; i < entries; i += 1) {
            const off = dynPh.offset + i * 16;
            const tag = Number(buf.readBigUInt64LE(off));
            const val = Number(buf.readBigUInt64LE(off + 8));
            if (tag === DT_NULL) break;
            if (tag === DT_NEEDED) neededOffsets.push(val);
            else if (tag === DT_STRTAB) strtabVaddr = val;
            else if (tag === DT_STRSZ) strsz = val;
            else if (tag === DT_SONAME) sonameOff = val;
        }
        const strtab = strtabVaddr === null ? -1 : vaddrToOffset(phdrs, strtabVaddr);
        const readString = (offsetInStrtab) => {
            if (strtab < 0 || offsetInStrtab >= strsz) return null;
            const start = strtab + offsetInStrtab;
            if (start >= buf.length) return null;
            const name = cstr(buf, start, Math.min(start + 4096, buf.length));
            return name || null;
        };
        for (const off of neededOffsets) {
            const name = readString(off);
            if (name && !needed.includes(name)) needed.push(name);
        }
        if (sonameOff !== null) soname = readString(sonameOff);
    }

    return { eType, eMachine, eEntry, phdrs, interp, needed, soname };
}

// ---------------------------------------------------------------------------
// Rootfs walk, dedupe, ELF classification
// ---------------------------------------------------------------------------

/**
 * Walk one rootfs, following both file and directory symlinks.  Merged-/usr
 * images ship `/lib -> usr/lib`, so skipping directory symlinks would miss every
 * library.  Loops are impossible to recurse forever because real directories are
 * visited once per dev:inode (the rootfs inode is seeded first) and a depth cap
 * guards against pathological nesting.
 */
const MAX_WALK_DEPTH = 64;

function walkRootfs(rootfs, warnings) {
    const files = [];
    const visitedDirs = new Set();
    let brokenLinks = 0;

    try {
        const rootStat = fs.statSync(rootfs);
        visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
    } catch {
        // readdir will surface the real problem below.
    }

    const walk = (dir, depth) => {
        if (depth > MAX_WALK_DEPTH) {
            warnings.push(`directory nesting deeper than ${MAX_WALK_DEPTH} at ${dir}; not descending`);
            return;
        }
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
            warnings.push(`cannot read directory ${dir}: ${e.code || e.message}`);
            return;
        }
        entries.sort((a, b) => cmp(a.name, b.name));
        for (const entry of entries) {
            const abs = path.join(dir, entry.name);
            let st;
            try {
                st = fs.statSync(abs); // follows symlinks
            } catch (e) {
                if (e.code === 'ENOENT') {
                    brokenLinks += 1; // dangling applet link, normal in a rootfs
                } else {
                    warnings.push(`cannot stat ${abs}: ${e.code || e.message}`);
                }
                continue;
            }
            if (st.isDirectory()) {
                const key = `${st.dev}:${st.ino}`;
                if (visitedDirs.has(key)) continue;
                visitedDirs.add(key);
                walk(abs, depth + 1);
            } else if (st.isFile()) {
                files.push({
                    abs,
                    rel: toPosix(path.relative(rootfs, abs)),
                    st,
                    isLink: entry.isSymbolicLink(),
                });
            }
        }
    };
    walk(rootfs, 0);
    return { files, brokenLinks };
}

function readMagic(abs) {
    let fd;
    try {
        fd = fs.openSync(abs, 'r');
        const buf = Buffer.alloc(4);
        const n = fs.readSync(fd, buf, 0, 4, 0);
        return n === 4 ? buf : null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/**
 * Read every unique ELF once.  Dedupe key is dev:inode; when the filesystem
 * reports inode 0 the content hash is used instead.  The first path in sorted
 * order is canonical; every other path becomes an alias (alpine's applets are
 * several hundred links to one busybox).
 */
function loadElves(rootfs, files, warnings) {
    const elves = [];
    const skipped = [];
    const byKey = new Map();
    let elfFiles = 0;
    let aliases = 0;

    // Real files first: when an inode has both a real path and symlinks (musl
    // ships libc.musl-x86_64.so.1 and ld-musl-x86_64.so.1 -> itself), the real
    // path must be the canonical one in the report and on the --lib command.
    const ordered = [...files].sort(
        (a, b) => Number(a.isLink) - Number(b.isLink) || cmp(a.rel, b.rel),
    );
    for (const file of ordered) {
        const magic = readMagic(file.abs);
        if (!magic || !hasElfMagic(magic)) continue;
        elfFiles += 1;

        let buf;
        try {
            buf = fs.readFileSync(file.abs);
        } catch (e) {
            warnings.push(`cannot read ${file.rel}: ${e.code || e.message}`);
            continue;
        }

        const key = file.st.ino
            ? `${file.st.dev}:${file.st.ino}`
            : `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
        const previous = byKey.get(key);
        if (previous) {
            if (!previous.aliases.includes(file.rel)) {
                previous.aliases.push(file.rel);
                aliases += 1;
            }
            continue;
        }

        const parsed = parseElf(buf);
        if (parsed.skip) {
            skipped.push({ file: file.rel, size: file.st.size, reason: parsed.skip });
            byKey.set(key, { aliases: [], skipped: true }); // dedupe its aliases too
            continue;
        }

        const rec = {
            key,
            file: file.rel,
            abs: file.abs,
            size: file.st.size,
            aliases: [],
            buf,
            elf: parsed.error ? null : parsed,
            parseError: parsed.error || null,
        };
        byKey.set(key, rec);
        elves.push(rec);
    }

    return { elves, skipped, elfFiles, aliases };
}

function classify(rec) {
    if (!rec.elf) return 'unknown';
    if (rec.elf.interp) return 'program-dynamic';
    if (rec.elf.needed.length) return 'library-dynamic';
    if (rec.elf.eType === ET_EXEC) return 'program-static';
    return 'library-static';
}

function isDynamic(rec) {
    if (!rec.elf) return false;
    return Boolean(rec.elf.interp) || rec.elf.needed.length > 0;
}

const LIB_DIR_PREFERENCE = [
    'lib/',
    'usr/lib/',
    'lib64/',
    'usr/lib64/',
    'lib/x86_64-linux-gnu/',
    'usr/lib/x86_64-linux-gnu/',
];

function libDirRank(file) {
    const i = LIB_DIR_PREFERENCE.findIndex((prefix) => file.startsWith(prefix));
    return i < 0 ? LIB_DIR_PREFERENCE.length : i;
}

/** Name -> ELF index, used to resolve DT_NEEDED and --libs entries. */
function buildResolutionIndex(elves) {
    const byBase = new Map();
    const bySoname = new Map();
    const byRel = new Map();
    const add = (map, key, rec) => {
        const list = map.get(key);
        if (list) list.push(rec);
        else map.set(key, [rec]);
    };
    for (const rec of elves) {
        byRel.set(rec.file, rec);
        add(byBase, path.posix.basename(rec.file), rec);
        if (rec.elf?.soname) add(bySoname, rec.elf.soname, rec);
    }
    return { byBase, bySoname, byRel };
}

function resolveDependency(index, name) {
    const candidatesFor = (base) => {
        const list = index.bySoname.get(base) || index.byBase.get(base) || [];
        if (list.length <= 1) return list;
        return [...list].sort((a, b) => libDirRank(a.file) - libDirRank(b.file) || cmp(a.file, b.file));
    };
    if (name.includes('/')) {
        const clean = normalizePosix(name.replace(/^\/+/, ''));
        if (index.byRel.has(clean)) return index.byRel.get(clean);
        return candidatesFor(path.posix.basename(clean))[0] || null;
    }
    return candidatesFor(name)[0] || null;
}

function resolveExplicitLibs(rootfs, values, index) {
    const out = [];
    const seen = new Set();
    for (const value of values) {
        const isAbs = path.isAbsolute(value);
        const abs = isAbs ? value : path.join(rootfs, value);
        let st;
        try {
            st = fs.statSync(abs);
        } catch (e) {
            throw new Fail(`--libs ${value}: cannot stat ${abs}: ${e.code || e.message}`, EXIT_USAGE);
        }
        if (!st.isFile()) throw new Fail(`--libs ${value}: not a regular file`, EXIT_USAGE);
        const magic = readMagic(abs);
        if (!magic || !hasElfMagic(magic)) throw new Fail(`--libs ${value}: not an ELF file`, EXIT_USAGE);
        const display = isAbs ? value : normalizePosix(value);
        const rec = isAbs ? null : index.byRel.get(display) || null;
        const key = rec ? rec.key : `abs:${abs}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, file: display, arg: display, abs, rec });
    }
    return out;
}

/**
 * Depth-first DT_NEEDED closure.  With --libs the caller's list is the whole
 * closure (the user owns the program model); otherwise names are resolved
 * inside the rootfs and unresolved ones are reported, not guessed.
 */
function libraryClosure(root, index, explicitLibs) {
    const libs = [];
    const missing = [];
    const seen = new Set([root.key]);
    if (explicitLibs) {
        for (const lib of explicitLibs) {
            if (lib.key === root.key || seen.has(lib.key)) continue;
            seen.add(lib.key);
            libs.push(lib);
        }
        return { libs, missing };
    }
    const queue = [root];
    while (queue.length) {
        const current = queue.shift();
        for (const name of current.elf?.needed || []) {
            const dep = resolveDependency(index, name);
            if (!dep) {
                missing.push({ name, from: current.file });
                continue;
            }
            if (seen.has(dep.key)) continue;
            seen.add(dep.key);
            libs.push({ key: dep.key, file: dep.file, arg: dep.file, abs: dep.abs, rec: dep });
            queue.push(dep);
        }
    }
    return { libs, missing };
}

/**
 * Pick the survey set.  Programs (PT_INTERP) are preferred as roots so their
 * shared libraries are attributed to a loadable program instead of being
 * surveyed once on their own as well.  Every ELF ends up either a root or
 * covered by exactly one root.
 */
function planSurveys(elves, index, explicitLibs) {
    const coveredBy = new Map(); // elf key -> covering survey file
    if (explicitLibs) {
        for (const lib of explicitLibs) coveredBy.set(lib.key, '(explicit --libs)');
    }
    const ordered = [...elves].sort((a, b) => {
        const rankA = a.elf?.interp ? 0 : 1;
        const rankB = b.elf?.interp ? 0 : 1;
        return rankA - rankB || cmp(a.file, b.file);
    });
    const surveys = [];
    for (const root of ordered) {
        if (coveredBy.has(root.key)) continue;
        const { libs, missing } = libraryClosure(root, index, explicitLibs);
        surveys.push({ root, libs, missing });
        coveredBy.set(root.key, root.file);
        for (const lib of libs) {
            if (!coveredBy.has(lib.key)) coveredBy.set(lib.key, root.file);
        }
    }
    return { surveys, coveredBy };
}

// ---------------------------------------------------------------------------
// Recorded survey transcripts (--record / --replay), the offline mode
// ---------------------------------------------------------------------------

/**
 * Read a `direct-coverage-survey-log` transcript written by `--record`.  Only
 * the runs are needed to rebuild the table; the recorded x64lang path/version is
 * carried so the report shows the provenance of the numbers it reprints instead
 * of claiming it measured them here.
 */
function loadReplay(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        throw new Fail(`--replay ${file}: cannot read: ${e.code || e.message}`, EXIT_USAGE);
    }
    let doc;
    try {
        doc = JSON.parse(text);
    } catch (e) {
        throw new Fail(`--replay ${file}: not JSON: ${e.message}`, EXIT_USAGE);
    }
    if (doc === null || typeof doc !== 'object' || doc.tool !== TOOL || doc.format !== REPLAY_FORMAT) {
        throw new Fail(
            `--replay ${file}: not a ${REPLAY_FORMAT} transcript ` +
                `(tool=${JSON.stringify(doc?.tool)}, format=${JSON.stringify(doc?.format)})`,
            EXIT_USAGE,
        );
    }
    const runs = new Map();
    for (const run of Array.isArray(doc.runs) ? doc.runs : []) {
        if (run === null || typeof run !== 'object' || typeof run.file !== 'string') continue;
        runs.set(run.file, run);
    }
    if (runs.size === 0) throw new Fail(`--replay ${file}: the transcript has no runs`, EXIT_USAGE);
    return {
        path: file,
        recordedAt: typeof doc.recordedAt === 'string' ? doc.recordedAt : null,
        version:
            doc.x64lang && typeof doc.x64lang.version === 'string'
                ? doc.x64lang.version
                : 'x64lang (recorded)',
        binPath:
            doc.x64lang && typeof doc.x64lang.path === 'string'
                ? doc.x64lang.path
                : '(recorded survey log)',
        runs,
    };
}

/** Write the same shape `--replay` reads, from the runs this process just did. */
function writeReplayLog(file, runs, meta) {
    const doc = {
        tool: TOOL,
        format: REPLAY_FORMAT,
        version: REPLAY_VERSION,
        recordedAt: meta.startedAt,
        x64lang: { path: meta.x64lang, version: meta.version },
        runs: runs.map((run) => ({
            file: run.file,
            kind: run.kind,
            exitCode: run.exitCode,
            signal: run.signal,
            durationMs: Math.round(run.durationMs),
            missing: run.missing,
            output: run._output || '',
        })),
    };
    try {
        fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    } catch (e) {
        throw new Fail(`cannot write survey log ${file}: ${e.code || e.message}`);
    }
    process.stdout.write(`${TOOL}: wrote survey log ${file} (${doc.runs.length} run(s))\n`);
}

// ---------------------------------------------------------------------------
// Survey execution and parsing
// ---------------------------------------------------------------------------

function parseKeyValues(line) {
    const kv = Object.create(null);
    for (const token of line.split(/\s+/)) {
        const eq = token.indexOf('=');
        if (eq <= 0) continue;
        const key = token.slice(0, eq);
        if (!(key in kv)) kv[key] = token.slice(eq + 1);
    }
    return kv;
}

/**
 * Parse the `survey ...` lines of one run.  The only stable contract is the
 * line prefixes; field order and the set of fields may grow, so the aggregate
 * and module lines are read as key=value maps.
 */
function parseSurveyOutput(output) {
    const result = {
        summary: null,
        modules: [],
        refusals: [],
        refusalFirst: null,
    };
    for (const rawLine of String(output).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('x64lang: survey')) continue;
        if (line.startsWith('x64lang: survey backend=')) {
            const kv = parseKeyValues(line);
            if (kv.backend !== 'direct') continue;
            result.summary = {
                plan: intOf(kv.plan),
                reached: intOf(kv.reached),
                emitted: intOf(kv.emitted),
                functions: intOf(kv.functions),
                blocks: intOf(kv.blocks),
                instructions: intOf(kv.instructions),
                syscalls: intOf(kv.syscalls),
                refused: intOf(kv.refused),
                firstRefusal: normHex(kv.first_refusal),
            };
            continue;
        }
        const moduleMatch = /^x64lang: survey module=(\d+)\b/.exec(line);
        if (moduleMatch) {
            const kv = parseKeyValues(line);
            result.modules.push({
                index: Number(moduleMatch[1]),
                name: kv.name || '?',
                plan: intOf(kv.plan),
                reached: intOf(kv.reached),
                emitted: intOf(kv.emitted),
                refused: intOf(kv.refused),
            });
            continue;
        }
        const firstMatch = /^x64lang: survey refusal_first\s+(.*)$/.exec(line);
        if (firstMatch) {
            const message = firstMatch[1].trim();
            const site = /^0x([0-9a-fA-F]+)\s+\[([0-9a-fA-F ]*)\]\s+(\S+)\s+(.*)$/.exec(message);
            if (site) {
                const bytes = site[2].trim().split(/\s+/).filter(Boolean).join(' ');
                result.refusalFirst = {
                    addr: normHex(`0x${site[1]}`),
                    bytes: bytes || null,
                    mnemonic: site[3],
                    message: site[4].trim() || null,
                    raw: message,
                };
            } else {
                result.refusalFirst = {
                    addr: null,
                    bytes: null,
                    mnemonic: null,
                    message,
                    raw: message,
                };
            }
            continue;
        }
        const refusalMatch = /^x64lang: survey refusal (\S+)=(\d+)$/.exec(line);
        if (refusalMatch) {
            result.refusals.push({ mnemonic: refusalMatch[1], count: Number(refusalMatch[2]) });
        }
    }
    return result;
}

function firstProblemLine(output) {
    const lines = String(output)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const nonSurvey = lines.filter((l) => !l.startsWith('x64lang: survey'));
    const chosen = nonSurvey[0] || lines[0] || '';
    return chosen.length > 2000 ? `${chosen.slice(0, 1997)}...` : chosen;
}

/**
 * Find which ELF actually contains a refusal's bytes.  The survey prints the
 * relocated guest address, but the byte sequence is stable, so a search of the
 * program and its libraries recovers the ELF and its own vaddr (what a worker
 * needs for objdump/readelf).  Multiple identical sequences keep the report
 * honest: the hit is marked ambiguous and the first candidate is shown.
 */
function locateRefusalSite(refusalFirst, candidates) {
    if (!refusalFirst?.bytes) return null;
    const hex = refusalFirst.bytes.split(/\s+/).filter(Boolean);
    if (!hex.length || hex.some((h) => !/^[0-9a-f]{2}$/i.test(h))) return null;
    const needle = Buffer.from(hex.join(''), 'hex');
    if (!needle.length) return null;

    const hits = [];
    for (const rec of candidates) {
        let from = 0;
        let count = 0;
        let first = -1;
        for (;;) {
            const at = rec.buf.indexOf(needle, from);
            if (at < 0) break;
            if (first < 0) first = at;
            count += 1;
            from = at + 1;
        }
        if (count) hits.push({ rec, count, offset: first });
    }
    if (!hits.length) return null;
    hits.sort((a, b) => a.count - b.count || cmp(a.rec.file, b.rec.file));
    const hit = hits[0];
    const vaddr = hit.rec.elf ? offsetToVaddr(hit.rec.elf.phdrs, hit.offset) : -1;
    return {
        file: hit.rec.file,
        offset: hit.offset,
        vaddr: vaddr >= 0 ? `0x${vaddr.toString(16)}` : null,
        occurrences: hit.count,
        ambiguous: hits.length > 1,
        candidates: hits.map((h) => ({ file: h.rec.file, offset: h.offset, occurrences: h.count })),
    };
}

function runSurvey(x64lang, rootfs, survey, softMmu, verbose, replay) {
    const { root } = survey;
    const libs = isDynamic(root) ? survey.libs : [];
    const args = [root.file, '--backend=direct', '--survey'];
    if (softMmu) args.push('--soft-mmu');
    for (const lib of libs) args.push('--lib', lib.arg);

    const line = commandLine(x64lang, args);
    if (verbose) {
        process.stdout.write(
            replay
                ? `${TOOL}: run: ${root.file} (replayed from ${replay.path})\n`
                : `${TOOL}: run: (cd ${rootfs} && ${line})\n`,
        );
    }

    let spawned = null;
    let durationMs;
    if (replay) {
        const recorded = replay.runs.get(root.file) || null;
        if (recorded !== null) {
            spawned = {
                stdout: typeof recorded.output === 'string' ? recorded.output : '',
                stderr: '',
                status: Number.isInteger(recorded.exitCode) ? recorded.exitCode : null,
                signal: recorded.signal || null,
                error: null,
            };
        }
        durationMs = recorded && Number.isFinite(recorded.durationMs) ? recorded.durationMs : 0;
    } else {
        const started = process.hrtime.bigint();
        spawned = spawnSync(x64lang, args, {
            cwd: rootfs,
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
        });
        durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    }

    const stdout = spawned === null ? '' : spawned.stdout || '';
    const stderr = spawned === null ? '' : spawned.stderr || '';
    const output = `${stdout}${stdout && stderr ? '\n' : ''}${stderr}`;
    const parsed = parseSurveyOutput(output);
    const exitCode = spawned !== null && typeof spawned.status === 'number' ? spawned.status : null;
    const signal = spawned === null ? null : spawned.signal || null;

    let status = 'ok';
    let error = null;
    if (spawned === null) {
        /* Never invent a run: a program the plan wants surveyed but the
         * transcript does not carry is an error row, exactly like a failed
         * execution, so a truncated recording cannot read as "0 refusals". */
        status = 'error';
        error = `no recorded survey for ${root.file} in ${replay.path}`;
    } else if (spawned.error) {
        status = 'error';
        error = `cannot execute ${x64lang}: ${spawned.error.message}`;
    } else if (exitCode !== 0) {
        status = 'error';
        error = firstProblemLine(output) || `exit ${exitCode}${signal ? ` (signal ${signal})` : ''}`;
    } else if (!parsed.summary) {
        status = 'error';
        error = 'exit 0 but no "survey backend=direct ..." summary line';
    }

    const namedSites = parsed.refusals.reduce((sum, r) => sum + r.count, 0);
    const histogramCapped = parsed.refusals.length >= 16; // --survey prints at most 16
    const refused = parsed.summary?.refused ?? null;
    const unclassified = refused === null || histogramCapped ? 0 : Math.max(0, refused - namedSites);
    const moduleRefused = parsed.modules.reduce((sum, m) => sum + (m.refused ?? 0), 0);

    const candidates = [root, ...libs.map((l) => l.rec).filter(Boolean)];
    const located = status === 'ok' ? locateRefusalSite(parsed.refusalFirst, candidates) : null;

    return {
        file: root.file,
        kind: classify(root),
        interp: root.elf?.interp || null,
        soname: root.elf?.soname || null,
        dynamic: isDynamic(root),
        libs: libs.map((l) => l.file),
        missing: survey.missing,
        command: line,
        exitCode,
        signal,
        durationMs,
        status,
        error,
        summary: parsed.summary,
        modules: parsed.modules,
        moduleRefused,
        refusals: parsed.refusals,
        namedSites,
        unclassified,
        histogramCapped,
        refusalFirst: parsed.refusalFirst
            ? { ...parsed.refusalFirst, located }
            : null,
        raw: status === 'ok' ? undefined : output.slice(0, 8000),
        /* Not rendered anywhere: `--record` writes it into the transcript so
         * the survey can be replayed without the toolchain. */
        _output: output,
    };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function aggregate(runs, elves, skipped, corpusInfo, meta) {
    const mnemonicMap = new Map();
    const moduleMap = new Map();
    const totals = {
        programs: 0,
        plan: 0,
        reached: 0,
        emitted: 0,
        refused: 0,
        instructions: 0,
        functions: 0,
        blocks: 0,
        syscalls: 0,
        namedSites: 0,
        unclassifiedSites: 0,
        histogramCappedRuns: 0,
    };
    const warnings = [...meta.warnings];
    let okRuns = 0;
    let errorRuns = 0;

    for (const run of runs) {
        if (run.status !== 'ok') {
            errorRuns += 1;
            warnings.push(`survey failed for ${run.file}: ${run.error}`);
            continue;
        }
        okRuns += 1;
        const s = run.summary;
        totals.programs += 1;
        for (const field of ['plan', 'reached', 'emitted', 'refused', 'instructions', 'functions', 'blocks', 'syscalls']) {
            if (typeof s[field] === 'number') totals[field] += s[field];
        }
        totals.namedSites += run.namedSites;
        totals.unclassifiedSites += run.unclassified;
        if (run.histogramCapped) {
            totals.histogramCappedRuns += 1;
            warnings.push(
                `${run.file}: the refusal histogram hit the 16-line cap, so its mnemonic list is truncated`,
            );
        }
        if (run.modules.length && s.refused !== null && run.moduleRefused !== s.refused) {
            warnings.push(
                `${run.file}: aggregate refused=${s.refused} but the module rows sum to ${run.moduleRefused}`,
            );
        }
        for (const missing of run.missing) {
            warnings.push(
                `${run.file}: DT_NEEDED '${missing.name}' of ${missing.from} is not in the rootfs; the survey cannot load it`,
            );
        }

        for (const refusal of run.refusals) {
            let entry = mnemonicMap.get(refusal.mnemonic);
            if (!entry) {
                entry = { mnemonic: refusal.mnemonic, sites: 0, programs: new Set(), example: null };
                mnemonicMap.set(refusal.mnemonic, entry);
            }
            entry.sites += refusal.count;
            entry.programs.add(run.file);
            if (!entry.example && run.refusalFirst?.mnemonic === refusal.mnemonic) {
                if (run.refusalFirst.located) {
                    const loc = run.refusalFirst.located;
                    entry.example = {
                        file: loc.file,
                        addr: loc.vaddr || run.refusalFirst.addr,
                        bytes: run.refusalFirst.bytes,
                        guestAddr: run.refusalFirst.addr,
                        offset: loc.offset,
                        kind: loc.vaddr ? 'vaddr' : 'guest',
                        ambiguous: loc.ambiguous,
                    };
                } else if (run.refusalFirst.addr) {
                    entry.example = {
                        file: run.file,
                        addr: run.refusalFirst.addr,
                        bytes: run.refusalFirst.bytes,
                        guestAddr: run.refusalFirst.addr,
                        offset: null,
                        kind: 'guest',
                        ambiguous: false,
                    };
                }
            }
        }
        if (run.unclassified > 0) {
            let entry = mnemonicMap.get('(unclassified)');
            if (!entry) {
                entry = { mnemonic: '(unclassified)', sites: 0, programs: new Set(), example: null, synthetic: true };
                mnemonicMap.set('(unclassified)', entry);
            }
            entry.sites += run.unclassified;
            entry.programs.add(run.file);
        }

        for (const module of run.modules) {
            let entry = moduleMap.get(module.name);
            if (!entry) {
                entry = { name: module.name, programs: new Set(), plan: 0, reached: 0, emitted: 0, refused: 0 };
                moduleMap.set(module.name, entry);
            }
            entry.programs.add(run.file);
            entry.plan += module.plan ?? 0;
            entry.reached += module.reached ?? 0;
            entry.emitted += module.emitted ?? 0;
            entry.refused += module.refused ?? 0;
        }
    }

    // Attribute every ELF: surveyed root, covered by a root, or unsupported.
    const coverage = new Map(meta.coverageBy);
    const files = [];
    for (const elf of elves) {
        const coveredBy = coverage.get(elf.key);
        const isRoot = runs.some((r) => r.file === elf.file);
        const entry = {
            file: elf.file,
            size: elf.size,
            kind: classify(elf),
            interp: elf.elf?.interp || null,
            soname: elf.elf?.soname || null,
            aliases: elf.aliases,
            role: isRoot ? 'survey' : coveredBy ? 'covered' : 'uncovered',
        };
        if (!isRoot && coveredBy) {
            entry.coveredBy = coveredBy;
            const run = runs.find((r) => r.file === coveredBy);
            if (run) {
                entry.coveredByStatus = run.status;
                const base = path.posix.basename(elf.file);
                const module = run.modules.find((m) => m.name === base || m.name === elf.elf?.soname);
                if (module) {
                    entry.module = { index: module.index, name: module.name, refused: module.refused };
                }
            }
        }
        if (!isRoot && !coveredBy) {
            // Cannot happen with the greedy planner, but never hide it.
            warnings.push(`${elf.file}: not covered by a survey and not surveyed itself`);
        }
        files.push(entry);
    }

    const mnemonics = [...mnemonicMap.values()]
        .map((e) => ({
            mnemonic: e.mnemonic,
            sites: e.sites,
            files: e.programs.size,
            programs: [...e.programs].sort(),
            example: e.example,
            synthetic: Boolean(e.synthetic),
        }))
        .sort((a, b) => b.sites - a.sites || cmp(a.mnemonic, b.mnemonic));

    const modules = [...moduleMap.values()]
        .map((m) => ({
            name: m.name,
            programs: [...m.programs].sort(),
            plan: m.plan,
            reached: m.reached,
            emitted: m.emitted,
            refused: m.refused,
        }))
        .sort((a, b) => b.refused - a.refused || cmp(a.name, b.name));

    const ok = totals.refused === 0 && errorRuns === 0;
    const statusBits = [`refused=${totals.refused}`];
    if (errorRuns) statusBits.push(`survey-errors=${errorRuns}`);
    const status = ok ? 'ok: refused=0' : `fail: ${statusBits.join(' ')}`;

    return {
        totals,
        mnemonics,
        modules,
        files,
        skipped,
        warnings,
        okRuns,
        errorRuns,
        ok,
        status,
        corpus: {
            elfFiles: corpusInfo.elfFiles,
            unique: elves.length,
            aliases: corpusInfo.aliases,
            brokenLinks: corpusInfo.brokenLinks,
            surveys: runs.length,
            ok: okRuns,
            errors: errorRuns,
            skipped: skipped.length,
        },
    };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function exampleCell(example) {
    if (!example?.addr) return '-';
    return `${example.file}:${example.addr}`;
}

function renderTextTable(mnemonics) {
    const header = ['mnemonic', 'sites', 'files', 'example file:addr', 'example bytes'];
    const rows = mnemonics.map((m) => [
        m.mnemonic,
        String(m.sites),
        String(m.files),
        exampleCell(m.example),
        m.example?.bytes || '-',
    ]);
    const widths = header.map((h, i) =>
        Math.max(h.length, ...rows.map((r) => r[i].length), 0),
    );
    const pad = (value, width) => value + ' '.repeat(Math.max(0, width - value.length));
    const lines = [header.map((h, i) => pad(h, widths[i])).join('  ')];
    lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
    for (const row of rows) lines.push(row.map((cell, i) => pad(cell, widths[i])).join('  '));
    if (!rows.length) lines.push('(no refusals: every surveyed program is clean)');
    return lines.join('\n');
}

function mdCell(text) {
    return String(text).replace(/\|/g, '\\|');
}

function renderMarkdownTable(mnemonics) {
    const lines = [
        '| mnemonic | sites | files | example file:addr | example bytes |',
        '| --- | ---: | ---: | --- | --- |',
    ];
    for (const m of mnemonics) {
        lines.push(
            `| \`${mdCell(m.mnemonic)}\` | ${m.sites} | ${m.files} | ${
                m.example?.addr ? `\`${mdCell(exampleCell(m.example))}\`` : '—'
            } | ${m.example?.bytes ? `\`${mdCell(m.example.bytes)}\`` : '—'} |`,
        );
    }
    if (!mnemonics.length) lines.push('| — | 0 | 0 | — | — |');
    return lines.join('\n');
}

function renderTextPerFile(result) {
    const lines = ['per file:'];
    for (const file of result.files) {
        if (file.role === 'survey') {
            const run = result._runs.find((r) => r.file === file.file);
            if (!run) continue;
            lines.push(`  ${file.file}  [${labelOfKind(run.kind)}]${run.interp ? `  interp=${run.interp}` : ''}`);
            if (run.status !== 'ok') {
                lines.push(`    survey failed: ${run.error}`);
                continue;
            }
            const s = run.summary;
            lines.push(
                `    survey: plan=${s.plan} reached=${s.reached} emitted=${s.emitted} refused=${s.refused} (${formatMs(run.durationMs)})`,
            );
            if (run.libs.length) lines.push(`    libs: ${run.libs.join(', ')}`);
            for (const module of run.modules) {
                lines.push(
                    `    module ${module.index}  ${module.name}  plan=${module.plan} reached=${module.reached} emitted=${module.emitted} refused=${module.refused}`,
                );
            }
            for (const refusal of run.refusals) {
                lines.push(`    refusal ${refusal.mnemonic}=${refusal.count}`);
            }
            if (run.unclassified > 0) {
                lines.push(`    refusal (unclassified)=${run.unclassified}`);
            }
            const first = run.refusalFirst;
            if (first?.addr) {
                const where = first.located
                    ? `${first.located.file} vaddr ${first.located.vaddr || `offset ${first.located.offset}`}` +
                      `${first.located.ambiguous ? ' (ambiguous: bytes occur in more than one ELF)' : ''}`
                    : `${run.file} (guest address)`;
                lines.push(
                    `    refusal_first ${first.addr}${first.bytes ? ` [${first.bytes}]` : ''} ${first.mnemonic || '?'} -> ${where}`,
                );
            } else if (first?.message) {
                lines.push(`    refusal_first ${first.message}`);
            }
        } else if (file.role === 'covered' && !result._runs.some((r) => r.file === file.file)) {
            const moduleBit = file.module
                ? ` as module ${file.module.index}${file.module.refused !== undefined ? ` (refused=${file.module.refused})` : ''}`
                : '';
            lines.push(
                `  ${file.file}  [${labelOfKind(file.kind)}]  covered by ${file.coveredBy}${moduleBit}` +
                    `${file.coveredByStatus === 'error' ? ' (covering survey failed)' : ''}`,
            );
        }
        if (file.aliases.length) {
            const shown = file.aliases.slice(0, 5).join(', ');
            const more = file.aliases.length > 5 ? `, ... (+${file.aliases.length - 5})` : '';
            lines.push(`    aliases (${file.aliases.length}): ${shown}${more}`);
        }
    }
    if (result.skipped.length) {
        lines.push('skipped ELF files:');
        for (const skipped of result.skipped) {
            lines.push(`  ${skipped.file}: ${skipped.reason}`);
        }
    }
    return lines.join('\n');
}

function labelOfKind(kind) {
    switch (kind) {
        case 'program-dynamic':
            return 'dynamic program';
        case 'library-dynamic':
            return 'dynamic library';
        case 'program-static':
            return 'static program';
        case 'library-static':
            return 'shared object';
        default:
            return 'unknown ELF';
    }
}

function renderMarkdownPerFile(result) {
    const lines = ['## Per file', ''];
    for (const file of result.files) {
        const run = result._runs.find((r) => r.file === file.file);
        if (run) {
            lines.push(`### \`${file.file}\` — ${labelOfKind(run.kind)}`, '');
            if (run.interp) lines.push(`- interp: \`${run.interp}\``);
            if (run.libs.length) lines.push(`- libs: ${run.libs.map((l) => `\`${l}\``).join(', ')}`);
            if (file.aliases.length) {
                const shown = file.aliases.slice(0, 5).map((a) => `\`${a}\``).join(', ');
                const more = file.aliases.length > 5 ? `, ... (+${file.aliases.length - 5})` : '';
                lines.push(`- aliases (${file.aliases.length}): ${shown}${more}`);
            }
            lines.push('');
            if (run.status !== 'ok') {
                lines.push(`**Survey failed:** \`${run.error}\``, '');
                continue;
            }
            const s = run.summary;
            lines.push('| metric | value |', '| --- | ---: |');
            lines.push(`| plan | ${s.plan} |`);
            lines.push(`| reached | ${s.reached} |`);
            lines.push(`| emitted | ${s.emitted} |`);
            lines.push(`| refused | **${s.refused}** |`);
            if (run.durationMs !== undefined) lines.push(`| survey wall time | ${formatMs(run.durationMs)} |`);
            lines.push('');
            if (run.modules.length) {
                lines.push('| module | name | plan | reached | emitted | refused |', '| ---: | --- | ---: | ---: | ---: | ---: |');
                for (const m of run.modules) {
                    lines.push(`| ${m.index} | \`${m.name}\` | ${m.plan} | ${m.reached} | ${m.emitted} | ${m.refused} |`);
                }
                lines.push('');
            }
            if (run.refusals.length) {
                lines.push('Refusal histogram:', '');
                lines.push('| mnemonic | count |', '| --- | ---: |');
                for (const r of run.refusals) lines.push(`| \`${r.mnemonic}\` | ${r.count} |`);
                if (run.unclassified > 0) lines.push(`| (unclassified) | ${run.unclassified} |`);
                lines.push('');
            }
            const first = run.refusalFirst;
            if (first?.addr) {
                const where = first.located
                    ? `\`${first.located.file}\` vaddr \`${first.located.vaddr || `offset ${first.located.offset}`}\`` +
                      `${first.located.ambiguous ? ' (ambiguous)' : ''}`
                    : 'guest address';
                lines.push(
                    `First refusal: \`${first.addr}\` \`[${first.bytes || ''}]\` \`${first.mnemonic || '?'}\` → ${where}`,
                    '',
                );
            } else if (first?.message) {
                lines.push(`First refusal: \`${first.message}\``, '');
            }
        } else if (file.role === 'covered') {
            const moduleBit = file.module
                ? ` as module ${file.module.index}${file.module.refused !== undefined ? ` (refused=${file.module.refused})` : ''}`
                : '';
            lines.push(
                `### \`${file.file}\` — ${labelOfKind(file.kind)}`,
                '',
                `Covered by \`${file.coveredBy}\`${moduleBit}.` +
                    `${file.coveredByStatus === 'error' ? ' The covering survey failed, so this file was not counted.' : ''}`,
                '',
            );
            if (file.aliases.length) {
                lines.push(`Aliases: ${file.aliases.slice(0, 8).map((a) => `\`${a}\``).join(', ')}${file.aliases.length > 8 ? ', ...' : ''}`, '');
            }
        }
    }
    if (result.skipped.length) {
        lines.push('## Skipped ELF files', '');
        for (const skipped of result.skipped) lines.push(`- \`${skipped.file}\`: ${skipped.reason}`);
        lines.push('');
    }
    return lines.join('\n');
}

function notes(result) {
    const siteLines = result._runs.filter((r) => r.refusalFirst);
    const locatedLines = siteLines.filter((r) => r.refusalFirst.located);
    const out = [
        'Sites are counts from the program-level `survey refusal <mnemonic>=<n>` histogram; a library loaded by several programs is counted once per program.',
        '`--survey` prints one `refusal_first` site per run, so only that mnemonic carries an address/bytes example; the others are counted but have no site.',
        `Example addresses are the ELF's own vaddr when the refusal bytes were located in the program or a library (${locatedLines.length} of ${siteLines.length} site lines); otherwise they are the relocated guest address \`--survey\` printed.`,
        '`--survey` caps the histogram at 16 mnemonics per run; a run that prints 16 lines is flagged because its mnemonic list may be truncated.',
    ];
    if (result.corpus.aliases) {
        out.push(`${result.corpus.aliases} symlink alias(es) were deduped by inode, so an alpine applet farm is one survey.`);
    }
    if (result.corpus.brokenLinks) {
        out.push(`${result.corpus.brokenLinks} dangling symlink(s) were skipped.`);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function buildModel(result, meta, elapsedMs) {
    const surveyFlags = ['--backend=direct', '--survey'];
    if (meta.softMmu) surveyFlags.push('--soft-mmu');
    const noteLines = notes(result);
    return {
        tool: TOOL,
        schema: SCHEMA,
        x64lang: { path: meta.x64lang, version: meta.version, flags: surveyFlags },
        rootfs: meta.rootfs,
        startedAt: meta.startedAt,
        elapsedMs,
        ok: result.ok,
        status: result.status,
        corpus: result.corpus,
        totals: result.totals,
        modules: result.modules,
        mnemonics: result.mnemonics,
        programs: result._runs.map((run) => ({
            file: run.file,
            kind: run.kind,
            interp: run.interp,
            soname: run.soname,
            dynamic: run.dynamic,
            libs: run.libs,
            missing: run.missing,
            command: run.command,
            exitCode: run.exitCode,
            signal: run.signal,
            durationMs: Math.round(run.durationMs),
            status: run.status,
            error: run.error,
            totals: run.summary,
            moduleRefused: run.moduleRefused,
            modules: run.modules,
            refusals: run.refusals,
            namedSites: run.namedSites,
            unclassified: run.unclassified,
            histogramCapped: run.histogramCapped,
            refusalFirst: run.refusalFirst,
            raw: run.raw,
        })),
        files: result.files,
        skipped: result.skipped,
        warnings: result.warnings,
        notes: noteLines,
        /* Present only for `--replay` (JSON.stringify drops the undefined, so a
         * real run's report is unchanged byte for byte). */
        replay: meta.replay || undefined,
    };
}

function renderMarkdown(model) {
    const lines = [
        '# Direct backend instruction coverage inventory',
        '',
        'Generated by `tools/x64lang/direct-coverage-inventory.mjs` (the S4 burn-down table of',
        '`docs/x64lang-direct-d3-plan.md`).',
        '',
        '| field | value |',
        '| --- | --- |',
        `| x64lang | \`${model.x64lang.path}\` (\`${model.x64lang.version}\`) |`,
        `| rootfs | \`${model.rootfs}\` |`,
        `| survey flags | \`${model.x64lang.flags.join(' ')}\` |`,
        `| corpus | ${model.corpus.elfFiles} ELF files, ${model.corpus.unique} unique (${model.corpus.aliases} aliases), ${model.corpus.surveys} survey run(s), ${model.corpus.errors} error(s) |`,
        `| refused | **${model.totals.refused}** |`,
        `| named sites | ${model.totals.namedSites}${model.totals.unclassifiedSites ? ` (+${model.totals.unclassifiedSites} unclassified)` : ''} |`,
        `| status | \`${model.status}\` |`,
        '',
        '## Refusals by mnemonic',
        '',
        renderMarkdownTable(model.mnemonics),
        '',
        `\`refused=${model.totals.refused}\``,
        '',
    ];
    if (model.modules.length > 1) {
        lines.push('## Refusals by module', '');
        lines.push('| module | programs | plan | reached | emitted | refused |', '| --- | ---: | ---: | ---: | ---: | ---: |');
        for (const m of model.modules) {
            lines.push(`| \`${m.name}\` | ${m.programs.length} | ${m.plan} | ${m.reached} | ${m.emitted} | ${m.refused} |`);
        }
        lines.push('');
    }
    lines.push(renderMarkdownPerFile(model._result), '');
    lines.push('## Notes', '');
    for (const note of model.notes) lines.push(`- ${note}`);
    if (model.warnings.length) {
        lines.push('', '## Warnings', '');
        for (const warning of model.warnings) lines.push(`- ${warning}`);
    }
    lines.push('');
    return lines.join('\n');
}

function writeReport(kind, file, text) {
    try {
        fs.writeFileSync(file, text);
    } catch (e) {
        throw new Fail(`cannot write ${kind} report ${file}: ${e.code || e.message}`);
    }
    let size;
    try {
        size = fs.statSync(file).size;
    } catch {
        size = Buffer.byteLength(text);
    }
    process.stdout.write(`${TOOL}: wrote ${kind} ${file} (${size} bytes)\n`);
    return size;
}

function run(argv) {
    const opts = parseArgs(argv);
    if (opts.help) {
        process.stdout.write(USAGE);
        return EXIT_OK;
    }
    if (opts.replay !== null && opts.record !== null) {
        throw new Fail('--replay and --record cannot be combined', EXIT_USAGE);
    }
    if (opts.replay !== null && opts.x64lang !== null) {
        throw new Fail('--replay reads a recorded run; do not pass --x64lang', EXIT_USAGE);
    }
    if (opts.replay === null && !opts.x64lang) throw new Fail('--x64lang is required', EXIT_USAGE);
    if (!opts.rootfs) throw new Fail('--rootfs is required', EXIT_USAGE);

    const replay = opts.replay !== null ? loadReplay(path.resolve(opts.replay)) : null;
    /* The replay is a recording of someone else's run, so its wall clock and
     * its binary path are taken from the transcript: two replays of the same
     * transcript must produce byte-identical reports (the CI gate asserts it). */
    const startedAt = replay && replay.recordedAt ? replay.recordedAt : new Date().toISOString();
    const started = process.hrtime.bigint();

    let x64lang;
    let version;
    if (replay === null) {
        x64lang = path.resolve(opts.x64lang);
        let x64stat;
        try {
            x64stat = fs.statSync(x64lang);
        } catch (e) {
            throw new Fail(`--x64lang ${opts.x64lang}: cannot stat ${x64lang}: ${e.code || e.message}`);
        }
        if (!x64stat.isFile()) throw new Fail(`--x64lang ${opts.x64lang}: not a regular file`);
        version = probeX64lang(x64lang);
    } else {
        x64lang = replay.binPath;
        version = replay.version;
    }

    const rootfs = path.resolve(opts.rootfs);
    let rootstat;
    try {
        rootstat = fs.statSync(rootfs);
    } catch (e) {
        throw new Fail(`--rootfs ${opts.rootfs}: cannot stat ${rootfs}: ${e.code || e.message}`);
    }
    if (!rootstat.isDirectory()) throw new Fail(`--rootfs ${opts.rootfs}: not a directory`);

    const warnings = [];
    const { files, brokenLinks } = walkRootfs(rootfs, warnings);
    const { elves, skipped, elfFiles, aliases } = loadElves(rootfs, files, warnings);
    if (elfFiles === 0) {
        throw new Fail(`no ELF files found under ${rootfs}`);
    }
    if (elves.length === 0) {
        const reasons = skipped.map((s) => `${s.file}: ${s.reason}`).join('; ');
        throw new Fail(`no surveyable ELF files under ${rootfs}${reasons ? ` (${reasons})` : ''}`);
    }

    const index = buildResolutionIndex(elves);
    const explicitLibs = opts.libs.length
        ? resolveExplicitLibs(rootfs, opts.libs, index)
        : null;
    const { surveys, coveredBy } = planSurveys(elves, index, explicitLibs);

    const runs = surveys.map((survey) =>
        runSurvey(x64lang, rootfs, survey, opts.softMmu, opts.verbose, replay));
    const elapsedMs = replay
        ? runs.reduce((sum, run) => sum + (Number.isFinite(run.durationMs) ? run.durationMs : 0), 0)
        : Number(process.hrtime.bigint() - started) / 1e6;

    const result = aggregate(
        runs,
        elves,
        skipped,
        { elfFiles, aliases, brokenLinks },
        { warnings, coverageBy: coveredBy },
    );
    result._runs = runs;

    const meta = {
        x64lang,
        rootfs,
        version,
        softMmu: opts.softMmu,
        startedAt,
        replay: replay === null ? null : { file: replay.path, recordedAt: replay.recordedAt },
    };

    if (opts.record !== null) writeReplayLog(path.resolve(opts.record), runs, meta);

    // ---- stdout: summary, table, per file, refused=, pass/fail shape -------
    const out = (line) => process.stdout.write(`${line}\n`);
    out(`${TOOL}: x64lang=${x64lang} (${version})${replay ? ` [replayed from ${replay.path}]` : ''}`);
    out(`${TOOL}: rootfs=${rootfs}`);
    out(`${TOOL}: survey flags=${meta.softMmu ? '--backend=direct --survey --soft-mmu' : '--backend=direct --survey'}`);
    out(
        `${TOOL}: corpus: ${result.corpus.elfFiles} ELF files, ${result.corpus.unique} unique (${result.corpus.aliases} aliases), ` +
            `${result.corpus.surveys} survey(s), ${result.corpus.errors} error(s), ${formatMs(elapsedMs)}`,
    );
    out('');
    out(renderTextTable(result.mnemonics));
    out('');
    out(renderTextPerFile(result));
    out('');
    out(`refused=${result.totals.refused}`);
    out(result.status);
    if (result.warnings.length) {
        out('');
        out('warnings:');
        for (const warning of result.warnings) out(`  ${warning}`);
    }

    const noteLines = notes(result);
    if (noteLines.length) {
        out('');
        out('notes:');
        for (const note of noteLines) out(`  - ${note}`);
    }

    // ---- optional machine/document reports --------------------------------
    const model = buildModel(result, meta, Math.round(elapsedMs));
    if (opts.json) {
        writeReport('json', path.resolve(opts.json), `${JSON.stringify(model, null, 2)}\n`);
    }
    if (opts.md) {
        writeReport('md', path.resolve(opts.md), renderMarkdown({ ...model, _result: result }));
    }

    return EXIT_OK;
}

function probeX64lang(bin) {
    const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 60000 });
    if (version.error) {
        throw new Fail(`--x64lang ${bin}: cannot execute: ${version.error.message}`);
    }
    const versionOut = `${version.stdout || ''}${version.stderr || ''}`;
    if (version.status !== 0) {
        throw new Fail(
            `--x64lang ${bin} is not an x64lang binary: \`--version\` exited ${version.status}` +
                `${firstLine(versionOut) ? ` (${firstLine(versionOut)})` : ''}`,
        );
    }
    if (!/x64lang/i.test(versionOut)) {
        throw new Fail(
            `--x64lang ${bin} is not an x64lang binary: \`--version\` printed ${JSON.stringify(firstLine(versionOut))}`,
        );
    }
    const help = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 60000 });
    if (help.error) {
        throw new Fail(`--x64lang ${bin}: cannot execute \`--help\`: ${help.error.message}`);
    }
    const helpOut = `${help.stdout || ''}${help.stderr || ''}`;
    if (help.status !== 0) {
        throw new Fail(`--x64lang ${bin}: \`--help\` exited ${help.status}`);
    }
    if (!helpOut.includes('--survey')) {
        throw new Fail(
            `--x64lang ${bin} does not advertise --survey; this inventory needs the direct backend's survey (D3 S2+)`,
        );
    }
    return firstLine(versionOut) || 'x64lang (unknown version)';
}

let exitCode;
try {
    exitCode = run(process.argv.slice(2));
} catch (e) {
    if (e instanceof Fail) {
        process.stderr.write(`${TOOL}: ${e.message}\n`);
        if (e.code === EXIT_USAGE) process.stderr.write(USAGE);
        exitCode = e.code;
    } else {
        process.stderr.write(`${TOOL}: unexpected failure: ${e?.stack || e}\n`);
        exitCode = EXIT_TOOL;
    }
}
process.exit(exitCode);
