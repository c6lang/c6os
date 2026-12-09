#!/usr/bin/env node
/*
 * check-uya-agent-container-node.mjs — bare `uya-agent` on the /2 container
 * route with the signal-capable fallback guest substituted for the direct
 * container guest, and NO out-of-band agent Wasm staged.
 *
 * THE BUG: the container route stages no agent bytes (page.js
 * CONTAINER_BOOT -> AGENT_URLS=null -> worker agentBytes=null ->
 * createRuntime({agentWasm:undefined}) -> adapter agentWasmBytes=null).
 * The substituted MODULE guest (build/busybox-sh-uya.wasm) carries the ash
 * builtin `uya-agent` (uyaagentcmd), which issues syscall
 * C6OS_NR_MODULE_RUN (0x434F5301) with guest-VA argv/envp pointers.
 * adapter runModule() used to early-return -ENOSYS at
 * `if (!this.agentWasmBytes)` BEFORE reading argv, so the builtin printed
 * `sh: uya-agent: c6os module run failed` and exited 126.  Pre-substitution
 * (direct container guest, no builtin) the bare name fell through PATH to
 * execve of the installed kind:"program" row /usr/local/bin/uya-agent and
 * worked; the absolute path still works by that route today.  The container
 * program bytes cannot be fed as agentWasm (the module-host loader rejects
 * the direct shape), so the fix is inside runModule(): when no staged agent
 * module is present, resolve the installed kind:"program" agent from the
 * module store and run it as a CHILD process, returning the child's exit
 * code to the builtin so the pid-1 shell survives and prompts again.
 *
 * This gate pins that fallback at the adapter level with the faithful
 * container boot shape of check-ping-container-guest-node.mjs (real
 * container parse via parseFirmwareContainerAny+gunzipSync, standalone
 * splice over fwGuest.path, manifest/blob/ImageFs, SabTty PageTty pattern)
 * but net:null (--version needs no network).  Commands, marker-sequential:
 *   1. uya-agent --version; echo PRC1=$?              -> banner, PRC1=0
 *   2. uya-agent --version; echo PRC2=$?              -> banner, PRC2=0
 *      (the repeat proves no kernel-slot/pair-ref leak on the second run)
 *   3. /usr/local/bin/uya-agent --version; echo PRC3=$? -> banner, PRC3=0
 *      (the execve path must stay unbroken)
 *   4. echo UYA-ALIVE                                 -> shell prompt proof
 * Pre-fix this gate is red: PRC1=126 with "c6os module run failed".
 *
 * Run: node web/x64-alpine/tests/check-uya-agent-container-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parseFirmwareContainerAny, firmwareGuestModule } from '../web/image-firmware.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const STANDALONE = path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);
const COMMAND_TIMEOUT_MS = Number(process.env.COMMAND_TIMEOUT_MS || 30000);
const ABS_CAP_MS = Number(process.env.ABS_CAP_MS || 90000);

async function guestImports(bytes) {
	try {
		const m = await WebAssembly.compile(bytes);
		return WebAssembly.Module.imports(m).map((i) => i.module + '.' + i.name);
	} catch { return []; }
}
function hasSignalEngine(imports) {
	return imports.includes('env.__x64_host_signal_take');
}

/* -------------------------------------------------------------------------
 * Child mode
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty, sabPushInput } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { createTtySab, TTY_INDEX: I, TTY_LAYOUT } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const t0 = Date.now();
	const logs = [];

	class PageTty extends SabTty {
		constructor(sab, commands) {
			super(sab, { log: () => {} });
			this.commands = commands;
			this.idx = -1;
			this.started = false;
			this.sentAt = 0;
			this.awaitFrom = 0;
			this.exitSent = false;
			this.chunks = [];
			this.events = [];
			this.timeouts = [];
		}
		textSoFar() { return Buffer.concat(this.chunks).toString('utf8'); }
		sendExit(now, why) {
			this.exitSent = true;
			sabPushInput(this.ctrl, this.inRing, 'exit\r');
			this.events.push({ at: now, kind: 'input', text: 'exit\r', why });
		}
		next(now) {
			this.idx += 1;
			if (this.idx >= this.commands.length) {
				if (!this.exitSent) this.sendExit(now, 'all probes done');
				return;
			}
			const cmd = this.commands[this.idx];
			this.awaitFrom = this.textSoFar().length;
			this.sentAt = now;
			sabPushInput(this.ctrl, this.inRing, cmd.text);
			this.events.push({ at: now, kind: 'input', name: cmd.name, text: cmd.text });
		}
		pumpSchedule() {
			const now = Date.now() - t0;
			if (this.exitSent) return;
			if (now > ABS_CAP_MS) {
				this.events.push({ at: now, kind: 'abs-cap' });
				this.sendExit(now, 'absolute cap');
				return;
			}
			if (!this.started) {
				if (now < 500) return;
				this.started = true;
				this.next(now);
				return;
			}
			if (this.idx < 0 || this.idx >= this.commands.length) return;
			const cur = this.commands[this.idx];
			const tail = this.textSoFar().slice(this.awaitFrom);
			if (cur.expect.test(tail)) {
				this.events.push({ at: now, kind: 'expect-ok', name: cur.name });
				this.next(now);
				return;
			}
			if (now - this.sentAt > COMMAND_TIMEOUT_MS) {
				this.timeouts.push(cur.name);
				this.events.push({ at: now, kind: 'timeout', name: cur.name });
				this.next(now);
			}
		}
		drainOut() {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			const a = Buffer.from(this.outRing.subarray(start, start + first));
			const b = n > first
				? Buffer.from(this.outRing.subarray(0, n - first))
				: Buffer.alloc(0);
			const bytes = Buffer.concat([a, b]);
			this.chunks.push(bytes);
			this.events.push({
				at: Date.now() - t0, kind: 'output', text: bytes.toString('utf8'),
			});
			Atomics.store(this.ctrl, I.OUT_TAIL, tail + n);
			Atomics.store(this.ctrl, I.OUT_ACK_BYTES, tail + n);
			Atomics.notify(this.ctrl, I.OUT_TAIL);
		}
		write(bytes) {
			this.pumpSchedule();
			const n = super.write(bytes);
			this.drainOut();
			return n;
		}
		readInto(dst, off, len) { this.pumpSchedule(); return super.readInto(dst, off, len); }
		poll(fd) { this.pumpSchedule(); return super.poll(fd); }
		output() { return Buffer.concat(this.chunks); }
		text() { return this.output().toString('utf8'); }
	}

	const COMMANDS = [
		{ name: 'bare1', text: 'uya-agent --version; echo PRC1=$?\r', expect: /PRC1=\d+/ },
		{ name: 'bare2', text: 'uya-agent --version; echo PRC2=$?\r', expect: /PRC2=\d+/ },
		{ name: 'abs', text: '/usr/local/bin/uya-agent --version; echo PRC3=$?\r', expect: /PRC3=\d+/ },
		{ name: 'alive', text: "echo UY''A-ALIVE\r", expect: /UYA-ALIVE/ },
	];

	if (name !== 'uyaAgent') {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}

	const sab = createTtySab();
	const tty = new PageTty(sab, COMMANDS);
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const standaloneBytes = fs.readFileSync(STANDALONE);
	const parsed = parseFirmwareContainerAny(gunzipSync(
		fs.readFileSync(path.join(BASE, 'image', 'image-uya.c6img.gz'))));
	const fwGuest = firmwareGuestModule(parsed);
	const fwImports = fwGuest ? await guestImports(fwGuest.bytes) : [];
	const saImports = await guestImports(standaloneBytes);
	const modulesForRuntime = !fwGuest
		? parsed.modules
		: (() => {
			const copy = parsed.modules instanceof Map
				? new Map(parsed.modules) : { ...parsed.modules };
			if (copy instanceof Map) copy.set(fwGuest.path, standaloneBytes);
			else copy[fwGuest.path] = standaloneBytes;
			return copy;
		})();
	let rt = null;
	let rc = null;
	let trap = null;
	let bootTrap = null;
	try {
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: standaloneBytes,
			/* NO agentWasm: the faithful container route (worker agentBytes
			 * is null, createRuntime agentWasm=undefined). */
			modules: { manifest: parsed.manifest, modules: modulesForRuntime },
			tty,
			fs: new ImageFs(manifest, blob),
			argv: ['busybox', 'sh'],
			/* The worker's page envp: PATH must contain /usr/local/bin for
			 * the bare name / execve route to find the program row. */
			envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
				'HOME=/root', 'SHELL=/bin/sh', 'TERM=xterm-256color', 'COLORTERM=truecolor'],
			/* net: null — --version needs no network. */
			net: null,
			log: (line) => { logs.push(String(line)); },
		});
	} catch (err) {
		bootTrap = String((err && err.stack) || (err && err.message) || err);
	}
	if (rt) {
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.message) || err);
		}
	}
	let stats = null;
	try { stats = rt ? rt.stats() : null; } catch (err) { trap = trap || ('stats: ' + err.message); }
	fs.writeSync(1, '@@CASE@@' + JSON.stringify({
		name, rc, trap, bootTrap,
		out: tty.text(),
		events: tty.events,
		timeouts: tty.timeouts,
		logs,
		traps: stats ? stats.traps : null,
		syscalls: stats ? stats.syscalls : null,
		handlerDelivery: !!(rt && rt.signalCapability && rt.signalCapability().handlerDelivery),
		fwImports, saImports,
		fwPath: fwGuest ? fwGuest.path : null,
		agentWasmBytesLen: rt && rt.agentWasmBytes ? rt.agentWasmBytes.length : null,
		lastModuleRun: rt ? rt.lastModuleRun : null,
		moduleRuns: stats ? stats.moduleRuns : null,
		elapsed: Date.now() - t0,
	}) + '\n');
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode
 * ---------------------------------------------------------------------- */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}
