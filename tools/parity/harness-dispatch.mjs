#!/usr/bin/env node
/*
 * harness-dispatch.mjs — the two-line hook that turns
 * `tools/x64lang-parity.mjs suite --all-applets ...` into the exhaustive
 * 405-applet corpus run.
 *
 * tools/x64lang-parity.mjs (built by the parity-harness worker) owns the
 * generic `run`/`suite` interface, the corpus format and the first-diff
 * reporting; this module owns only the all-applet arm, so the harness patch
 * and this patch compose without touching each other's files:
 *
 *   import { handleAllApplets } from './parity/harness-dispatch.mjs';
 *   ...
 *   if (await handleAllApplets(process.argv.slice(2))) return;
 *
 * Place that call at the very top of the harness's main(), before its own
 * argument validation, and `suite --all-applets` is routed here.  The hook
 * returns false when `--all-applets` is absent, so the harness behaves
 * exactly as before.
 *
 * Options accepted after `suite --all-applets`:
 *   --backend ir|auto|direct   recorded provenance (default ir)
 *   --jobs N                   parallel cases (default 4)
 *   --timeout-ms N             per-case timeout, a timeout is FAILED-TIMEOUT
 *   --filter RE                only applets matching RE
 *   --image REF                native busybox image (busybox:1.36.1-uclibc)
 *   --guest PATH               wasm guest (default build/parity/guest.wasm)
 *   --firmware PATH            guest firmware (default build/parity/guest.c6img.gz)
 *   --json FILE                write the per-case result document
 *   --dry-run                  validate the corpus without docker/wasm
 */
import path from 'node:path';
import { runAllApplets } from './all-applets.mjs';

export async function handleAllApplets(argv, options = {}) {
	if (!argv.includes('--all-applets')) return false;
	const log = options.log || ((s) => process.stdout.write(s + '\n'));
	const opts = { log };
	for (let i = 0; i < argv.length; i += 1) {
		switch (argv[i]) {
			case '--jobs': opts.jobs = Number(argv[++i]); break;
			case '--timeout-ms': opts.timeoutMs = Number(argv[++i]); break;
			case '--timeout': opts.timeoutMs = Number(argv[++i]) * 1000; break;
			case '--filter': opts.filter = argv[++i]; break;
			case '--image': opts.image = argv[++i]; break;
			case '--guest': opts.guest = argv[++i]; break;
			case '--firmware': opts.firmware = argv[++i]; break;
			case '--backend': opts.backend = argv[++i]; break;
			case '--json': opts.jsonFile = argv[++i]; break;
			case '--dry-run': opts.dryRun = true; break;
			case '--native-only': opts.nativeOnly = true; break;
			case '--wasm-only': opts.wasmOnly = true; break;
			default: break;
		}
	}
	if (opts.jobs !== undefined && !(opts.jobs > 0)) {
		process.stderr.write('[parity] --jobs must be a positive integer\n');
		process.exitCode = 2;
		return true;
	}
	if (opts.timeoutMs !== undefined && !(opts.timeoutMs > 0)) {
		process.stderr.write('[parity] --timeout-ms must be a positive integer\n');
		process.exitCode = 2;
		return true;
	}
	const repo = options.repo || path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
	log('[parity] all-applet suite: ' + path.relative(repo, path.join(repo, 'tools', 'parity', 'applets.json')));
	try {
		const out = await runAllApplets(opts);
		if (out.dryRun) return true;
		process.exitCode = out.ok ? 0 : 1;
	} catch (err) {
		process.stderr.write('[parity] ' + (err && err.message ? err.message : err) + '\n');
		process.exitCode = 2;
	}
	return true;
}