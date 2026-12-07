#!/usr/bin/env node
/*
 * x64-docker-guest.test.mjs — end-to-end acceptance for tools/x64-docker-guest.mjs.
 *
 * What it proves:
 *   1. a real x86_64 Docker image whose entry ELF is static and unstripped is
 *      resolved, lifted with x64lang, linked with build-guest-fast.sh and
 *      installed as a wasm guest (`--gzip` too);
 *   2. that guest boots in the x4d adapter against the c6os kernel and runs
 *      `busybox echo hello` (prints `hello`) and `busybox --list`
 *      (contains sh, echo, top);
 *   3. `--firmware` produces a `.c6img.gz` that parses with
 *      web/x64-alpine/web/image-firmware.mjs and carries the expected
 *      /bin/busybox + /bin/sh entries;
 *   4. a dynamic image (alpine:3.22, musl busybox with PT_INTERP) resolves a
 *      module plan instead of being refused: --dry-run exits 0, the plan is
 *      the two modules (entry + the symlinked musl libc, roles
 *      interp+needed), and the printed argv is --program-module 4096 for the
 *      entry and --module --rtld 8192 for the DSO (no compiler is run);
 *   5. a static but fully stripped image (busybox:1.36.1-uclibc, no .symtab
 *      and no .dynsym) BUILDS and BOOTS: x64lang synthesises the entry from
 *      the code (tools/x64lang/patches/stripped-entry.patch), the firmware
 *      dedupes busybox's hardlinked applets, and `busybox echo hello` /
 *      `busybox --list` run in the adapter.
 *
 * Why the first test image is built locally
 * -----------------------------------------
 * The unstripped half of the acceptance still needs a static ELF that carries
 * function symbols, and no published image has one: docker.io/library/busybox
 * :1.36 is a dynamically linked glibc PIE (interpreter
 * /lib64/ld-linux-x86-64.so.2), and the static variants (busybox:1.36.1-musl
 * / -uclibc) are stripped.  This test therefore builds one image from a
 * static, unstripped BusyBox ELF that this machine already has from the guest
 * build, with `docker import` (no registry access), and then exercises the
 * whole tool through the normal image-ref path with --no-pull.  Case 5 uses
 * the real busybox:1.36.1-uclibc image unchanged — that is the stripped-static
 * path, which needs no symbols at all.
 *
 * Requirements / environment
 *   - docker (any daemon the CLI can reach), x64lang + its wasm runtime,
 *     clang/wasm-ld for build-guest-fast.sh;
 *   - for case 5 an x64lang built with
 *     tools/x64lang/patches/stripped-entry.patch (an older compiler fails the
 *     lift and the failure hint names the patch);
 *   - a static, unstripped x86_64 BusyBox ELF:
 *       $C6X_TEST_BUSYBOX_ELF, or one of the known build artifacts
 *       (/tmp/tools-parity-bb/busybox-full-lift.elf,
 *        /tmp/argv-env/bb/busybox_unstripped);
 *     or a prepared image: $C6X_TEST_IMAGE (default
 *     c6os/x64-docker-guest-test:static) that is already local.
 *   - alpine:3.22 (dynamic module plan) and busybox:1.36.1-uclibc (stripped
 *     build+boot) are used when local; those cases SKIP otherwise.  Nothing
 *     is pulled: this test is offline once the images exist.
 *
 * Usage:
 *   node tools/x64-docker-guest.test.mjs            # full run
 *   X64LANG=/path/to/x64lang X64LANG_RUNTIME_DIR=/path/to/wasm \
 *     node tools/x64-docker-guest.test.mjs
 *
 * The first run may compile the ~100 MB lifted IR (~4 min, cached under
 * ~/.cache/x64lang-wasm); later runs relink from the object cache.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TOOL = path.join(HERE, 'x64-docker-guest.mjs');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const ADAPTER = path.join(BASE, 'web', 'adapter.mjs');
const VFS = path.join(BASE, 'web', 'vfs.mjs');
const FIRMWARE = path.join(BASE, 'web', 'image-firmware.mjs');
const C6OS_WASM = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const GUEST_TIMEOUT_MS = Number(process.env.C6X_GUEST_TIMEOUT_MS || 180000);
const BUILD_TIMEOUT_MS = Number(process.env.C6X_BUILD_TIMEOUT_MS || 45 * 60 * 1000);

const BUSYBOX_CANDIDATES = [
	process.env.C6X_TEST_BUSYBOX_ELF,
	'/tmp/tools-parity-bb/busybox-full-lift.elf',
	'/tmp/argv-env/bb/busybox_unstripped',
];

/* -------------------------------------------------------------------------
 * Child mode: boot one guest and print one JSON result (the parent runs this
 * in a child process so a guest trap/log hang cannot wedge the test).
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--run-guest') {
	const guestWasm = process.argv[3];
	const firmware = process.argv[4];
	const argv = JSON.parse(process.argv[5]);
	const { createRuntime } = await import(pathToFileURL(ADAPTER).href);
	const { ImageFs } = await import(pathToFileURL(VFS).href);
	const { parseFirmwareContainer } = await import(pathToFileURL(FIRMWARE).href);

	class ScriptedTty {
		constructor(input = '') {
			this.input = Buffer.from(input, 'utf8');
			this.pos = 0;
			this.chunks = [];
		}
		read(max) {
			if (this.pos >= this.input.length) return new Uint8Array(0);
			const n = Math.min(max, this.input.length - this.pos);
			const out = this.input.subarray(this.pos, this.pos + n);
			this.pos += n;
			return new Uint8Array(out);
		}
		readInto(dst, off, len) {
			const bytes = this.read(len);
			dst.set(bytes, off);
			return bytes.length;
		}
		poll() {
			return this.pos < this.input.length ? 0x1 : 0;
		}
		pollWait() {
			return 0;
		}
		write(bytes) {
			this.chunks.push(Buffer.from(bytes));
			return bytes.length;
		}
		setTermios() {}
		windowSize() {
			return { cols: 100, rows: 30 };
		}
		output() {
			return Buffer.concat(this.chunks);
		}
	}

	let result;
	try {
		const container = parseFirmwareContainer(gunzipSync(fs.readFileSync(firmware)));
		const tty = new ScriptedTty('');
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS_WASM),
			guestWasm: fs.readFileSync(guestWasm),
			tty,
			fs: new ImageFs(container.manifest, container.blob),
			argv,
			envp: ['PATH=/bin:/usr/bin:/sbin'],
			log: () => {},
		});
		let rc = null;
		let trap = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String(err?.message ?? err);
		}
		const stats = rt.stats();
		result = { rc, trap, out: tty.output().toString('utf8'), mmu: stats.mmu, forks: stats.forkCount, execs: stats.execCount };
	} catch (err) {
		result = { rc: null, trap: String(err?.message ?? err), out: '' };
	}
	process.stdout.write(`@@GUEST@@${JSON.stringify(result)}\n`);
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode.
 * ---------------------------------------------------------------------- */
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-x64-docker-guest-test-'));
const createdImages = [];
let pass = 0;
let fail = 0;
let skip = 0;

