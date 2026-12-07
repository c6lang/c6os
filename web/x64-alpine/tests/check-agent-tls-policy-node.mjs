#!/usr/bin/env node
/*
 * check-agent-tls-policy-node.mjs — the TLS trust model of the *shipped*
 * uya-agent TUI build, measured from inside the shipped x64 guest.
 *
 * THE LIVE REPORT (2026-12-07)
 *   A browser/wasm-guest session against `https://160.202.238.28:7866/v1`
 *   printed
 *       error: 请求失败（网络或 TLS 校验）。检查 base-url / 网络；证书问题
 *                可先用 --probe --tls-verify=none 看指纹。
 *   and the user blamed the base URL.  The endpoint's certificate is issued by
 *   `CN=Freeshare Internal CA, O=Freeshare` — a *private* CA: the server sends
 *   only the leaf, the leaf carries no caIssuers/AIA extension, and the CA
 *   certificate is published nowhere, so no trust store can ever contain it.
 *   That report is the agent's generic transport message (its `kind 0`), which
 *   is only reachable when *no leaf was observed*; every certificate-verification
 *   failure has its own message and prints the observed leaf.  So "the cert is
 *   wrong" was a wrong reading, and `--tls-verify=none` cannot help.
 *   The no-scheme trigger is now fixed at the launch line, not in the agent:
 *   `planAgentModuleArgv()` prepends `https://` to a schemeless `--base-url`,
 *   so `160.202.238.28:7866/v1` reaches the agent as
 *   `https://160.202.238.28:7866/v1` (boot C proves it through the agent's own
 *   `--print-config`).  Rejection is still real and still tested, with values
 *   that are bad *after* normalization: an empty host and a non-http(s) scheme
 *   still fail in the URL parser (HcBadUrl) and the one-shot turn still prints
 *   that same generic report with no leaf.  (A space in the host is not used as
 *   a parser case: measured, the agent parses it and fails in DNS with its own
 *   honest message.)
 *
 * WHAT THIS TEST PINS (so the next report does not have to guess)
 *   1. The policy the page's own launch line runs with: `--print-config`
 *      through the real shell builtin reports `tls_verify = tofu` with an
 *      explicit, writable pin store (`--agent-home /root/.uya-agent`).
 *   2. TOFU works and fails closed: the first handshake with an unseen leaf
 *      pins it (the pin file is read back inside the guest), the same leaf is
 *      trusted again, and a rotated leaf for the same host is rejected without
 *      touching the stored pin.
 *   3. `--ca-bundle` is the TOFU *learn* input, not a chain-mode input: an
 *      unknown leaf whose chain reaches the given CA is learned and trusted.
 *   4. Chain mode reads exactly three hard-coded image paths
 *      (/etc/ssl/certs/ca-certificates.crt, /etc/pki/tls/certs/ca-bundle.crt,
 *      /etc/ssl/cert.pem) — from the shipped agent's own code.  A CA installed
 *      at that path verifies the CA-signed leaf; `--ca-bundle` and
 *      `SSL_CERT_FILE` do NOT affect chain mode, and the test proves that by
 *      giving chain mode a *different* system bundle plus both inputs.
 *   5. Endpoint normalization and honest rejection: a schemeless
 *      `--base-url` reaches the agent as `https://…` (the agent's own
 *      `--print-config` prints the rewritten value), an explicit
 *      `http://…`/`https://…` stays byte-identical, and values that are bad
 *      *after* normalization (an empty host, a non-http(s) scheme) are still
 *      rejected by the parser before any socket.
 *   6. `--tls-verify=none` reaches the endpoint (that is what makes it
 *      tempting) and still prints the leaf, i.e. it is a downgrade, not a fix.
 *
 * NO PRIVATE KEY OR API KEY IS EMBEDDED OR PRINTED.  The throwaway CA keys and
 * leaves are generated at run time under os.tmpdir() and removed; the guest
 * gets a dummy `sk-dummy` key and every server is local (127.0.0.1).
 *
 * The local HTTPS server runs in a *child process* (the guest blocks this
 * thread inside wasm), and guest TCP goes through the same synchronous relay
 * protocol as check-wget-tls-node.mjs.  Honest failure modes: a cert generation
 * error, a missing artifact, a handshake that never completes, an unexpected
 * status or a missing FAILED pin all fail this run.
 *
 * Success ends with exactly:
 * PASS: shipped uya-agent TLS policy = tofu (explicit pin store) + CA trust paths proven
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import https from 'node:https';

/* ------------------------------------------------------------------------- */
/* Server half: this same file re-executed with --serve (must be a child
 * process: the parent parks its only thread inside wasm).  argv:
 *   <state> <certA> <keyA> <certB> <keyB> <certC> <keyC>                    */
