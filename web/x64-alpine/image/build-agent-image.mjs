#!/usr/bin/env node
/*
 * build-agent-image.mjs — build the guest image that HAS the agent in it, and
 * pack it as one `c6os-x64-alpine-image/2` container the page can boot.
 *
 * WHAT IT DOES (in order, each step visible in the log)
 *   1. `docker build` web/x64-alpine/image/Dockerfile.agent — FROM alpine:3.22,
 *      `apk add --no-cache nodejs`, the host-local `uya-agent` ELF installed at
 *      /usr/local/bin/uya-agent (+ an /usr/bin/uya-agent symlink so the guest's
 *      PATH finds it by the bare name).
 *   2. `docker create` + `docker export` + tar -x  -> a rootfs tree.
 *   3. prints `ls -l` + sha256 of /usr/local/bin/uya-agent and /usr/bin/node,
 *      and refuses to go on if either is missing.
 *   4. lifts the agent with the direct backend:
 *        x64lang <rootfs>/usr/local/bin/uya-agent --backend=direct --soft-mmu \
 *                --lift-all --argv uya-agent,--version -o agent.wasm --stats
 *      (the direct backend bakes argv into the module: this program module
 *      always runs as `uya-agent --version`, which is what makes it a
 *      non-interactive, assertable guest program.  The row records it.)
 *   5. packs the rootfs (`packRootfs`, the same walker the /1 packer uses) plus
 *      TWO module rows:
 *        /bin/busybox            kind "image"    the entry row, BYTE-IDENTICAL
 *                                                to the default container's
 *                                                (reused from it, and the
 *                                                rootfs's own /bin/busybox is
 *                                                asserted to be the same ELF)
 *        /usr/local/bin/uya-agent kind "program"  the lifted agent
 *      and writes the gzipped container.
 *
 * WHY A SECOND CONTAINER AND NOT THE DEFAULT ONE
 *   The agent module is 95,687,817 B of wasm (~91 MiB) — a boot that carries it
 *   inflates a ~140 MB container and compiles 95 MB of wasm before the shell
 *   prompt.  That is not the default boot's job (image/image.c6img.gz stays
 *   byte-identical, 6,456,775 B), so this container is a SEPARATE asset:
 *   image/image-agent.c6img.gz, booted with `?firmware=./image/image-agent.c6img.gz`.
 *   See the README section "The agent image" for the measured numbers.
 *
 * USAGE
 *   node web/x64-alpine/image/build-agent-image.mjs --agent ~/.local/bin/uya-agent
 *   node web/x64-alpine/image/build-agent-image.mjs --rootfs /tmp/r --x64lang /tmp/x64lang
 *
 * OPTIONS
 *   --agent <file>        host-local uya-agent ELF (default ~/.local/bin/uya-agent)
 *   --x64lang <bin>       the lifter (default $X64LANG_BIN, then `x64lang` on PATH)
 *   --tag <ref>           docker tag to build/export (default c6os/alpine-agent:3.22)
 *   --rootfs <dir>        reuse an already-extracted rootfs (no docker build/export)
 *   --out <file>          container to write
 *                         (default web/x64-alpine/image/image-agent.c6img.gz)
 *   --busybox-from <file> the container whose /bin/busybox row is reused
 *                         (default web/x64-alpine/image/image.c6img.gz)
 *   --agent-argv <a,b,c>  argv baked into the agent module (default uya-agent,--version)
 *   --with-node-payload   ship the files `apk add nodejs` added (~71.6 MB, the
 *                         node ELF and its 19 DSOs).  DEFAULT: they are
 *                         WITHHELD, because /usr/bin/node cannot be lifted yet
 *                         — the container records every withheld path in
 *                         manifest.withheld instead of shipping dead weight
 *   --try-node            also attempt the real node lift through
 *                         tools/x64-docker-guest.mjs and record its refusal in
 *                         manifest.notLifted (slow: the chain lowers node until
 *                         its per-function cap trips)
 *   --generated-at <iso>  manifest.generatedAt (default: the docker image's
 *                         Created timestamp, so a rebuild of the same image id
 *                         produces the same manifest)
 *   --keep                keep the temp rootfs/work dir (prints the path)
 *   --json                print one machine-readable JSON summary
 *   --help                this text
 *
 * The agent binary is NEVER read from the repo and never written into it: the
 * docker build context is a throwaway directory under /tmp.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');            // web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');      // repo root

const load = (abs) => import(pathToFileURL(abs).href);
const { extractRootfsTar, packRootfs } = await load(path.join(REPO, 'tools', 'x64-docker-image.mjs'));
const { x64langDirectArgs, moduleTableBase } = await load(path.join(REPO, 'tools', 'x64-docker-guest.mjs'));
const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));

const DOCKERFILE = path.join(HERE, 'Dockerfile.agent');
const DEFAULT_TAG = 'c6os/alpine-agent:3.22';
const DEFAULT_OUT = path.join(HERE, 'image-agent.c6img.gz');
const DEFAULT_BUSYBOX_FROM = path.join(HERE, 'image.c6img.gz');
const GZIP_LEVEL = 6;                              // the container's own level
const WORK_ROOT = '/tmp/c6os-agent-image';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const mb = (n) => (n / 1048576).toFixed(1) + ' MiB';

function log(line = '') {
	process.stdout.write(line + '\n');
}

function fail(code, message, hints = []) {
	const err = new Error(message);
	err.code = code;
	err.hints = hints;
	throw err;
}

/* ------------------------------------------------------------------- args -- */