function ok(name, detail = '') {
	pass++;
	console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
}

function bad(name, detail) {
	fail++;
	console.log(`FAIL  ${name}: ${detail}`);
}

function skipped(name, detail) {
	skip++;
	console.log(`SKIP  ${name}: ${detail}`);
}

function sh(cmd, args, opts = {}) {
	return spawnSync(cmd, args, {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
		...opts,
	});
}

function dockerImageLocal(ref) {
	const res = sh('docker', ['image', 'inspect', '--format', '{{.Id}}', ref]);
	return res.status === 0 && String(res.stdout).trim().length > 0;
}

function findToolchain() {
	const candidates = [
		process.env.X64LANG_BIN,
		process.env.X64LANG,
		process.env.C6X_X64LANG,
		'/tmp/x64lang-final/x64lang/build/x64lang',
	];
	let bin = null;
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const abs = path.resolve(candidate);
			fs.accessSync(abs, fs.constants.X_OK);
			bin = abs;
			break;
		} catch {
			/* next */
		}
	}
	if (!bin) {
		const which = sh('sh', ['-c', 'command -v x64lang']);
		if (which.status === 0 && which.stdout.trim()) bin = path.resolve(which.stdout.trim());
	}
	if (!bin) return null;
	const dirs = [
		process.env.X64LANG_RUNTIME_DIR,
		process.env.C6X_RUNTIME_DIR,
		path.resolve(path.dirname(bin), '..', 'wasm'),
		'/tmp/x64lang-final/x64lang/wasm',
	].filter(Boolean);
	for (const dir of dirs) {
		try {
			if (fs.statSync(path.join(dir, 'x64_runtime.c')).isFile() && fs.statSync(path.join(dir, 'x64_mmu.c')).isFile()) {
				return { bin, runtimeDir: path.resolve(dir) };
			}
		} catch {
			/* next */
		}
	}
	return null;
}