if (process.argv[2] === '--serve') {
	const [, , , statePath, certA, keyA, certB, keyB, certC, keyC] = process.argv;
	const state = { a: null, b: null, c: null, requests: [], errors: [] };
	const write = () => {
		const tmp = statePath + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(state));
		fs.renameSync(tmp, statePath);
	};
	const body = JSON.stringify({
		id: 'c6os-tls-test', object: 'response', model: 'c6os-test-model',
		choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }],
		output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }],
	});
	const makeServer = (which, cert, key) => https.createServer(
		{ cert, key, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' },
		(req, res) => {
			let n = 0;
			req.on('data', (c) => { n += c.length; });
			req.on('end', () => {
				state.requests.push({ which, method: req.method, url: req.url, bodyBytes: n });
				write();
				res.writeHead(200, {
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(body),
				});
				res.end(body);
			});
		});
	const a = makeServer('a', fs.readFileSync(certA), fs.readFileSync(keyA));
	const b = makeServer('b', fs.readFileSync(certB), fs.readFileSync(keyB));
	const c = makeServer('c', fs.readFileSync(certC), fs.readFileSync(keyC));
	for (const [name, srv] of [['a', a], ['b', b], ['c', c]]) {
		srv.on('tlsClientError', (e) => { state.errors.push(name + ': ' + e.message); write(); });
	}
	a.listen(0, '127.0.0.1', () => { state.a = a.address().port; write(); });
	b.listen(0, '127.0.0.1', () => { state.b = b.address().port; write(); });
	c.listen(0, '127.0.0.1', () => { state.c = c.address().port; write(); });
	process.on('SIGTERM', () => {
		try { a.close(); b.close(); c.close(); } catch { /* ignore */ }
		process.exit(0);
	});
	setInterval(() => {}, 1 << 30);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const REPO = path.resolve(BASE, '..', '..');
const GUEST = process.env.GUEST || path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const AGENT_GZ = process.env.AGENT_GZ || path.join(BASE, 'build', 'uya-agent-tui.wasm.gz');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');

const failures = [];
const logLines = [];
const ok = (name, detail) => logLines.push('ok   ' + name + (detail ? ' -- ' + detail : ''));
const fail = (name, detail) => {
	failures.push(name + (detail ? ': ' + detail : ''));
	logLines.push('FAIL ' + name + (detail ? ' -- ' + detail : ''));
};
const check = (name, got, want) => {
	if (got === want) ok(name, JSON.stringify(got));
	else fail(name, 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
};
const checkThat = (name, cond, detail) => (cond ? ok(name, detail) : fail(name, detail));

for (const [name, file] of Object.entries({
	c6os: C6OS, guest: GUEST, agentGz: AGENT_GZ,
	imageManifest: path.join(IMAGE_DIR, 'manifest.json'),
	imageBlob: path.join(IMAGE_DIR, 'image.bin'),
})) {
	if (!fs.existsSync(file)) {
		throw new Error('staged asset missing (' + name + '): ' + file +
			'\nrun: node tools/wasm-browser/build-x64-alpine.mjs --quiet');
	}
}

/* ------------------------------------------------------------------------- */
/* Throwaway PKI: one CA, two leaves, plus an unrelated CA.  Leaf A is the
 * "original" certificate, leaf B a rotated one for the same host.  Fresh dates
 * make the host clock irrelevant; nothing leaves os.tmpdir(). */
function sh(cmd, args, cwd) {
	return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function makeCa(dir, stem, cn) {
	const key = path.join(dir, stem + '.key');
	const pem = path.join(dir, stem + '.pem');
	sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650',
		'-keyout', key, '-out', pem, '-subj', '/CN=' + cn + '/O=c6os-test',
		'-addext', 'basicConstraints=critical,CA:TRUE',
		'-addext', 'keyUsage=critical,keyCertSign,cRLSign',
		'-addext', 'subjectKeyIdentifier=hash'], dir);
	return { key, pem, text: fs.readFileSync(pem, 'utf8') };
}

function makePki(dir) {
	const ca = makeCa(dir, 'ca', 'c6os test CA');
	const other = makeCa(dir, 'other-ca', 'c6os unrelated CA');
	const leaves = {};
	for (const name of ['a', 'b', 'c']) {
		const key = path.join(dir, name + '.key');
		const csr = path.join(dir, name + '.csr');
		const pem = path.join(dir, name + '.pem');
		const ext = path.join(dir, name + '.ext');
		sh('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
			'-out', csr, '-subj', '/CN=127.0.0.1'], dir);
		/* A/B: `IP:127.0.0.1` plus a dNSName spelled as the literal host — the
		 * TOFU-learn CA checker (net/x509min) only collects dNSName SANs, so an
		 * IP-only leaf can never be learned for an IP-literal endpoint.  C is
		 * IP-only on purpose: it proves that gap fails closed instead of being
		 * silently accepted.  chain mode (lib/tls x509) handles IP SANs fine. */
		const san = name === 'c' ? 'IP:127.0.0.1' : 'IP:127.0.0.1,DNS:127.0.0.1,DNS:localhost';
		fs.writeFileSync(ext, [
			'subjectAltName=' + san,
			'basicConstraints=critical,CA:FALSE',
			'keyUsage=critical,digitalSignature,keyEncipherment',
			'extendedKeyUsage=serverAuth',
			'subjectKeyIdentifier=hash',
			'authorityKeyIdentifier=keyid,issuer',
			'',
		].join('\n'));
		sh('openssl', ['x509', '-req', '-in', csr, '-CA', ca.pem, '-CAkey', ca.key,
			'-CAcreateserial', '-days', '825', '-sha256', '-extfile', ext, '-out', pem], dir);
		leaves[name] = {
			certPath: pem,
			keyPath: key,
			sha256: createHash('sha256')
				.update(new X509Certificate(fs.readFileSync(pem)).raw).digest('hex'),
		};
	}
	return { ca, other, leaves };
}