function plain(text) { return String(text || '').replace(ANSI, ''); }
function prc(text, tag) {
	const m = new RegExp(tag + '=(\\d+)').exec(text);
	return m ? Number(m[1]) : null;
}

function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env },
		maxBuffer: 64 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: `child killed after ${CASE_TIMEOUT_MS} ms` };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-1200) };
	}
	try {
		return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
	} catch (err) {
		return {
			name, elapsed,
			error: `unreadable case result (${err && err.message}): ` + text.slice(-800),
		};
	}
}

{
	const label = 'bare `uya-agent --version` on the substituted container guest (no staged agentWasm)';
	const r = runCase('uyaAgent');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}${r.bootTrap ? ' bootTrap=' + r.bootTrap : ''}`)) {
		/* Preconditions: the container guest is the direct shape, the
		 * substituted standalone carries the signal engine (and with it
		 * the ash uya-agent builtin that issues C6OS_NR_MODULE_RUN). */
		check(r.fwPath && !hasSignalEngine(r.fwImports || []),
			`${label}: container guest ${r.fwPath} unexpectedly signal-capable: ${JSON.stringify(r.fwImports)}`);
		check(hasSignalEngine(r.saImports || []),
			`${label}: standalone guest lacks env.__x64_host_signal_take`);
		check(r.agentWasmBytesLen === null,
			`${label}: agentWasmBytesLen=${r.agentWasmBytesLen}, want null (container route stages none)`);
		check(r.handlerDelivery === true,
			`${label}: handlerDelivery=${r.handlerDelivery}, want true (signal engine linked)`);
		check(!(r.timeouts || []).length,
			`${label}: command timeout(s) ${JSON.stringify(r.timeouts)}`);
		check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
		check(!r.trap, `${label}: guest trap ${r.trap}`);

		const text = plain(r.out);
		const banners = text.match(/uya-agent \d+\.\d+\.\d+/g) || [];
		check(banners.length >= 3,
			`${label}: ${banners.length} version banner(s), want >= 3 (bare x2 + absolute): ` +
			JSON.stringify(text.slice(-800)));
		const prc1 = prc(text, 'PRC1');
		const prc2 = prc(text, 'PRC2');
		const prc3 = prc(text, 'PRC3');
		check(prc1 === 0, `${label}: PRC1=${prc1}, want 0: ` + JSON.stringify(text.slice(-800)));
		check(prc2 === 0, `${label}: PRC2=${prc2}, want 0 (second run reuses cleanly): ` +
			JSON.stringify(text.slice(-800)));
		check(prc3 === 0, `${label}: PRC3=${prc3}, want 0 (absolute-path execve unbroken): ` +
			JSON.stringify(text.slice(-800)));
		check(!/c6os module run failed/.test(text),
			`${label}: builtin still printed the failure: ` + JSON.stringify(text.slice(-800)));
		check(/UYA-ALIVE/.test(text),
			`${label}: the shell never answered after the agent runs (prompt lost): ` +
			JSON.stringify(text.slice(-800)));
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc})`);
		notes.push(`${label}: banners=${banners.length} (${JSON.stringify(banners[0] || null)}), ` +
			`PRC1=${prc1} PRC2=${prc2} PRC3=${prc3}, handlerDelivery=${r.handlerDelivery}`);
		const hits = (r.logs || []).filter((l) => /runModule/.test(l));
		for (const h of hits) notes.push(`${label}: log ${h}`);
	}
}

for (const note of notes) console.log(`[check-uya-agent-container] ${note}`);
if (failures.length) {
	console.error('FAIL: x64-alpine container uya-agent (bare name runs installed program)');
	for (const f of failures) console.error('  - ' + f);
	process.exit(1);
}
console.log('PASS: x64-alpine container uya-agent (bare name runs installed program)');