function usage() {
	const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
	const start = text.indexOf('/*') + 2;
	const end = text.indexOf('*/');
	return text.slice(start, end).replace(/^ \* ?/gm, '');
}

function parseArgs(argv) {
	const opts = {
		agent: path.join(os.homedir(), '.local', 'bin', 'uya-agent'),
		x64lang: process.env.X64LANG_BIN || null,
		tag: DEFAULT_TAG,
		rootfs: null,
		out: DEFAULT_OUT,
		busyboxFrom: DEFAULT_BUSYBOX_FROM,
		agentArgv: ['uya-agent', '--version'],
		withNodePayload: false,
		tryNode: false,
		generatedAt: null,
		keep: false,
		json: false,
		help: false,
	};
	const need = (i, flag) => {
		if (i + 1 >= argv.length) throw fail('EUSAGE', `${flag} needs a value`);
		return argv[i + 1];
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case '--agent': opts.agent = need(i, arg); i++; break;
			case '--x64lang': opts.x64lang = need(i, arg); i++; break;
			case '--tag': opts.tag = need(i, arg); i++; break;
			case '--rootfs': opts.rootfs = path.resolve(need(i, arg)); i++; break;
			case '--out': opts.out = path.resolve(need(i, arg)); i++; break;
			case '--busybox-from': opts.busyboxFrom = path.resolve(need(i, arg)); i++; break;
			case '--agent-argv':
				opts.agentArgv = need(i, arg).split(',').map((s) => s.trim()).filter((s) => s.length > 0);
				if (opts.agentArgv.length === 0) throw fail('EUSAGE', '--agent-argv is empty');
				i++;
				break;
			case '--try-node': opts.tryNode = true; break;
			case '--with-node-payload': opts.withNodePayload = true; break;
			case '--generated-at': opts.generatedAt = need(i, arg); i++; break;
			case '--keep': opts.keep = true; break;
			case '--json': opts.json = true; break;
			case '--help': case '-h': opts.help = true; break;
			default: throw fail('EUSAGE', `unknown argument ${JSON.stringify(arg)}`);
		}
	}
	return opts;
}

/* ----------------------------------------------------------------- docker -- */

function docker(args, opts = {}) {
	try {
		return execFileSync(process.env.DOCKER || 'docker', args, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit'],
			maxBuffer: 64 * 1024 * 1024,
			...opts,
		});
	} catch (err) {
		const stderr = String(err.stderr || '').trim();
		throw fail('EDOCKER', `docker ${args[0]} failed${stderr ? `:\n${stderr}` : ` (exit ${err.status})`}`);
	}
}