async function startServers(pki, dir) {
	const statePath = path.join(dir, 'servers.json');
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', statePath,
		pki.leaves.a.certPath, pki.leaves.a.keyPath,
		pki.leaves.b.certPath, pki.leaves.b.keyPath,
		pki.leaves.c.certPath, pki.leaves.c.keyPath], { stdio: ['ignore', 'inherit', 'inherit'] });
	const read = () => {
		try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
	};
	const deadline = Date.now() + 15000;
	let state = read();
	while (!state || !state.a || !state.b || !state.c) {
		if (Date.now() > deadline) {
			child.kill('SIGKILL');
			throw new Error('TLS server child never listened');
		}
		await new Promise((r) => setTimeout(r, 25));
		state = read();
	}
	let latest = state;
	return {
		portA: state.a,
		portB: state.b,
		portC: state.c,
		seen() { latest = read() || latest; return latest; },
		async close() {
			child.kill('SIGTERM');
			await new Promise((r) => child.once('exit', r));
		},
	};
}

/* ------------------------------------------------------------------------- */
/* The synchronous relay: the page's `options.net` contract is synchronous, so
 * the real node:net sockets live in a worker thread (same protocol as
 * web/x64-alpine/tests/net-sync-worker.mjs). */
const IDX = { SEQ: 0, ACK: 1, KIND: 2, RET: 3, RESLEN: 4, A0: 5, A1: 6, A2: 7, A3: 8, FLAGS: 9 };
const DATA = 128;
const REQ_CAP = 64 * 1024;
const RES_CAP = 256 * 1024;
const RES = DATA + REQ_CAP;
const CMD = { OPEN: 1, CONNECT: 2, SEND: 3, RECV: 4, CLOSE: 5, POLL: 6, GETSOCKOPT: 7, STATS: 8, SHUTDOWN: 9 };