function sha256(file) {
	return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Build a throwaway local image from a static unstripped BusyBox ELF, with
 * the applet symlinks a real busybox rootfs has and CMD ["sh"] so the tool's
 * Entrypoint/Cmd -> symlink -> /bin/busybox auto selection is exercised.
 */
function buildStaticTestImage(elfPath, tag) {
	const rootfs = path.join(work, 'rootfs');
	for (const dir of ['bin', 'tmp', 'dev', 'proc', 'etc', 'root', 'usr/bin']) {
		fs.mkdirSync(path.join(rootfs, dir), { recursive: true });
	}
	fs.copyFileSync(elfPath, path.join(rootfs, 'bin', 'busybox'));
	fs.chmodSync(path.join(rootfs, 'bin', 'busybox'), 0o755);
	const list = sh(elfPath, ['--list']);
	const applets = list.status === 0
		? String(list.stdout).split('\n').map((s) => s.trim()).filter(Boolean)
		: ['sh', 'ash', 'echo', 'top', 'ls', 'cat', 'ps', 'ifconfig'];
	for (const applet of applets) {
		if (applet.includes('/')) continue;
		const dest = path.join(rootfs, 'bin', applet);
		if (!fs.existsSync(dest)) fs.symlinkSync('/bin/busybox', dest);
	}
	const tarPath = path.join(work, 'rootfs.tar');
	const tar = sh('tar', ['-C', rootfs, '-cf', tarPath, '--numeric-owner', '.']);
	if (tar.status !== 0) throw new Error(`tar failed: ${String(tar.stderr || '').trim()}`);
	const imported = sh('docker', [
		'import',
		'--platform',
		'linux/amd64',
		'--change',
		'CMD ["sh"]',
		'-',
		tag,
	], { input: fs.readFileSync(tarPath) });
	if (imported.status !== 0) throw new Error(`docker import failed: ${String(imported.stderr || '').trim()}`);
	createdImages.push(tag);
	return { tag };
}

function runGuest(guestWasm, firmware, argv) {
	const res = sh(process.execPath, [fileURLToPath(import.meta.url), '--run-guest', guestWasm, firmware, JSON.stringify(argv)], {
		timeout: GUEST_TIMEOUT_MS,
	});
	const text = `${res.stdout || ''}${res.stderr || ''}`;
	const line = text.split('\n').find((l) => l.startsWith('@@GUEST@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') return { timedOut: true, error: 'timed out' };
	if (!line) return { error: `no guest result (rc=${res.status}): ${text.slice(-2000)}` };
	return JSON.parse(line.slice('@@GUEST@@'.length));
}

async function main() {
	/* ---- preconditions ------------------------------------------------ */
	const toolchain = findToolchain();
	if (!toolchain) {
		skipped('toolchain', 'x64lang + wasm runtime not found (set X64LANG_BIN / X64LANG_RUNTIME_DIR)');
		return 0;
	}
	if (!fs.existsSync(ADAPTER) || !fs.existsSync(C6OS_WASM)) {
		skipped('adapter', `missing ${ADAPTER} or ${C6OS_WASM}`);
		return 0;
	}
	const docker = sh('docker', ['version', '--format', '{{.Server.Version}}']);
	if (docker.status !== 0) {
		skipped('docker', String(docker.stderr || '').trim().slice(0, 200));
		return 0;
	}
	console.log(`toolchain: x64lang=${toolchain.bin} runtime=${toolchain.runtimeDir}`);
	console.log(`docker:    ${String(docker.stdout).trim()}`);

	/* ---- 1. static image + full build --------------------------------- */
	let image = process.env.C6X_TEST_IMAGE || 'c6os/x64-docker-guest-test:static';
	let usedImage = null;
	if (dockerImageLocal(image)) {
		usedImage = image;
		console.log(`image:     ${image} (local)`);
	} else {
		const elf = BUSYBOX_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
		if (!elf) {
			skipped('static build', 'no static unstripped BusyBox ELF (set C6X_TEST_BUSYBOX_ELF) and no $C6X_TEST_IMAGE');
			reportLocalImages();
		} else try {
			const built = buildStaticTestImage(elf, image);
			usedImage = built.tag;
			console.log(`image:     ${image} (imported from ${elf})`);
		} catch (err) {
			bad('static image', err.message);
			return 1;
		}
	}

	let summary = null;
	let parsed = null;
	if (usedImage) staticBuild: {
	const outWasm = path.join(work, 'guest.wasm');
	const outFw = path.join(work, 'guest.c6img.gz');
	const started = Date.now();
	const build = sh(process.execPath, [
		TOOL,
		usedImage,
		'--no-pull',
		'--out',
		outWasm,
		'--gzip',
		'--firmware',
		outFw,
		'--json',
		'--x64lang',
		toolchain.bin,
		'--runtime-dir',
		toolchain.runtimeDir,
	], { timeout: BUILD_TIMEOUT_MS });
	const elapsed = ((Date.now() - started) / 1000).toFixed(1);
	const stderr = String(build.stderr || '');
	if (build.error && build.error.code === 'ETIMEDOUT') {
		bad('build', `timed out after ${BUILD_TIMEOUT_MS}ms`);
		break staticBuild;
	}
	if (build.status !== 0) {
		bad('build', `exit ${build.status}\n${stderr.slice(-4000)}`);
		break staticBuild;
	}
	try {
		summary = JSON.parse(String(build.stdout));
	} catch (err) {
		bad('build json', `${err.message}: ${String(build.stdout).slice(0, 500)}`);
		break staticBuild;
	}
	summary.ok ? ok('build exits 0 with a JSON summary', `${elapsed}s wall`) : bad('build ok flag', JSON.stringify(summary).slice(0, 400));
	summary.exe?.guestPath === '/bin/busybox'
		? ok('entry ELF auto-selected through CMD/symlink', `${summary.exe.mode} -> ${summary.exe.guestPath}`)
		: bad('entry ELF auto-selected', `got ${JSON.stringify(summary.exe?.guestPath)} (mode ${summary.exe?.mode})`);
	summary.exe?.elf?.static === true && summary.exe?.elf?.class === 'ELF64' && /X86-64/.test(summary.exe?.elf?.machine || '')
		? ok('ELF validated static ELF64 x86-64')
		: bad('ELF validation', JSON.stringify(summary.exe?.elf));
	summary.wasm?.bytes > 0 && /^[0-9a-f]{64}$/.test(summary.wasm.sha256 || '')
		? ok('wasm written', `${summary.wasm.bytes} B sha256 ${summary.wasm.sha256.slice(0, 16)}…`)
		: bad('wasm written', JSON.stringify(summary.wasm));
	(fs.existsSync(outWasm) && fs.statSync(outWasm).size === summary.wasm.bytes && sha256(outWasm) === summary.wasm.sha256)
		? ok('wasm file matches the summary')
		: bad('wasm file', 'missing or hash mismatch');
	Array.isArray(summary.wasm?.imports) && summary.wasm.imports.includes('linux.syscall')
		? ok('wasm imports linux.syscall', summary.wasm.imports.join(' '))
		: bad('wasm imports', JSON.stringify(summary.wasm?.imports));
	if (summary.wasm?.gzip) {
		fs.existsSync(`${outWasm}.gz`) && fs.statSync(`${outWasm}.gz`).size === summary.wasm.gzip.bytes
			? ok('--gzip wrote <out>.gz', `${summary.wasm.gzip.bytes} B`)
			: bad('--gzip output', 'missing or size mismatch');
	} else {
		bad('--gzip output', 'summary has no gzip');
	}
	summary.timings?.liftMs > 0 && summary.timings?.linkMs > 0
		? ok('stage timings recorded', `lift ${(summary.timings.liftMs / 1000).toFixed(1)}s link ${(summary.timings.linkMs / 1000).toFixed(1)}s`)
		: bad('stage timings', JSON.stringify(summary.timings));

	/* ---- 2. firmware parses ------------------------------------------- */
	if (summary?.wasm) try {
		const { parseFirmwareContainer, FIRMWARE_FORMAT } = await import(pathToFileURL(FIRMWARE).href);
		parsed = parseFirmwareContainer(gunzipSync(fs.readFileSync(outFw)));
		const manifest = parsed.manifest;
		const entries = manifest.entries;
		const byPath = new Map(entries.map((e) => [e.path, e]));
		const checks = [
			[`firmware format ${FIRMWARE_FORMAT}`, manifest.format === FIRMWARE_FORMAT],
			['firmware blob length matches manifest', parsed.blob.length === manifest.blobBytes && parsed.meta.blobBytes === manifest.blobBytes],
			['firmware carries /bin/busybox', byPath.get('/bin/busybox')?.kind === 'file' && byPath.get('/bin/busybox')?.bytes > 0],
			['firmware carries /bin/sh -> /bin/busybox', byPath.get('/bin/sh')?.kind === 'symlink' && byPath.get('/bin/sh')?.target === '/bin/busybox'],
			['firmware source is the image ref', manifest.source === usedImage],
			['firmware has writable mounts', Array.isArray(manifest.writable) && manifest.writable.includes('/tmp')],
		];
		const failed = checks.filter(([, good]) => !good);
		failed.length === 0
			? ok('--firmware parses with image-firmware.mjs', `${parsed.meta.entries} entries, ${manifest.blobBytes} B blob`)
			: bad('firmware content', failed.map(([name]) => name).join('; '));
	} catch (err) {
		bad('firmware parse', String(err?.stack || err).slice(0, 2000));
	}

	/* ---- 3. boot the guest and run busybox ---------------------------- */
	if (summary.wasm && parsed) {
		const echo = runGuest(outWasm, outFw, ['busybox', 'echo', 'hello']);
		if (echo.error) bad('guest echo', echo.error);
		else if (echo.trap) bad('guest echo', `trap: ${echo.trap}`);
		else if (echo.rc !== 0) bad('guest echo', `exit ${echo.rc}, out ${JSON.stringify(echo.out)}`);
		else if (!echo.out.includes('hello')) bad('guest echo', `output ${JSON.stringify(echo.out)}`);
		else ok('guest runs `busybox echo hello`', `out ${JSON.stringify(echo.out.trim())}, mmu=${echo.mmu}`);

		const list = runGuest(outWasm, outFw, ['busybox', '--list']);
		if (list.error) bad('guest --list', list.error);
		else if (list.trap) bad('guest --list', `trap: ${list.trap}`);
		else {
			const names = new Set(list.out.split('\n').map((s) => s.trim()));
			const wanted = ['sh', 'echo', 'top'].filter((name) => !names.has(name));
			names.size > 0 && wanted.length === 0
				? ok('guest runs `busybox --list`', `${names.size} applets incl. sh/echo/top`)
				: bad('guest --list', `missing ${wanted.join(',')}; out ${JSON.stringify(list.out.slice(0, 400))}`);
		}
	}
	}

	/* ---- 4. dynamic image resolves a module plan (no refusal) --------- */
	/* The old behaviour (refuse anything with PT_INTERP) is gone.  A
	 * --dry-run needs no toolchain, so this stays cheap and offline: it pins
	 * the plan of the stock alpine pair and the exact per-module argv. */
	const dynamicImage = process.env.C6X_TEST_DYNAMIC_IMAGE || 'alpine:3.22';
	if (!dockerImageLocal(dynamicImage)) {
		skipped('dynamic module plan', `${dynamicImage} is not local (pull it once; this test never pulls)`);
	} else {
		const planOut = path.join(work, 'plan-dynamic.wasm');
		const res = sh(
			process.execPath,
			[TOOL, dynamicImage, '--no-pull', '--exe', '/bin/busybox', '--out', planOut, '--dry-run', '--json'],
			{ timeout: 300000 }
		);
		const text = `${res.stdout || ''}${res.stderr || ''}`;
		let payload = null;
		try {
			payload = JSON.parse(String(res.stdout));
		} catch {
			/* keep the text for the message */
		}
		const modules = payload?.plan?.modules ?? [];
		const argv = payload?.argv ?? [];
		const shas = modules.map((m) => m.elfSha256).join(',');
		const good =
			res.status === 0 &&
			!fs.existsSync(planOut) &&
			payload?.dynamic === true &&
			payload?.plan?.ok === true &&
			modules.length === 2 &&
			modules[0]?.guestPath === '/bin/busybox' &&
			modules[1]?.guestPath === '/lib/ld-musl-x86_64.so.1' &&
			modules[1]?.roles?.includes('interp') &&
			modules[1]?.roles?.includes('needed') &&
			modules[1]?.firmwarePath === '/lib/c6os/libc.musl-x86_64.so.1.c6wasm' &&
			/--program-module/.test((argv[0]?.x64lang ?? []).join(' ')) &&
			/--table-base/.test((argv[0]?.x64lang ?? []).join(' ')) &&
			argv[1]?.x64lang?.includes('--module') &&
			argv[1]?.x64lang?.includes('--rtld');
		good
			? ok('dynamic image resolves a 2-module plan', `exit 0, ${modules.length} modules, shas ${shas.slice(0, 34)}…`)
			: bad(
					'dynamic image resolves a 2-module plan',
					`exit ${res.status}, file=${fs.existsSync(planOut)}, plan=${JSON.stringify(payload?.plan?.modules?.map((m) => [m.guestPath, m.roles]))}, argv=${JSON.stringify(argv.map((a) => a.x64lang?.slice(1, 3)))}, text=${text.slice(-500)}`
				);
	}

	/* ---- 5. static but fully stripped builds and boots ---------------- */
	/* busybox:1.36.1-uclibc has no .symtab and no .dynsym: fix-start-sym.py
	 * exits 3 on it, the ELF is lifted as-is and x64lang synthesises the
	 * entries from the code (tools/x64lang/patches/stripped-entry.patch).
	 * The firmware also proves the hardlink dedupe: every busybox applet is a
	 * hardlink of the busybox payload, whose owner is the first path of the
	 * sorted walk (/bin/[ for this image), so a later applet is a 0-byte file
	 * entry with `hardlink` pointing at that owner and the blob carries the
	 * bytes once. */
	const strippedImage = process.env.C6X_TEST_STRIPPED_IMAGE || 'busybox:1.36.1-uclibc';
	if (!dockerImageLocal(strippedImage)) {
		skipped('stripped build', `${strippedImage} is not local (pull/import it once; this test never pulls)`);
	} else {
		const strippedWasm = path.join(work, 'stripped.wasm');
		const strippedFw = path.join(work, 'stripped.c6img.gz');
		const started = Date.now();
		const build = sh(process.execPath, [
			TOOL,
			strippedImage,
			'--no-pull',
			'--exe',
			'/bin/busybox',
			'--out',
			strippedWasm,
			'--gzip',
			'--firmware',
			strippedFw,
			'--json',
			'--x64lang',
			toolchain.bin,
			'--runtime-dir',
			toolchain.runtimeDir,
		], { timeout: BUILD_TIMEOUT_MS });
		const elapsed = ((Date.now() - started) / 1000).toFixed(1);
		const stderr = String(build.stderr || '');
		let strippedSummary = null;
		let strippedParsed = null;
		let buildFailure = null;
		if (build.error && build.error.code === 'ETIMEDOUT') {
			buildFailure = `timed out after ${BUILD_TIMEOUT_MS}ms`;
		} else if (build.status !== 0) {
			let payload = null;
			try {
				payload = JSON.parse(String(build.stdout));
			} catch {
				/* keep stderr */
			}
			buildFailure =
				`exit ${build.status}${payload?.error ? `: ${payload.error}` : `\n${stderr.slice(-4000)}`}` +
				(payload?.hints?.length ? `\nhints: ${payload.hints.join(' | ')}` : '');
		} else {
			try {
				strippedSummary = JSON.parse(String(build.stdout));
			} catch (err) {
				buildFailure = `build json: ${err.message}: ${String(build.stdout).slice(0, 500)}`;
			}
		}
		if (buildFailure) {
			bad('stripped image builds', buildFailure);
		} else {
			strippedSummary.ok === true
				? ok('stripped build exits 0 with a JSON summary', `${elapsed}s wall`)
				: bad('stripped build ok flag', JSON.stringify(strippedSummary).slice(0, 400));
			strippedSummary.exe?.guestPath === '/bin/busybox'
				? ok('stripped entry is /bin/busybox', strippedSummary.exe.mode)
				: bad('stripped entry', `got ${JSON.stringify(strippedSummary.exe?.guestPath)} (mode ${strippedSummary.exe?.mode})`);
			strippedSummary.exe?.elf?.stripped === true &&
			strippedSummary.exe?.elf?.static === true &&
			strippedSummary.exe?.elf?.hasSymtab === false &&
			strippedSummary.exe?.elf?.hasDynsym === false
				? ok('ELF detected as fully stripped static', `funcSymbols=${strippedSummary.exe.elf.funcSymbols}`)
				: bad('stripped ELF flags', JSON.stringify(strippedSummary.exe?.elf));
			strippedSummary.wasm?.bytes > 0 && /^[0-9a-f]{64}$/.test(strippedSummary.wasm.sha256 || '')
				? ok('stripped wasm written', `${strippedSummary.wasm.bytes} B sha256 ${strippedSummary.wasm.sha256.slice(0, 16)}…`)
				: bad('stripped wasm written', JSON.stringify(strippedSummary.wasm));
			fs.existsSync(strippedWasm) &&
			fs.statSync(strippedWasm).size === strippedSummary.wasm.bytes &&
			sha256(strippedWasm) === strippedSummary.wasm.sha256
				? ok('stripped wasm file matches the summary')
				: bad('stripped wasm file', 'missing or hash mismatch');
			Array.isArray(strippedSummary.wasm?.imports) && strippedSummary.wasm.imports.includes('linux.syscall')
				? ok('stripped wasm imports linux.syscall', strippedSummary.wasm.imports.join(' '))
				: bad('stripped wasm imports', JSON.stringify(strippedSummary.wasm?.imports));
			strippedSummary.wasm?.gzip && fs.existsSync(`${strippedWasm}.gz`) &&
			fs.statSync(`${strippedWasm}.gz`).size === strippedSummary.wasm.gzip.bytes
				? ok('stripped --gzip wrote <out>.gz', `${strippedSummary.wasm.gzip.bytes} B`)
				: bad('stripped --gzip output', 'missing or size mismatch');
			strippedSummary.timings?.liftMs > 0 && strippedSummary.timings?.linkMs > 0
				? ok(
						'stripped stage timings recorded',
						`lift ${(strippedSummary.timings.liftMs / 1000).toFixed(1)}s link ${(strippedSummary.timings.linkMs / 1000).toFixed(1)}s`
					)
				: bad('stripped stage timings', JSON.stringify(strippedSummary.timings));
		}

		/* ---- 5b. stripped firmware parses + dedupe -------------------- */
		if (strippedSummary?.wasm) try {
			const { parseFirmwareContainer } = await import(pathToFileURL(FIRMWARE).href);
			const { ImageFs } = await import(pathToFileURL(VFS).href);
			strippedParsed = parseFirmwareContainer(gunzipSync(fs.readFileSync(strippedFw)));
			const manifest = strippedParsed.manifest;
			const bin = manifest.entries.filter((e) => e.path.startsWith('/bin/'));
			/* The dedupe contract (tools/x64-docker-image.mjs): the payload
			 * owner is the FIRST path of the sorted walk — for the official
			 * busybox image that is /bin/[ (it sorts before /bin/busybox), so
			 * /bin/busybox and /bin/echo are 0-byte hardlink rows pointing at
			 * it.  /bin/getconf is an independent small file with its own
			 * bytes, so "one owner" here means one busybox-sized payload. */
			const owners = bin.filter((e) => e.kind === 'file' && e.bytes > 0);
			const payloads = owners.filter((e) => e.bytes > 1000000);
			const owner = payloads[0];
			const hardlinks = bin.filter(
				(e) => e.kind === 'file' && e.bytes === 0 && e.offset === 0 && typeof e.hardlink === 'string' && e.hardlink.length > 0
			);
			const echo = bin.find((e) => e.path === '/bin/echo');
			/* ImageFs is what the page and the adapter read a firmware through:
			 * a hardlink row carries no bytes of its own, so this proves the VFS
			 * aliases the owner's buffer (stat size and read bytes alike). */
			const readVfs = (vfs, p) => {
				const found = vfs.lookup(p);
				if (found.err !== undefined) throw new Error(`vfs lookup ${p} failed (${found.err})`);
				if (found.node.kind !== 'file') throw new Error(`vfs ${p} is a ${found.node.kind}, not a file`);
				return found.node.data;
			};
			const vfs = new ImageFs(manifest, strippedParsed.blob);
			const busyboxBytes = readVfs(vfs, '/bin/busybox');
			const echoBytes = readVfs(vfs, '/bin/echo');
			const shBytes = readVfs(vfs, '/bin/sh');
			const checks = [
				['/bin/echo is a file with an absolute hardlink', echo?.kind === 'file' && typeof echo.hardlink === 'string' && echo.hardlink.startsWith('/')],
				['exactly one /bin payload is the busybox ELF (> 1 MB)', payloads.length === 1],
				["the hardlink row points at the payload owner", owner !== undefined && echo?.hardlink === owner?.path],
				["the hardlink row keeps the owner's size", echo?.size === owner?.size && echo?.bytes === 0 && echo?.offset === 0],
				['at least 100 /bin rows are 0-byte hardlinks', hardlinks.length >= 100],
				["every hardlink row keeps the owner's size", hardlinks.every((e) => e.size === owner?.size)],
				['ImageFs reads /bin/busybox through the hardlink', busyboxBytes.length > 1000000],
				['ImageFs /bin/echo aliases /bin/busybox', Buffer.compare(Buffer.from(echoBytes), Buffer.from(busyboxBytes)) === 0],
				['ImageFs /bin/sh resolves through the hardlink', shBytes.length === busyboxBytes.length],
				['manifest.blobBytes < 8 MiB (busybox bytes once)', manifest.blobBytes < 8 * 1024 * 1024],
				['firmware container < 16 MiB', strippedSummary.firmware?.bytes < 16 * 1024 * 1024],
			];
			const failed = checks.filter(([, good]) => !good);
			failed.length === 0
				? ok(
						'stripped --firmware parses with hardlink dedupe',
						`${strippedParsed.meta.entries} entries, owner ${owner.path} ${owner.bytes} B, ` +
							`${hardlinks.length} hardlink rows, blob ${manifest.blobBytes} B, container ${strippedSummary.firmware.bytes} B`
					)
				: bad(
						'stripped firmware dedupe',
						`${failed.map(([name]) => name).join('; ')} (owner ${owner?.path} ${owner?.bytes} B, ` +
							`echo hardlink ${echo?.hardlink}, ${hardlinks.length} hardlink rows, blob ${manifest.blobBytes} B, ` +
							`container ${strippedSummary.firmware?.bytes} B)`
					);
		} catch (err) {
			bad('stripped firmware parse', String(err?.stack || err).slice(0, 2000));
		}

		/* ---- 5c. boot the synthesised guest --------------------------- */
		if (strippedSummary?.wasm && strippedParsed) {
			const echo = runGuest(strippedWasm, strippedFw, ['busybox', 'echo', 'hello']);
			if (echo.error) bad('stripped guest echo', echo.error);
			else if (echo.trap) bad('stripped guest echo', `trap: ${echo.trap}`);
			else if (echo.rc !== 0) bad('stripped guest echo', `exit ${echo.rc}, out ${JSON.stringify(echo.out)}`);
			else if (!echo.out.includes('hello')) bad('stripped guest echo', `output ${JSON.stringify(echo.out)}`);
			else ok('stripped guest runs `busybox echo hello`', `out ${JSON.stringify(echo.out.trim())}, mmu=${echo.mmu}`);

			const list = runGuest(strippedWasm, strippedFw, ['busybox', '--list']);
			if (list.error) bad('stripped guest --list', list.error);
			else if (list.trap) bad('stripped guest --list', `trap: ${list.trap}`);
			else {
				const names = new Set(list.out.split('\n').map((s) => s.trim()));
				const wanted = ['sh', 'echo', 'top'].filter((name) => !names.has(name));
				names.size > 0 && wanted.length === 0
					? ok('stripped guest runs `busybox --list`', `${names.size} applets incl. sh/echo/top`)
					: bad('stripped guest --list', `missing ${wanted.join(',')}; out ${JSON.stringify(list.out.slice(0, 400))}`);
			}
		}
	}

	return fail === 0 ? 0 : 1;
}

function reportLocalImages() {
	console.log('note: prepare a static image with a static, unstripped busybox, e.g.');
	console.log('      docker import rootfs.tar c6os/x64-docker-guest-test:static');
	console.log('      (busybox:1.36 is a dynamic glibc ELF; 1.36.1-musl/-uclibc are static but stripped,');
	console.log('       and are covered by case 5 through x64lang stripped-entry synthesis, not by this image)');
}

let code = 1;
try {
	code = await main();
} catch (err) {
	bad('harness', String(err?.stack || err));
} finally {
	for (const image of createdImages) {
		sh('docker', ['rmi', '-f', image]);
	}
	try {
		fs.rmSync(work, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
}
console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(code === 0 && fail === 0 ? 0 : 1);