/** Stage a build context (Dockerfile + the agent as ./uya-agent) and build. */
function buildImage(opts, ctxDir) {
	if (!fs.existsSync(opts.agent)) {
		throw fail('EAGENT', `the agent binary is not at ${opts.agent}`, [
			'pass --agent <path>; the binary is host-local and never committed',
		]);
	}
	fs.mkdirSync(ctxDir, { recursive: true });
	fs.copyFileSync(DOCKERFILE, path.join(ctxDir, 'Dockerfile'));
	fs.copyFileSync(opts.agent, path.join(ctxDir, 'uya-agent'));
	fs.chmodSync(path.join(ctxDir, 'uya-agent'), 0o755);
	log(`docker build -t ${opts.tag}  (context ${ctxDir}: Dockerfile + uya-agent)`);
	docker(['build', '--platform', 'linux/amd64', '-t', opts.tag, '-f', path.join(ctxDir, 'Dockerfile'), ctxDir],
		{ stdio: ['ignore', 'inherit', 'inherit'] });
	return docker(['image', 'inspect', '--format', '{{.Id}}|{{.Created}}', opts.tag]).trim();
}

/** `docker create` + `docker export` + tar -x -> rootfs tree. */
function exportRootfs(opts, tarPath, rootfsDir) {
	const cid = docker(['create', '--platform', 'linux/amd64', opts.tag]).trim();
	try {
		log(`docker export ${cid.slice(0, 12)} -> ${tarPath}`);
		docker(['export', '--output', tarPath, cid], { stdio: ['ignore', 'ignore', 'inherit'] });
	} finally {
		try { docker(['rm', '-f', cid], { stdio: 'ignore' }); } catch { /* already gone */ }
	}
	log(`extract ${tarPath} -> ${rootfsDir}`);
	extractRootfsTar(tarPath, rootfsDir);
	return rootfsDir;
}

/* ------------------------------------------------------------------ rootfs -- */

function statOf(rootfs, guestPath) {
	const abs = path.join(rootfs, guestPath);
	let st;
	try {
		st = fs.statSync(abs);
	} catch {
		return null;
	}
	const buf = fs.readFileSync(abs);
	return { path: guestPath, bytes: buf.length, sha256: sha256(buf), mode: (st.mode & 0o7777).toString(8) };
}

function lsLine(rootfs, guestPath) {
	const abs = path.join(rootfs, guestPath);
	const out = execFileSync('ls', ['-l', abs], { encoding: 'utf8' }).trim();
	return out;
}

/* -------------------------------------------------------------------- lift -- */

function resolveX64lang(explicit) {
	const candidates = [explicit, process.env.X64LANG_BIN].filter((v) => typeof v === 'string' && v.length > 0);
	for (const c of candidates) {
		if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
		const found = execFileSync('sh', ['-c', `command -v ${JSON.stringify(c)} 2>/dev/null || true`], { encoding: 'utf8' }).trim();
		if (found) return found;
	}
	throw fail('EX64LANG', 'x64lang not found', [
		'pass --x64lang <path> or set $X64LANG_BIN',
		'the chain is built per docs/x64lang-patch-chain.md (this tree\'s reference lifter: /tmp/v6k/build/x64lang)',
	]);
}

/**
 * Lift one guest ELF with the direct backend and return
 * `{ wasm, bytes, sha256, stats, argv, command }`.  A refusal is rethrown with
 * the lifter's own last lines attached (never swallowed).
 */