class SyncRelay {
	constructor() {
		this.sab = new SharedArrayBuffer(RES + RES_CAP);
		this.i32 = new Int32Array(this.sab);
		this.bytes = new Uint8Array(this.sab);
		this.worker = new Worker(new URL('./net-sync-worker.mjs', import.meta.url),
			{ workerData: { sab: this.sab } });
		this.worker.unref();
		this.calls = [];
	}
	_call(kind, meta, payload) {
		const I = this.i32;
		const json = Buffer.from(JSON.stringify(meta || {}), 'utf8');
		this.bytes.set(json, DATA);
		I[IDX.A0] = json.length;
		I[IDX.A1] = 0;
		if (payload && payload.length) {
			const off = DATA + json.length;
			const n = Math.min(payload.length, REQ_CAP - json.length);
			this.bytes.set(payload.subarray(0, n), off);
			I[IDX.A1] = n;
		}
		I[IDX.KIND] = kind;
		I[IDX.FLAGS] = 0;
		I[IDX.RET] = 0;
		I[IDX.RESLEN] = 0;
		const seq = (Atomics.load(I, IDX.SEQ) + 1) | 0;
		Atomics.store(I, IDX.SEQ, seq);
		Atomics.notify(I, IDX.SEQ);
		const deadline = Date.now() + 120000;
		for (;;) {
			const ack = Atomics.load(I, IDX.ACK);
			if (ack === seq) break;
			const left = deadline - Date.now();
			if (left <= 0) throw new Error('relay command ' + kind + ' timed out');
			Atomics.wait(I, IDX.ACK, ack, Math.min(left, 100));
		}
		const len = I[IDX.RESLEN] | 0;
		return {
			ret: I[IDX.RET] | 0,
			flags: I[IDX.FLAGS] | 0,
			bytes: len > 0 ? Buffer.from(this.bytes.subarray(RES, RES + len)) : Buffer.alloc(0),
		};
	}
	socket(fd, domain, type, protocol) { this.calls.push(['socket', fd, domain, type]); return this._call(CMD.OPEN, { fd, domain, type, protocol }).ret; }
	connect(fd, host, port) { this.calls.push(['connect', fd, host, port]); return this._call(CMD.CONNECT, { fd, host, port }).ret; }
	send(fd, data) { this.calls.push(['send', fd, data.length]); return this._call(CMD.SEND, { fd }, data).ret; }
	recv(fd, want) {
		const r = this._call(CMD.RECV, { fd, max: want, timeoutMs: 20000 });
		this.calls.push(['recv', fd, r.ret]);
		return { n: r.ret, bytes: r.bytes, eof: !!(r.flags & 1) };
	}
	close(fd) { this.calls.push(['close', fd]); return this._call(CMD.CLOSE, { fd }).ret; }
	getsockopt(fd, level, optname) { return this._call(CMD.GETSOCKOPT, { fd, level, optname }).ret; }
	setsockopt() { return 0; }
	poll(fd, events, timeoutMs) { return this._call(CMD.POLL, { fd, events, timeoutMs }).ret >>> 0; }
	stats() { const r = this._call(CMD.STATS, {}); try { return JSON.parse(r.bytes.toString('utf8')); } catch { return {}; } }
	stop() { try { this._call(CMD.SHUTDOWN, {}); } catch { /* gone */ } return this.worker.terminate(); }
}

class ScriptedTty {
	constructor(input = '') { this.input = Buffer.from(input, 'utf8'); this.pos = 0; this.chunks = []; }
	read(max) {
		if (this.pos >= this.input.length) return new Uint8Array(0);
		const n = Math.min(max, this.input.length - this.pos);
		const out = this.input.subarray(this.pos, this.pos + n);
		this.pos += n;
		return new Uint8Array(out);
	}
	readInto(dst, off, len) { const b = this.read(len); dst.set(b, off); return b.length; }
	poll() { return this.pos < this.input.length ? 0x1 : 0; }
	pollWait() { return 0; }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	setTermios(buf) { this.termios = Buffer.from(buf); }
	windowSize() { return { cols: 120, rows: 40 }; }
	output() { return Buffer.concat(this.chunks).toString('utf8'); }
}

const stripAnsi = (s) => String(s || '')
	.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
	.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');

