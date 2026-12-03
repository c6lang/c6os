#!/usr/bin/env node
/*
 * wasm-linux-abi socket acceptance: a REAL local TCP echo server.
 *
 * This is the end-to-end companion to check-linux-syscall.mjs's deterministic
 * fake c6_wasm_socket_* host imports.  Here:
 *
 *   1. a Node net.createServer echoes bytes on 127.0.0.1:0;
 *   2. echo-guest.c is compiled for wasm32 with the repo's canonical guest
 *      recipe (clang --target=wasm32 ... --sysroot=build/wasm-linux/sysroot
 *      -nostdlib), with the server's ephemeral port baked in;
 *   3. run-x64lang-guest.mjs runs it with C6_WASM_NET=1, which backs the
 *      c6os c6_wasm_socket_* imports with ONE makeImports instance bound to
 *      c6os.exports.memory (tools/wasm-host/imports.mjs + net-worker.mjs);
 *   4. the guest must exit 0 after echoing "ping" and "pong" byte-for-byte,
 *      and the server must have observed exactly one connection carrying
 *      those exact bytes;
 *   5. the same guest is then run with C6_WASM_NET unset: socket(41) must
 *      return -ENOSYS before connect, proving the default path is unchanged.
 *
 * Success ends with exactly:
 *   PASS: wasm-linux-abi TCP echo
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_DIR = path.resolve(
	process.env.WASM_LINUX_ABI_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux-abi')
);
const DEFAULT_C6OS = path.resolve(
	process.argv[2] ||
		process.env.WASM_LINUX_ABI_C6OS ||
		path.join(REPO_ROOT, 'build/wasm-core/c6os.wasm')
);
const RUNNER = path.join(TOOLS_DIR, 'run-x64lang-guest.mjs');
const ECHO_C = path.join(TOOLS_DIR, 'echo-guest.c');
const ECHO_WASM = path.join(BUILD_DIR, 'echo-guest.wasm');
const SYSROOT = path.join(REPO_ROOT, 'build/wasm-linux/sysroot');
const CLANG = process.env.WASM_LINUX_ABI_CLANG || 'clang';
const PASS_LINE = 'PASS: wasm-linux-abi TCP echo';
const EXPECTED_RX = Buffer.from('pingpong', 'latin1');
const EXPECTED_STDOUT = 'echo-ok\n';

function fail(message) {
	console.error(`FAIL: wasm-linux-abi TCP echo: ${message}`);
	process.exit(1);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildGuest(port) {
	if (!fs.existsSync(ECHO_C)) fail(`guest source missing: ${ECHO_C}`);
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a'))) {
		fail(`sysroot missing at ${SYSROOT}; run bash tools/wasm-linux/build-musl.sh`);
	}
	fs.mkdirSync(BUILD_DIR, { recursive: true });
	const args = [
		'--target=wasm32',
		'-O1',
		'-std=c11',
		'-Wall',
		'-Wextra',
		'-Werror',
		`-I${path.join(REPO_ROOT, 'include')}`,
		`--sysroot=${SYSROOT}`,
		'-nostdlib',
		'-static',
		'-Wl,--no-entry',
		'-Wl,--export=_start',
		'-Wl,--export=memory',
		'-Wl,--allow-undefined',
		`-DC6_ECHO_PORT=${port}`,
		'-o',
		ECHO_WASM,
		ECHO_C,
	];
	const built = spawnSync(CLANG, args, { encoding: 'utf8' });
	if (built.error) fail(`could not run clang: ${built.error.message}`);
	if (built.status !== 0) {
		fail(
			`guest compile failed (exit ${built.status ?? 'signal'}): ` +
				String(built.stderr || '').trim()
		);
	}
	const bytes = fs.readFileSync(ECHO_WASM);
	const module = new WebAssembly.Module(bytes);
	const imports = WebAssembly.Module.imports(module);
	const exportsList = WebAssembly.Module.exports(module);
	if (imports.length !== 1 || imports[0].module !== 'linux' ||
		imports[0].name !== 'syscall' || imports[0].kind !== 'function') {
		fail(
			'echo guest must import exactly linux.syscall(function), got ' +
				imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(',')
		);
	}
	for (const wanted of ['_start', 'memory']) {
		if (!exportsList.some((e) => e.name === wanted)) {
			fail(`echo guest does not export '${wanted}'`);
		}
	}
	console.log(
		`guest_build=ok compiler=${CLANG} out=${ECHO_WASM} bytes=${bytes.length} ` +
			`port=${port} imports=linux.syscall`
	);
}

function startEchoServer() {
	const state = {
		connections: 0,
		rx: Buffer.alloc(0),
		echoed: Buffer.alloc(0),
		closed: 0,
		errors: [],
	};
	let resolveClosed = null;
	const closed = new Promise((resolve) => {
		resolveClosed = resolve;
	});
	const server = net.createServer((socket) => {
		state.connections += 1;
		socket.on('data', (chunk) => {
			state.rx = Buffer.concat([state.rx, chunk]);
			state.echoed = Buffer.concat([state.echoed, chunk]);
			socket.write(chunk);
		});
		socket.on('error', (err) => state.errors.push(String(err && err.message || err)));
		socket.on('close', () => {
			state.closed += 1;
			if (resolveClosed !== null) resolveClosed();
		});
	});
	server.on('error', (err) => state.errors.push(String(err && err.message || err)));
	return new Promise((resolve, reject) => {
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			resolve({
				server,
				state,
				closed,
				port: typeof address === 'object' && address ? address.port : 0,
			});
		});
		server.once('error', reject);
	});
}

function runHarness(env) {
	const childEnv = { ...process.env, ...env };
	for (const [key, value] of Object.entries(env)) {
		if (value === null) delete childEnv[key];
	}
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [RUNNER, DEFAULT_C6OS], {
			cwd: REPO_ROOT,
			env: childEnv,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
		}, 120000);
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => { stdout += chunk; });
		child.stderr.on('data', (chunk) => { stderr += chunk; });
		child.on('error', (err) => { clearTimeout(timer); reject(err); });
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, timedOut, stdout, stderr });
		});
	});
}

function expectMatch(label, text, regex) {
	const match = text.match(regex);
	if (!match) fail(`${label}: no match for ${regex}`);
	return match;
}

async function main() {
	if (!fs.existsSync(DEFAULT_C6OS)) {
		fail(`c6os.wasm not found: ${DEFAULT_C6OS}`);
	}
	if (!fs.existsSync(RUNNER)) fail(`runner missing: ${RUNNER}`);

	const echo = await startEchoServer();
	let gateOn = null;
	let gateOff = null;
	try {
		if (!echo.port) fail('echo server did not get an ephemeral port');
		console.log(`echo_server=127.0.0.1:${echo.port} status=listening`);
		buildGuest(echo.port);

		/* ---- gate on: real Node TCP host through makeImports ------------- */
		gateOn = await runHarness({
			C6_WASM_NET: '1',
			WASM_LINUX_ABI_GUEST: ECHO_WASM,
			WASM_LINUX_ABI_BUILD_DIR: BUILD_DIR,
		});
		if (gateOn.timedOut) fail('gate-on harness timed out');
		if (gateOn.code !== 0) {
			console.error('gate-on stdout:\n' + gateOn.stdout);
			console.error('gate-on stderr:\n' + gateOn.stderr);
			console.error(
				`echo-server debug: connections=${echo.state.connections} ` +
					`closed=${echo.state.closed} rx=0x${echo.state.rx.toString('hex')} ` +
					`errors=${echo.state.errors.join(';')}`
			);
			fail(`gate-on harness exited ${gateOn.code ?? gateOn.signal}`);
		}
		if (!gateOn.stdout.includes('net_gate=on adapter=makeImports')) {
			fail('gate-on run did not report its makeImports adapter');
		}
		if (!gateOn.stdout.includes('PASS: wasm-linux-abi x64lang-shaped guest')) {
			fail('gate-on run did not print the runner PASS line');
		}
		expectMatch('guest exit', gateOn.stdout, /guest_exit=0 exit_nr=231/);
		expectMatch('guest stdout', gateOn.stdout, new RegExp(
			'stdout_hex=' + Buffer.from(EXPECTED_STDOUT, 'utf8').toString('hex')
		));
		const socket = expectMatch(
			'socket trace',
			gateOn.stdout,
			/guest_syscall socket\(2, 1, 0, 0, 0, 0\) = (\d+)n/
		);
		const fd = Number(socket[1]);
		if (!(fd >= 3)) fail(`socket returned unexpected fd ${fd}`);
		expectMatch(
			'setsockopt(TCP_NODELAY) trace',
			gateOn.stdout,
			new RegExp(`guest_syscall setsockopt\\(${fd}, 6, 1, \\d+, 4, 0\\) = 0n`)
		);
		expectMatch(
			'connect trace',
			gateOn.stdout,
			new RegExp(`guest_syscall connect\\(${fd}, \\d+, 16, 0, 0, 0\\) = 0n`)
		);
		const sends = gateOn.stdout.match(
			new RegExp(`guest_syscall send\\(${fd}, \\d+, 4, 0, 0, 0\\) = 4n`, 'g')
		) || [];
		const recvs = gateOn.stdout.match(
			new RegExp(`guest_syscall recv\\(${fd}, \\d+, 4, 0, 0, 0\\) = 4n`, 'g')
		) || [];
		if (sends.length !== 2) fail(`expected 2 send(44)=4n, got ${sends.length}`);
		if (recvs.length !== 2) fail(`expected 2 recv(45)=4n, got ${recvs.length}`);

		/* Wait for the server side to observe FIN/close (bounded, no polling loop
		 * that can hang the acceptance). */
		await Promise.race([echo.closed, sleep(5000)]);
		if (echo.state.connections !== 1) {
			fail(`echo server saw ${echo.state.connections} connection(s), want 1`);
		}
		if (!echo.state.rx.equals(EXPECTED_RX)) {
			fail(
				`echo server received 0x${echo.state.rx.toString('hex')} ` +
					`(${JSON.stringify(echo.state.rx.toString('latin1'))}), ` +
					`want 0x${EXPECTED_RX.toString('hex')}`
			);
		}
		if (!echo.state.echoed.equals(EXPECTED_RX)) {
			fail(`echo server echoed 0x${echo.state.echoed.toString('hex')}`);
		}
		if (echo.state.errors.length !== 0) {
			fail('echo server errors: ' + echo.state.errors.join('; '));
		}
		console.log(
			`gate_on=ok guest_exit=0 guest_stdout=${JSON.stringify(EXPECTED_STDOUT)} ` +
				`server_connections=${echo.state.connections} ` +
				`server_rx_hex=${echo.state.rx.toString('hex')} ` +
				`server_echo_hex=${echo.state.echoed.toString('hex')}`
		);
	} finally {
		try { echo.server.close(); } catch { /* ignore */ }
	}

	/* ---- gate off: default stays -ENOSYS (never a fake success) --------- */
	gateOff = await runHarness({
		C6_WASM_NET: null,
		WASM_LINUX_ABI_GUEST: ECHO_WASM,
		WASM_LINUX_ABI_BUILD_DIR: BUILD_DIR,
	});
	if (gateOff.timedOut) fail('gate-off harness timed out');
	if (gateOff.code === 0) fail('gate-off run unexpectedly passed');
	const offText = gateOff.stdout + '\n' + gateOff.stderr;
	if (!offText.includes('net_gate=off socket=ENOSYS')) {
		fail('gate-off run did not report the ENOSYS socket stub');
	}
	if (!/socket\(2, 1, 0, 0, 0, 0\) = -38n/.test(offText)) {
		console.error('gate-off stdout:\n' + gateOff.stdout);
		console.error('gate-off stderr:\n' + gateOff.stderr);
		fail('gate-off socket(41) was not -ENOSYS');
	}
	console.log(
		`gate_off=ok socket(41)=-ENOSYS harness_exit=${gateOff.code} ` +
			'(guest stopped before connect)'
	);

	console.log(PASS_LINE);
}

main().catch((err) => {
	fail(`unexpected error: ${(err && err.stack) || err}`);
});