function liftDirect(x64lang, elfAbs, outAbs, argv) {
	const args = x64langDirectArgs({ elf: elfAbs, out: outAbs, argv, stats: true });
	const command = `${x64lang} ${args.join(' ')}`;
	log('lift    ' + command);
	let stderr = '';
	try {
		stderr = execFileSync(x64lang, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
	} catch (err) {
		stderr = String(err.stderr || '') + String(err.stdout || '');
		const tail = stderr.trim().split('\n').slice(-6).join('\n');
		throw fail('ELIFT', `the lifter refused ${elfAbs}:\n${tail}`, [command]);
	}
	const wasm = fs.readFileSync(outAbs);
	const statsLine = stderr.split('\n').filter((l) => /backend=direct|modules=/.test(l)).slice(-1)[0] || '';
	return { wasm, bytes: wasm.length, sha256: sha256(wasm), stats: statsLine.trim(), argv, command };
}

/* -------------------------------------------------------------------- node -- */

/**
 * Attempt the real `/usr/bin/node` lift through `tools/x64-docker-guest.mjs`
 * and return its verdict.  That tool is the one that resolves the ELF's
 * DT_NEEDED closure inside the rootfs and passes `--lib` per DSO; x64lang alone
 * stops earlier ("DT_NEEDED 'libz.so.1' ... not found").  A refusal is data:
 * `{ ok: false, refusal, plan: { modules, total } }`, never an exception.
 */
function tryNodeLift(x64lang, rootfsDir, outAbs) {
	const tool = path.join(REPO, 'tools', 'x64-docker-guest.mjs');
	const args = [tool, '--rootfs', rootfsDir, '--exe', '/usr/bin/node', '--backend=direct',
		'--x64lang', x64lang, '--out', outAbs, '--argv', 'node,--version'];
	const command = `node ${args.join(' ')}`;
	let stderr = '';
	try {
		execFileSync(process.execPath, args, {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
		});
		const wasm = fs.readFileSync(outAbs);
		return { path: '/usr/bin/node', ok: true, bytes: wasm.length, sha256: sha256(wasm), command };
	} catch (err) {
		stderr = String(err.stderr || '') + String(err.stdout || '');
		const lines = stderr.split('\n').map((l) => l.replace(/^x64-docker-guest: /, '').trimEnd());
		const pick = (re) => (lines.find((l) => re.test(l)) || '').replace(/^\s+/, '');
		const planValue = (label) =>
			(lines.find((l) => new RegExp(`^plan\\s+${label}:`).test(l)) || '').replace(/^plan\s+\w+:\s*/, '');
		const refusal = lines.filter((l) => l.startsWith('x64lang:')).slice(-1)[0] || '';
		return {
			path: '/usr/bin/node',
			ok: false,
			refusal,
			plan: {
				exe: pick(/^exe\s+\/usr\/bin\/node/),
				modules: planValue('modules'),
				total: planValue('total'),
			},
			command,
		};
	}
}

/* ----------------------------------------------------------------- rootfs -- */

/**
 * The files `apk add nodejs` added: every regular file / symlink in the
 * exported rootfs that the BASE image (the default container's manifest) does
 * not have, except `keepPaths` (the agent's own two paths).
 *
 * Directories are never removed — dropping `/usr/lib` would take the base
 * image's own files with it — and the walk is `packRootfs`'s, so a hardlink or
 * special node is classified exactly as the packer will classify it.
 * Deletes them from `rootfsDir` and returns the record the manifest carries.
 */
function withholdAddedFiles(rootfsDir, baseManifest, keepPaths) {
	const base = new Set(baseManifest.entries.map((e) => e.path));
	const keep = new Set(keepPaths);
	const probe = packRootfs(rootfsDir, { source: 'probe', sourceSha256: 'probe' });
	const added = probe.manifest.entries.filter((e) =>
		(e.kind === 'file' || e.kind === 'symlink') && !base.has(e.path) && !keep.has(e.path));
	const withheld = { paths: [], files: 0, symlinks: 0, bytes: 0 };
	for (const e of added) {
		withheld.paths.push(e.path);
		if (e.kind === 'file') {
			withheld.files += 1;
			withheld.bytes += e.bytes || 0;
		} else {
			withheld.symlinks += 1;
		}
		fs.rmSync(path.join(rootfsDir, e.path), { force: true });
	}
	withheld.paths.sort();
	return withheld;
}

/* -------------------------------------------------------------------- pack -- */

/**
 * The container's module table: the default container's `/bin/busybox` row
 * (byte-identical, so a boot's `busybox --list` cannot drift) plus — when
 * `agent` is given — the lifted agent as `kind: "program"`.
 */
function moduleRows(busyboxRow, busyboxBytes, agent) {
	const rows = [{ ...busyboxRow, offset: 0 }];
	const chunks = [busyboxBytes];
	if (agent) {
		let offset = 0;
		for (const c of chunks) offset += c.length;
		rows.push({
			path: '/usr/local/bin/uya-agent',
			kind: 'program',
			soname: null,
			needed: [],
			module: '/usr/local/bin/uya-agent',
			sha256: agent.sha256,
			elfSha256: agent.elfSha256,
			tableBase: moduleTableBase(rows.length),
			offset,
			bytes: agent.bytes,
			/* informational (the adapter ignores it): the direct backend bakes
			 * argv into the module, so this is the argv it always runs with. */
			argv: [...agent.argv],
		});
		chunks.push(agent.wasm);
	}
	return { rows, modulesBlob: Buffer.concat(chunks) };
}

function containerOf(packed, rows, modulesBlob, extra = null) {
	const manifest = {
		...packed.manifest,
		format: firmware.FIRMWARE_FORMAT_V2,
		modules: rows,
		modulesBytes: modulesBlob.length,
		/* Recorded facts a reader must be able to see without this script:
		 * the node refusal (manifest.notLifted) and the files the container
		 * deliberately left out (manifest.withheld).  They go in BEFORE the
		 * container is serialized — attaching them to the returned manifest
		 * afterwards would leave them out of the bytes on disk. */
		...(extra || {}),
	};
	const container = firmware.serializeFirmwareContainerV2(manifest, packed.blob, modulesBlob);
	return { manifest, container, gz: zlib.gzipSync(container, { level: GZIP_LEVEL }) };
}

/* -------------------------------------------------------------------- main -- */

async function main(argv) {
	const opts = parseArgs(argv);
	if (opts.help) {
		log(usage());
		return 0;
	}
	const t0 = Date.now();
	const workDir = path.join(WORK_ROOT, `build-${process.pid}`);
	fs.mkdirSync(workDir, { recursive: true });
	const rootfsDir = opts.rootfs || path.join(workDir, 'rootfs');
	const cleanup = () => {
		if (opts.keep) {
			log(`kept    ${workDir}`);
			return;
		}
		fs.rmSync(workDir, { recursive: true, force: true });
	};

	try {
		/* ---- 1/2. image + rootfs -------------------------------------- */
		let imageId = null;
		let imageCreated = null;
		if (!opts.rootfs) {
			const built = buildImage(opts, path.join(workDir, 'context'));
			[imageId, imageCreated] = built.split('|');
			exportRootfs(opts, path.join(workDir, 'rootfs.tar'), rootfsDir);
		} else {
			log(`rootfs  reusing ${rootfsDir} (no docker build/export)`);
			if (!fs.existsSync(rootfsDir)) throw fail('ENOROOTFS', `--rootfs ${rootfsDir} does not exist`);
		}

		/* ---- 3. the two files the task asks to see -------------------- */
		const agentStat = statOf(rootfsDir, '/usr/local/bin/uya-agent');
		const nodeStat = statOf(rootfsDir, '/usr/bin/node');
		if (!agentStat) throw fail('ENOAGENT', `${rootfsDir}/usr/local/bin/uya-agent is missing after the export`);
		if (!nodeStat) {
			throw fail('ENONODE', `${rootfsDir}/usr/bin/node is missing: did \`apk add nodejs\` run?`, [
				'the Dockerfile must install nodejs; this script does not fake it',
			]);
		}
		log('');
		log('rootfs  ' + rootfsDir);
		for (const s of [agentStat, nodeStat]) {
			log(`  ${lsLine(rootfsDir, s.path)}`);
			log(`  sha256  ${s.sha256}  ${s.path}  (${s.bytes} B)`);
		}
		log('');

		/* ---- 4. the entry row + the base file list --------------------- *
		 * Both come from the default container: its `/bin/busybox` row is the
		 * one the entry keeps (so `busybox --list` cannot drift) and its
		 * manifest is the base image's file list (used in step 6). */
		const bbParsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(fs.readFileSync(opts.busyboxFrom)));
		const bbRow = (bbParsed.manifest.modules || []).find((m) => m.path === '/bin/busybox');
		if (!bbRow) throw fail('ENOROW', `${opts.busyboxFrom} has no /bin/busybox row`);
		const bbBytes = bbParsed.modules.get(bbRow.path);
		if (!bbBytes) throw fail('ENOROW', `${opts.busyboxFrom} has no bytes for ${bbRow.path}`);
		if (sha256(bbBytes) !== bbRow.sha256) {
			throw fail('EBADROW', `${opts.busyboxFrom}: /bin/busybox bytes do not match the row's sha256`);
		}
		const rootfsBusybox = statOf(rootfsDir, '/bin/busybox');
		if (!rootfsBusybox || rootfsBusybox.sha256 !== bbRow.elfSha256) {
			throw fail('EBBOX', 'the rootfs /bin/busybox is not the ELF the default container\'s row was lifted from', [
				`rootfs   ${rootfsBusybox ? rootfsBusybox.sha256 : 'missing'}`,
				`row      ${bbRow.elfSha256}`,
				'that would make busybox --list drift; refusing to reuse the row',
			]);
		}
		log(`entry   ${bbRow.path} kind ${bbRow.kind} ${bbRow.bytes} B (reused from ${path.basename(opts.busyboxFrom)}; ` +
			`rootfs ELF sha256 matches)`);

		/* ---- 5. node: attempt the REAL lift when asked ----------------- *
		 * Through tools/x64-docker-guest.mjs, because that tool resolves the
		 * ELF's DT_NEEDED closure inside the rootfs and hands the lifter one
		 * --lib per DSO — the lifter alone stops earlier, at DT_NEEDED.  The
		 * refusal is recorded in the manifest; it is never this script's
		 * failure and never a silent skip. */
		const x64lang = resolveX64lang(opts.x64lang);
		log(`x64lang ${x64lang}`);
		let nodeAttempt = null;
		if (opts.tryNode) {
			nodeAttempt = tryNodeLift(x64lang, rootfsDir, path.join(workDir, 'node.wasm'));
			nodeAttempt.elfSha256 = nodeStat.sha256;
			nodeAttempt.elfBytes = nodeStat.bytes;
			log(nodeAttempt.ok
				? `node    LIFTED ${nodeAttempt.bytes} B — a node row can be added now`
				: `node    REFUSED ${nodeAttempt.refusal || '(no lifter line captured)'}  [${nodeAttempt.plan.modules}, ${nodeAttempt.plan.total}]`);
		}

		/* ---- 6. what `apk add nodejs` added, and whether to ship it ---- *
		 * node's files are withheld by default: /usr/bin/node does not lift,
		 * so shipping its 71.6 MB (the ELF, its 19 DSOs and the
		 * ca-certificates it pulled in) would be download-only weight.  Every
		 * withheld path is recorded, so the container never lies about what
		 * it left out. */
		let withheld = null;
		if (!opts.withNodePayload) {
			withheld = withholdAddedFiles(rootfsDir, bbParsed.manifest,
				['/usr/local/bin/uya-agent', '/usr/bin/uya-agent']);
			withheld.reason = 'apk add nodejs: /usr/bin/node does not lift yet (manifest.notLifted); ' +
				'--with-node-payload ships these files';
			log(`withheld ${withheld.files} file(s) + ${withheld.symlinks} symlink(s), ${withheld.bytes} B ` +
				`(the files \`apk add nodejs\` added; --with-node-payload ships them)`);
		}

		/* ---- 7. lift the agent ---------------------------------------- */
		const agent = liftDirect(x64lang, path.join(rootfsDir, 'usr/local/bin/uya-agent'),
			path.join(workDir, 'agent.wasm'), opts.agentArgv);
		agent.elfSha256 = agentStat.sha256;
		log(`agent   ${agent.bytes} B wasm  sha256 ${agent.sha256.slice(0, 16)}…  ${agent.stats}`);

		/* ---- 8. pack with and without the agent row -------------------- */
		const extra = {};
		if (nodeAttempt) extra.notLifted = [nodeAttempt];
		if (withheld) extra.withheld = withheld;
		const packed = packRootfs(rootfsDir, {
			source: `alpine:3.22 + nodejs + uya-agent (web/x64-alpine/image/Dockerfile.agent)`,
			sourceSha256: imageId ? imageId.replace(/^sha256:/, '') : `rootfs:${rootfsDir}`,
			generatedAt: opts.generatedAt || (imageCreated ? new Date(imageCreated).toISOString() : undefined),
		});
		const withoutAgent = moduleRows(bbRow, bbBytes, null);
		const withAgent = moduleRows(bbRow, bbBytes, agent);
		const plain = containerOf(packed, withoutAgent.rows, withoutAgent.modulesBlob, extra);
		const built = containerOf(packed, withAgent.rows, withAgent.modulesBlob, extra);

		fs.mkdirSync(path.dirname(opts.out), { recursive: true });
		fs.writeFileSync(opts.out, built.gz);

		/* ---- report --------------------------------------------------- */
		const rows = built.manifest.modules.map((m) =>
			`  ${m.kind.padEnd(8)} ${m.path.padEnd(26)} ${String(m.bytes).padStart(10)} B  ` +
			`offset ${String(m.offset).padStart(10)}  sha256 ${m.sha256.slice(0, 16)}…  elf ${m.elfSha256.slice(0, 16)}…`);
		log('');
		log(`container ${opts.out}`);
		log(`  rows (${built.manifest.modules.length}):`);
		for (const line of rows) log(line);
		log(`  rootfs    ${packed.counts.entries} entries (${packed.counts.files} files, ` +
			`${packed.counts.symlinks} symlinks), blob ${packed.blob.length} B`);
		log(`  /2 with agent row    ${built.container.length} B uncompressed, ${built.gz.length} B gzip`);
		log(`  /2 without agent row ${plain.container.length} B uncompressed, ${plain.gz.length} B gzip`);
		log(`  agent row costs      ${built.container.length - plain.container.length} B uncompressed, ` +
			`${built.gz.length - plain.gz.length} B gzip`);
		log(`  default page image   ${fs.statSync(opts.busyboxFrom).size} B gzip (unchanged by this build)`);
		if (withheld) {
			log(`  withheld             ${withheld.files} file(s) + ${withheld.symlinks} symlink(s), ` +
				`${withheld.bytes} B — recorded in manifest.withheld.paths`);
		}
		if (nodeAttempt && !nodeAttempt.ok) {
			log(`  node row             none — ${nodeAttempt.refusal || 'the lift was refused'} ` +
				`(manifest.notLifted)`);
		}
		log('');

		if (opts.json) {
			log(JSON.stringify({
				ok: true,
				out: opts.out,
				ms: Date.now() - t0,
				imageId,
				rootfs: { entries: packed.counts.entries, blobBytes: packed.blob.length },
				agent: { bytes: agent.bytes, sha256: agent.sha256, elfSha256: agent.elfSha256, argv: agent.argv },
				node: nodeAttempt,
				withheld: withheld
					? { files: withheld.files, symlinks: withheld.symlinks, bytes: withheld.bytes, paths: withheld.paths }
					: null,
				container: { bytes: built.container.length, gzipBytes: built.gz.length, sha256: sha256(built.gz) },
				withoutAgentRow: { bytes: plain.container.length, gzipBytes: plain.gz.length },
				modules: built.manifest.modules,
			}, null, 2));
		}
		return 0;
	} finally {
		cleanup();
	}
}

main(process.argv.slice(2)).then((code) => {
	process.exitCode = code;
}).catch((err) => {
	process.stderr.write(`build-agent-image: ${err.code || 'EERROR'}: ${err.message}\n`);
	for (const hint of err.hints || []) process.stderr.write(`  - ${hint}\n`);
	process.exitCode = 1;
});