async function main() {
	const { createRuntime } = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
	const { gunzipSync } = await import('node:zlib');

	try {
		sh('openssl', ['version'], os.tmpdir());
	} catch (e) {
		throw new Error('this test needs the openssl CLI to mint its throwaway CA '
			+ '(openssl req/x509): ' + (e && e.message));
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-agent-tls-'));
	const pki = makePki(dir);
	const servers = await startServers(pki, dir);
	const agentBytes = gunzipSync(fs.readFileSync(AGENT_GZ));
	const c6osBytes = fs.readFileSync(C6OS);
	const guestBytes = fs.readFileSync(GUEST);
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* Every boot starts from the shipped image; a test may then replace one
	 * path with a synthetic node, exactly the way image-extra.mjs does.  The
	 * Alpine bundle really must not trust the test CA, so read it back out of
	 * image.bin first: otherwise the chain checks below would prove nothing. */
	const imageFile = (p) => {
		const row = (manifest.entries || []).find((e) => e.path === p);
		if (!row || row.kind !== 'file') throw new Error('image has no ' + p);
		return blob.subarray(row.offset, row.offset + row.bytes).toString('latin1');
	};
	const alpineBundle = imageFile('/etc/ssl/certs/ca-certificates.crt');
	checkThat('pki.test-ca-absent-from-alpine-bundle',
		!alpineBundle.includes(pki.ca.text.trim()),
		'the shipped bundle must not trust the test CA');

	const makeFs = (overrides = {}) => {
		const imageFs = new ImageFs(manifest, blob);
		for (const [p, text] of Object.entries(overrides)) {
			const bytes = new TextEncoder().encode(text);
			imageFs.nodes.set(p, {
				path: p, kind: 'file', mode: 0o644, ino: imageFs.nextIno++,
				mtimeMs: 1700000000000, data: bytes, extra: true,
			});
		}
		return imageFs;
	};

	const urlA = 'https://127.0.0.1:' + servers.portA + '/v1';
	const urlB = 'https://127.0.0.1:' + servers.portB + '/v1';
	const urlC = 'https://127.0.0.1:' + servers.portC + '/v1';
	const D = '--api-key sk-dummy --no-tui --no-dsh-config --no-save';
	const PROBE = 'uya-agent --probe ' + D;
	const MARK = (n) => 'echo "##R' + n + '##"';

	const boot = async (label, commands, overrides) => {
		/* `true` last: a boot whose last agent run fails on purpose must still
		 * exit 0 as a shell; each run's own status is asserted through
		 * stats().moduleRuns / its transcript. */
		const tty = new ScriptedTty(commands.concat(['true', 'exit', '']).join('\n'));
		const relay = new SyncRelay();
		const rt = await createRuntime({
			c6osWasm: c6osBytes,
			guestWasm: guestBytes,
			agentWasm: agentBytes,
			agentWasmEncoding: 'gzip',
			agentWasmTransferBytes: fs.statSync(AGENT_GZ).size,
			tty,
			fs: makeFs(overrides),
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin'],
			net: relay,
			log: (m) => logLines.push('[' + label + ' host] ' + m),
		});
		let rc = null;
		let trap = null;
		try { rc = rt.run().exitCode; } catch (e) { trap = String((e && e.stack) || e); }
		const out = stripAnsi(tty.output());
		/* markers are printed on their own line; the echoed command line also
		 * contains the marker text, so anchor to a whole line. */
		const parts = out.split(/^##R\d+##\r?$/m);
		const runs = rt.stats().moduleRuns || [];
		await relay.stop().catch(() => {});
		process.stderr.write('[check] ' + label + ' done rc=' + rc + ' runs=' + runs.length + '\n');
		logLines.push('--- ' + label + ' transcript ---');
		logLines.push(out.trimEnd());
		logLines.push('--- ' + label + ' moduleRuns: ' + JSON.stringify(runs.map((r) => ({
			name: r.name, rc: r.rc, trap: r.trap ? String(r.trap).slice(0, 200) : null,
		}))) + ' ---');
		return { out, rc, trap, runs, seg: (n) => parts[n] || '' };
	};

	/* ---- boot A: stock image, the TOFU lifecycle + the learn input ------ */
	const a = await boot('A', [
		MARK(1), 'uya-agent --print-config',
		MARK(2), PROBE + ' --base-url ' + urlA,                       /* fresh -> pin */
		MARK(3), 'cat /root/.uya-agent/tls_pins',                     /* the store, read back */
		MARK(4), PROBE + ' --base-url ' + urlA,                       /* same leaf -> trusted */
		/* Learn is disabled here: with learn on, a rotated leaf that the CA
		 * verifies would be accepted (run 10); this run isolates the pin. */
		MARK(5), PROBE + ' --no-tls-tofu-learn --base-url ' + urlB,   /* rotated -> fail */
		MARK(6), 'cat /root/.uya-agent/tls_pins',                     /* pin unchanged */
		/* The one-shot turn report is what a user sees on a mismatch: it must
		 * name the pin store (leaf C is IP-only, so learn cannot verify it). */
		MARK(7), 'uya-agent --chat --api=openai-completions ' + D + ' --base-url ' + urlC + ' hi',
		/* IP-only SAN: the learn CA checker (net/x509min) only matches dNSName
		 * SANs, so this must fail closed even with the CA given. */
		MARK(8), PROBE + ' --ca-bundle /etc/ssl/certs/c6os-test-ca.pem --base-url ' + urlC,
		MARK(9), 'cat /root/.uya-agent/tls_pins',                     /* C not learned */
		/* dNSName SAN: the same rotation the turn path rejects is learned. */
		MARK(10), PROBE + ' --ca-bundle /etc/ssl/certs/c6os-test-ca.pem --base-url ' + urlB,
		MARK(11), 'cat /root/.uya-agent/tls_pins',                    /* leaf B learned */
	], {
		'/etc/ssl/certs/c6os-test-ca.pem': pki.ca.text,
	});

	/* ---- boot B: chain mode with a system bundle that is a different CA -
	 * Chain mode reads /etc/ssl/certs/ca-certificates.crt (and two other image
	 * paths); give it the unrelated CA and hand it the right CA both ways the
	 * CLI/env offer.  If either input worked, the run would reach HTTP 200. */
	const b = await boot('B', [
		MARK(1), PROBE + ' --tls-verify=chain --ca-bundle /etc/ssl/certs/c6os-test-ca.pem --base-url ' + urlA,
		MARK(2), 'export SSL_CERT_FILE=/etc/ssl/certs/c6os-test-ca.pem',
		MARK(3), PROBE + ' --tls-verify=chain --base-url ' + urlA,
	], {
		'/etc/ssl/certs/ca-certificates.crt': pki.other.text,
		'/etc/ssl/certs/c6os-test-ca.pem': pki.ca.text,
	});

	/* ---- boot C: chain mode with the right CA at the system path, endpoint
	 * normalization, and honest URL rejection. -----------------------------
	 * A schemeless value is no longer a URL error: the launch line rewrites it
	 * to https://… before the agent parses it (the live report's generic
	 * "network or TLS" line was that gap, not a certificate problem).  What
	 * this boot asserts is the new contract -- normalization through the real
	 * launch path, an explicit scheme left byte-identical -- plus rejection of
	 * values that are still bad after normalization. */
	const schemeless = '160.202.238.28:7866/v1';   /* user shape: no scheme */
	const explicitUrl = 'http://127.0.0.1:7866/v1'; /* explicit scheme: unchanged */
	const badEmptyHost = 'https:///v1';            /* empty host: HcBadUrl */
	const badScheme = 'ftp://example.com/v1';      /* not http(s): HcBadUrl */
	/* A space in the host is *not* used as a parser-rejection case: measured,
	 * the agent accepts it and fails in DNS with its own honest message
	 * ("域名解析失败"), so it would pin the resolver, not the URL parser. */
	const c = await boot('C', [
		MARK(1), PROBE + ' --tls-verify=chain --base-url ' + urlA,
		MARK(2), PROBE + ' --tls-verify=none --base-url ' + urlA,
		/* `--print-config` prints what the agent itself received, so this is
		 * the launch line's rewrite measured by the agent, not by the test. */
		MARK(3), 'uya-agent --print-config --base-url ' + schemeless,
		MARK(4), 'uya-agent --print-config --base-url ' + explicitUrl,
		MARK(5), PROBE + " --base-url '" + badEmptyHost + "'",
		MARK(6), PROBE + " --base-url '" + badScheme + "'",
		/* The user-facing turn report for a value the parser still rejects:
		 * the generic transport message with the certificate hint, no leaf. */
		MARK(7), 'uya-agent --chat --api=openai-completions ' + D +
			" --base-url '" + badEmptyHost + "' hi",
		MARK(8), 'uya-agent --chat --api=openai-completions ' + D +
			" --tls-verify=none --base-url '" + badEmptyHost + "' hi",
	], {
		'/etc/ssl/certs/ca-certificates.crt': pki.ca.text,
	});

	const seen = servers.seen();
	logLines.push('--- server seen: ' + JSON.stringify({ requests: seen.requests, errors: seen.errors }) + ' ---');
	await servers.close().catch(() => {});

	/* ---- 1. the policy the page's own launch line runs with ------------- */
	const cfg = a.seg(1);
	checkThat('print-config.tls_verify-tofu', /tls_verify = tofu\b/.test(cfg),
		'expected `tls_verify = tofu` in the builtin launch config');
	checkThat('print-config.tofu_learn-on', /tls_tofu_learn = true\b/.test(cfg),
		'expected tofu learn mode on');
	checkThat('print-config.pin-store-explicit',
		/tls_pins = \/root\/\.uya-agent\/tls_pins\b/.test(cfg),
		'expected --agent-home /root/.uya-agent to resolve the pin store');
	checkThat('print-config.ca-bundle-auto',
		/ca_bundle = \(auto: SSL_CERT_FILE \/ \/etc\/ssl\/certs\/ca-certificates\.crt/.test(cfg),
		'expected the documented auto CA-bundle search');

	/* ---- 2. TOFU pins, re-trusts, and rejects a rotated leaf ------------ */
	checkThat('tofu.fresh.status-200', /probe: HTTP status = 200\b/.test(a.seg(2)),
		'first use against an unseen leaf must reach HTTP 200 after pinning');
	checkThat('tofu.fresh.leaf-a', a.seg(2).includes('leaf_sha256 = ' + pki.leaves.a.sha256),
		'observed leaf must be leaf A');
	checkThat('tofu.pin-file-written',
		a.seg(3).includes('127.0.0.1 ' + pki.leaves.a.sha256),
		'pin file must hold `<host> <leaf sha256>` after first use');
	checkThat('tofu.reuse.status-200', /probe: HTTP status = 200\b/.test(a.seg(4)),
		'the same leaf must be trusted on the second use');
	checkThat('tofu.reuse.no-mismatch', !/指纹与信任记录不符/.test(a.seg(4)));
	const rotated = a.seg(5);
	checkThat('tofu.rotated.fails-closed', !/probe: HTTP status = 200\b/.test(rotated) &&
		/error name = HcPinMismatch/.test(rotated),
		'a different leaf for the same host must be rejected, not printed as 200');
	checkThat('tofu.rotated.pin-unchanged',
		a.seg(6).includes('127.0.0.1 ' + pki.leaves.a.sha256) &&
		!a.seg(6).includes(pki.leaves.b.sha256),
		'the rejected leaf must not overwrite the stored pin');
	/* The probe is terse; the turn report is the one users read, and it must
	 * name the pin file they can clear (no hidden failure). */
	const turnReport = a.seg(7);
	checkThat('turn.mismatch.reported', /指纹与信任记录不符/.test(turnReport),
		'the one-shot turn must report the pin mismatch verbatim');
	checkThat('turn.mismatch.names-pin-store', turnReport.includes('/root/.uya-agent/tls_pins'),
		'the mismatch report must name the pin store the user can clear');

	/* ---- 3. --ca-bundle is the TOFU learn input -------------------------- */
	const ipOnly = a.seg(8);
	checkThat('learn.ip-only-san-fails-closed',
		!/probe: HTTP status = 200\b/.test(ipOnly) && /error name = HcPinMismatch/.test(ipOnly),
		'an IP-only SAN can never be CA-verified by the learn checker (only dNSName is read)');
	checkThat('learn.ip-only-san.pin-unchanged', !a.seg(9).includes(pki.leaves.c.sha256),
		'the refused leaf must not be pinned');
	checkThat('tofu.learn-dns-san.status-200', /probe: HTTP status = 200\b/.test(a.seg(10)),
		'a rotated leaf whose dNSName SAN matches and whose chain reaches --ca-bundle is learned');
	checkThat('tofu.learn-dns-san.leaf-b', a.seg(10).includes('leaf_sha256 = ' + pki.leaves.b.sha256),
		'the learned leaf must be the rotated one');
	checkThat('tofu.learn-dns-san.pin-grown', a.seg(11).includes(pki.leaves.b.sha256),
		'the CA-verified rotation must be appended to the pin store');

	/* ---- 4. chain mode reads the image path, not the CLI/env CA --------- */
	const wrongBundle = b.seg(1);
	checkThat('chain.ca-bundle-ignored', !/probe: HTTP status = 200\b/.test(wrongBundle) &&
		/error name = HcTlsUnsupported/.test(wrongBundle),
		'chain mode must NOT accept --ca-bundle when the system bundle is another CA');
	const envOnly = b.seg(3);
	checkThat('chain.ssl-cert-file-ignored', !/probe: HTTP status = 200\b/.test(envOnly) &&
		/error name = HcTlsUnsupported/.test(envOnly),
		'chain mode must NOT accept SSL_CERT_FILE when the system bundle is another CA');
	checkThat('chain.system-path.status-200', /probe: HTTP status = 200\b/.test(c.seg(1)),
		'a CA at /etc/ssl/certs/ca-certificates.crt must verify the CA-signed leaf');
	checkThat('chain.system-path.leaf-a', c.seg(1).includes('leaf_sha256 = ' + pki.leaves.a.sha256),
		'chain-verified leaf A must be reported');

	/* ---- 5. endpoint normalization + rejection that is still real --------
	 * The launch line rewrites a schemeless value, and the agent's own
	 * `--print-config` proves what it received.  An explicit scheme must stay
	 * byte-identical (http:// must not be silently "upgraded"). */
	const schemelessCfg = c.seg(3);
	const cfgBaseUrl = (t) => (String(t).match(/base_url = [^\n]*/) || ['(no base_url line)'])[0];
	checkThat('normalize.schemeless-to-https',
		/base_url = https:\/\/160\.202\.238\.28:7866\/v1\s+\(source: cli\)/.test(schemelessCfg),
		'a schemeless --base-url must reach the agent as https://160.202.238.28:7866/v1; saw ' +
		cfgBaseUrl(schemelessCfg));
	checkThat('normalize.schemeless.not-raw',
		!/base_url = 160\.202\.238\.28:7866\/v1\s/.test(schemelessCfg),
		'the raw schemeless value must not reach the agent (that was the HcBadUrl gap); saw ' +
		cfgBaseUrl(schemelessCfg));
	const explicitCfg = c.seg(4);
	checkThat('normalize.explicit-scheme-unchanged',
		/base_url = http:\/\/127\.0\.0\.1:7866\/v1\s+\(source: cli\)/.test(explicitCfg) &&
		!/base_url = https:\/\/127\.0\.0\.1:7866/.test(explicitCfg),
		'an explicit http:// scheme must stay byte-identical (no silent upgrade); saw ' +
		cfgBaseUrl(explicitCfg));

	/* Rejection coverage moved to values that are still bad *after*
	 * normalization: the probe must name HcBadUrl and never report HTTP 200.
	 * (A schemeless value is no longer one of these -- it is the normalized,
	 * supported shape above.) */
	const emptyHost = c.seg(5);
	checkThat('bad-url.empty-host-rejected',
		/probe: request failed, error name = HcBadUrl\b/.test(emptyHost) &&
		!/probe: HTTP status = 200\b/.test(emptyHost),
		'an empty host must be rejected by the parser (HcBadUrl), not attempted');
	const nonHttp = c.seg(6);
	checkThat('bad-url.non-http-scheme-rejected',
		/probe: request failed, error name = HcBadUrl\b/.test(nonHttp) &&
		!/probe: HTTP status = 200\b/.test(nonHttp),
		'a non-http(s) scheme must be rejected by the parser (HcBadUrl), not attempted');

	/* The user-facing turn report for a URL the agent still cannot parse: the
	 * generic transport message with the certificate hint and no leaf.  It is
	 * the text in the live report, and it is *not* a TLS failure. */
	const bad = c.seg(7);
	checkThat('bad-url.generic-report',
		/请求失败（网络或 TLS 校验）/.test(bad) &&
		/先用 --probe --tls-verify=none 看指纹/.test(bad),
		'a base-url that is still unparseable must print the generic report + cert hint');
	checkThat('bad-url.not-a-tls-failure',
		!/TLS 握手失败/.test(bad) && !/指纹与信任记录不符/.test(bad) && !/chain 档/.test(bad),
		'the generic report must not be one of the specific TLS failures');
	const badNone = c.seg(8);
	checkThat('bad-url.none-unchanged',
		/请求失败（网络或 TLS 校验）/.test(badNone),
		'--tls-verify=none must not change a URL error (it only skips verification)');

	/* ---- 6. `none` is a downgrade, and it still reports the leaf -------- */
	checkThat('none.status-200', /probe: HTTP status = 200\b/.test(c.seg(2)),
		'--tls-verify=none reaches the endpoint (that is what makes it tempting)');
	checkThat('none.still-prints-leaf', c.seg(2).includes('leaf_sha256 = ' + pki.leaves.a.sha256),
		'even a downgraded probe prints the observed leaf so it can be pinned');

	/* ---- 7. server side: the trust path really carried real requests ---- */
	const hits = (which) => seen.requests.filter((r) => r.which === which && r.method === 'POST').length;
	checkThat('server.a-requested', hits('a') >= 3, 'A hits=' + hits('a'));
	check('server.b-hits', hits('b'), 1);   /* only the learned rotation gets through */
	check('server.c-hits', hits('c'), 0);   /* refused leaves never send a request */

	/* ---- 8. no regressions in the guest itself -------------------------- */
	for (const [label, r, want] of [['A', a, 7], ['B', b, 2], ['C', c, 8]]) {
		check('guest' + label + '.shell-rc', r.rc, 0);
		checkThat('guest' + label + '.no-trap', !r.trap, r.trap ? r.trap.slice(0, 400) : 'none');
		check('guest' + label + '.module-runs', r.runs.length, want);
	}
	checkThat('guest.no-module-trap', a.runs.concat(b.runs, c.runs).every((r) => !r.trap),
		JSON.stringify(a.runs.concat(b.runs, c.runs).filter((r) => r.trap)
			.map((r) => String(r.trap).slice(0, 200))));

	fs.rmSync(dir, { recursive: true, force: true });
	if (failures.length) {
		throw new Error(failures.length + ' failure(s):\n  ' + failures.join('\n  '));
	}
	fs.mkdirSync(LOG_DIR, { recursive: true });
	fs.writeFileSync(path.join(LOG_DIR, 'check-agent-tls-policy-node.log'),
		logLines.join('\n') +
		'\nPASS: shipped uya-agent TLS policy = tofu (explicit pin store) + CA trust paths proven\n');
	console.log(logLines.join('\n'));
	console.log('PASS: shipped uya-agent TLS policy = tofu (explicit pin store) + CA trust paths proven');
}

/* Server mode already started its listeners above and must never run the
 * parent path: that path spawns the server child, so falling through here
 * would fork the whole test once per child (this really happened once). */
if (process.argv[2] !== '--serve') {
	main().catch((err) => {
		console.error(logLines.join('\n'));
		console.error('FAIL: ' + (err && err.stack ? err.stack : err));
		process.exitCode = 1;
	});
}