#!/usr/bin/env node
/*
 * x64-docker-guest-ref.test.mjs — acceptance for local-first image resolution
 * in tools/x64-docker-guest.mjs.
 *
 * This is a *deterministic, offline* gate: it never talks to the real docker
 * daemon, never pulls from a registry and never needs x64lang/wasm-ld.  A fake
 * `docker` executable (a small node script, passed through `--docker`) records
 * every argv it is handed and answers from a config file, so the test can
 * assert the resolver's *ordering* (probe -> [pull] -> create -> export) and
 * the exact strings handed to docker.
 *
 * Coverage is through `--dry-run`, which stops after resolution + rootfs
 * export: that is exactly the half this change touches, and it keeps the gate
 * independent of the (slow, separately tested) lift/link toolchain.
 *
 * Checks:
 *   1. a local-only name (`myapp:1.0`) present in the fake daemon: NO pull
 *      argv, create gets the verbatim string, summary source `local`, exit 0;
 *   2. a local name that is absent: exactly one pull, in the registry case;
 *   3. `--pull` with the image present: pull still happens, before create;
 *   4. `--no-pull` with the image absent: no pull, exit 1, "is not available
 *      locally" + actionable hints;
 *   5. `--pull --no-pull`: usage error, exit 2, no docker invocation;
 *   6. bare image IDs (`9bf0751cbb6f`, `sha256:<64 hex>`): local hit, verbatim
 *      argv, no pull;
 *   7. `docker.io/library/alpine:3.22` still goes through normalizeImageRef
 *      (unchanged canonical form) and pulls once.
 *
 * Success ends with exactly: PASS <n> checks
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'x64-docker-guest.mjs');
const SHIM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'c6x-docker-guest-ref-'));
const SHIM = path.join(SHIM_DIR, 'docker');
const LOG = path.join(SHIM_DIR, 'argv.log');
const CONFIG = path.join(SHIM_DIR, 'config.json');
const ROOTFS_SRC = path.join(SHIM_DIR, 'rootfs-src');

/* 64-hex image ids: the shim hands these back as `sha256:<id>` from
 * `image inspect --format '{{.Id}}'`, like the real daemon. */
const ID_LOCAL = '9bf0751cbb6f' + '0'.repeat(52);
const ID_ALPINE = '0d7a267c3bfe' + '1'.repeat(52);

let checks = 0;
let failures = 0;

function check(name, cond, detail = '') {
	checks++;
	if (cond) {
		console.log(`ok   ${name}${detail ? `  (${detail})` : ''}`);
	} else {
		failures++;
		console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
	}
	return !!cond;
}

/* ------------------------------------------------------------ fake docker -- */

const SHIM_SOURCE = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.env.C6X_SHIM_DIR;
const configPath = path.join(dir, 'config.json');
const logPath = path.join(dir, 'argv.log');
const args = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify(args) + '\n');

function readConfig() {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}
function saveConfig(c) {
  fs.writeFileSync(configPath, JSON.stringify(c));
}
function hexOf(id) {
  return String(id).replace(/^sha256:/, '');
}
function findImage(ref, c) {
  if (Object.prototype.hasOwnProperty.call(c.images, ref)) return c.images[ref];
  const hex = hexOf(ref);
  if (/^[0-9a-f]{12,64}$/.test(hex)) {
    for (const key of Object.keys(c.images)) {
      if (hexOf(c.images[key]).startsWith(hex)) return c.images[key];
    }
  }
  return null;
}
function die(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const cmd = args[0];

if (cmd === 'image' && args[1] === 'inspect') {
  let rest = args.slice(2);
  let format = null;
  if (rest[0] === '--format') {
    format = rest[1];
    rest = rest.slice(2);
  }
  const c = readConfig();
  let ref = null;
  let id = null;
  for (const candidate of rest) {
    const found = findImage(candidate, c);
    if (found) {
      ref = candidate;
      id = found;
      break;
    }
  }
  if (!id) die('Error: No such image: ' + rest.join(','));
  if (format && format.indexOf('json') >= 0) {
    process.stdout.write(JSON.stringify({
      Entrypoint: c.entrypoint || [],
      Cmd: c.cmd || [],
      Env: [],
      WorkingDir: '',
    }));
    process.exit(0);
  }
  if (format && format.indexOf('.Id') >= 0) {
    process.stdout.write('sha256:' + hexOf(id) + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([{
    Id: 'sha256:' + hexOf(id),
    Os: 'linux',
    Architecture: c.architecture || 'amd64',
    RepoTags: [ref],
    RepoDigests: [ref.split(':')[0] + '@sha256:' + hexOf(id)],
    Config: { Entrypoint: c.entrypoint || [], Cmd: c.cmd || [] },
  }]));
  process.exit(0);
}

if (cmd === 'pull') {
  const c = readConfig();
  if (c.pullFails) die('Error response from daemon: pull access denied for ' + args[args.length - 1]);
  const ref = args[args.length - 1];
  if (c.pullAdds && !Object.prototype.hasOwnProperty.call(c.images, ref)) {
    c.images[ref] = c.pullId || 'abcdef012345' + '2'.repeat(52);
    saveConfig(c);
  }
  process.stderr.write('pulled ' + ref + '\n');
  process.exit(0);
}

if (cmd === 'create') {
  /* docker create --platform linux/amd64 <ref> true */
  const c = readConfig();
  if (!findImage(args[3], c)) die('Error: No such image: ' + args[3]);
  process.stdout.write('c0'.repeat(32) + '\n');
  process.exit(0);
}

if (cmd === 'export') {
  const c = readConfig();
  const out = args[args.indexOf('-o') + 1];
  const tar = spawnSync('tar', ['-cf', out, '-C', c.rootfsDir, '.'], { encoding: 'utf8' });
  if (tar.error) die(String(tar.error.message));
  if (tar.status !== 0) die('fake tar failed: ' + String(tar.stderr || ''));
  process.exit(0);
}

if (cmd === 'rm') process.exit(0);

process.stderr.write('fake docker: unsupported argv ' + JSON.stringify(args) + '\n');
process.exit(1);
`;

function writeShim() {
	fs.writeFileSync(SHIM, SHIM_SOURCE, { mode: 0o755 });
	fs.chmodSync(SHIM, 0o755);
}

function reset(config) {
	fs.writeFileSync(
		CONFIG,
		JSON.stringify({
			images: {},
			pullAdds: false,
			pullFails: false,
			architecture: 'amd64',
			rootfsDir: ROOTFS_SRC,
			...config,
		})
	);
	fs.writeFileSync(LOG, '');
}

function argvLog() {
	return fs
		.readFileSync(LOG, 'utf8')
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
}

function argvsAt(log, command) {
	return log.filter((args) => args[0] === command);
}

function indexOfCommand(log, command) {
	return log.findIndex((args) => args[0] === command);
}

function runCli(argv) {
	return spawnSync(process.execPath, [TOOL, ...argv, '--docker', SHIM, '--dry-run'], {
		encoding: 'utf8',
		timeout: 120000,
		env: { ...process.env, C6X_SHIM_DIR: SHIM_DIR, C6X_GUEST_WORK: path.join(SHIM_DIR, 'work') },
	});
}

function jsonOf(result) {
	const text = String(result.stdout || '').trim();
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/* --------------------------------------------------------------- fixtures -- */

writeShim();
fs.mkdirSync(path.join(ROOTFS_SRC, 'etc'), { recursive: true });
fs.writeFileSync(path.join(ROOTFS_SRC, 'etc', 'motd'), 'local-first\n');

/* ---- 1. local-only name present -> verbatim, no pull ---------------------- */
reset({ images: { 'myapp:1.0': ID_LOCAL } });
let result = runCli(['myapp:1.0', '--json']);
let summary = jsonOf(result);
let log = argvLog();
let creates = argvsAt(log, 'create');
check('local hit exits 0', result.status === 0, `exit ${result.status}${result.status ? `, stderr ${JSON.stringify(String(result.stderr).slice(-300))}` : ''}`);
check('local hit summary source is local', summary?.source === 'local', JSON.stringify(summary?.source));
check('local hit imageRef is the verbatim string', summary?.imageRef === 'myapp:1.0', JSON.stringify(summary?.imageRef));
check('local hit imageId is the short daemon id', summary?.imageId === '9bf0751cbb6f', JSON.stringify(summary?.imageId));
check('local hit image.source is local', summary?.image?.source === 'local', JSON.stringify(summary?.image?.source));
check('local hit never calls docker pull', argvsAt(log, 'pull').length === 0, `argv: ${JSON.stringify(log)}`);
check(
	'local hit hands create the verbatim ref',
	creates.length === 1 && creates[0].length === 5 && creates[0][3] === 'myapp:1.0' && creates[0][4] === 'true',
	JSON.stringify(creates[0])
);
check('local hit exports after create', indexOfCommand(log, 'create') < indexOfCommand(log, 'export'), `argv: ${JSON.stringify(log.map((a) => a[0]))}`);

/* ---- 2. local name absent -> one pull, registry path --------------------- */
reset({ images: {}, pullAdds: true });
result = runCli(['myapp:1.0', '--json']);
summary = jsonOf(result);
log = argvLog();
check('local miss exits 0 when the pull succeeds', result.status === 0, `exit ${result.status}`);
check('local miss summary source is registry', summary?.source === 'registry', JSON.stringify(summary?.source));
check('local miss pulls exactly once', argvsAt(log, 'pull').length === 1, JSON.stringify(log.filter((a) => a[0] === 'pull')));
check(
	'local miss pulls the ref, before create',
	argvsAt(log, 'pull')[0]?.includes('myapp:1.0') && indexOfCommand(log, 'pull') < indexOfCommand(log, 'create'),
	JSON.stringify(log.map((a) => a[0]))
);

/* ---- 3. --pull with the image present -> pull, before create ------------- */
reset({ images: { 'myapp:1.0': ID_LOCAL } });
result = runCli(['myapp:1.0', '--pull', '--json']);
summary = jsonOf(result);
log = argvLog();
check('--pull exits 0 with a local image present', result.status === 0, `exit ${result.status}`);
check('--pull refreshes even a local hit', argvsAt(log, 'pull').length === 1, JSON.stringify(log.map((a) => a[0])));
check('--pull pulls before create', indexOfCommand(log, 'pull') < indexOfCommand(log, 'create'), JSON.stringify(log.map((a) => a[0])));
check('--pull reports the registry source', summary?.source === 'registry', JSON.stringify(summary?.source));

/* ---- 4. --no-pull with the image absent -> no pull, exit 1 ------------- */
reset({ images: {} });
result = runCli(['myapp:1.0', '--no-pull']);
log = argvLog();
const noPullErr = String(result.stderr || '');
check('--no-pull miss exits 1', result.status === 1, `exit ${result.status}`);
check('--no-pull miss never pulls', argvsAt(log, 'pull').length === 0, JSON.stringify(log.map((a) => a[0])));
check('--no-pull miss says "is not available locally"', /is not available locally/.test(noPullErr), JSON.stringify(noPullErr.slice(-300)));
check('--no-pull miss hints --pull', /pass --pull/.test(noPullErr), JSON.stringify(noPullErr.slice(-300)));
check('--no-pull miss hints docker load', /docker load < img\.tar/.test(noPullErr), JSON.stringify(noPullErr.slice(-300)));

/* ---- 5. --pull --no-pull -> usage error, exit 2, no docker ------------- */
reset({ images: { 'myapp:1.0': ID_LOCAL } });
result = runCli(['myapp:1.0', '--pull', '--no-pull']);
log = argvLog();
check('--pull --no-pull exits 2', result.status === 2, `exit ${result.status}`);
check('--pull --no-pull mentions the conflict', /mutually exclusive/.test(String(result.stderr || '')), JSON.stringify(String(result.stderr || '').slice(0, 200)));
check('--pull --no-pull never runs docker', log.length === 0, JSON.stringify(log));

/* ---- 6. bare image ids -> local hit, verbatim, no pull ------------------- */
for (const ref of ['9bf0751cbb6f', `sha256:${ID_LOCAL}`]) {
	reset({ images: { 'myapp:1.0': ID_LOCAL } });
	result = runCli([ref, '--json']);
	summary = jsonOf(result);
	log = argvLog();
	check(`image id ${ref.slice(0, 18)} exits 0`, result.status === 0, `exit ${result.status}`);
	check(`image id ${ref.slice(0, 18)} is a local hit`, summary?.source === 'local', JSON.stringify(summary?.source));
	check(`image id ${ref.slice(0, 18)} is handed to create verbatim`, argvsAt(log, 'create')[0]?.[3] === ref, JSON.stringify(argvsAt(log, 'create')[0]));
	check(`image id ${ref.slice(0, 18)} never pulls`, argvsAt(log, 'pull').length === 0, JSON.stringify(log.map((a) => a[0])));
}

/* ---- 7. registry-qualified ref -> normalizeImageRef unchanged ------------ */
reset({ images: {}, pullAdds: true, pullId: ID_ALPINE });
result = runCli(['docker.io/library/alpine:3.22', '--json']);
summary = jsonOf(result);
log = argvLog();
const pulls = argvsAt(log, 'pull');
check('registry ref exits 0', result.status === 0, `exit ${result.status}`);
check('registry ref pulls exactly once', pulls.length === 1, JSON.stringify(pulls));
check(
	'registry ref pull argv is the platform pull',
	pulls.length === 1 && JSON.stringify(pulls[0]) === JSON.stringify(['pull', '--platform', 'linux/amd64', 'docker.io/library/alpine:3.22']),
	JSON.stringify(pulls[0])
);
check('registry ref keeps the normalized form', summary?.image?.normalized === 'docker.io/library/alpine:3.22', JSON.stringify(summary?.image?.normalized));
check('registry ref keeps registry/repository/tag', summary?.image?.registry === 'docker.io' && summary?.image?.repository === 'library/alpine' && summary?.image?.tag === '3.22', JSON.stringify(summary?.image && { r: summary.image.registry, p: summary.image.repository, t: summary.image.tag }));
check('registry ref hands create normalizeImageRef().ref', argvsAt(log, 'create')[0]?.[3] === 'docker.io/library/alpine:3.22', JSON.stringify(argvsAt(log, 'create')[0]));

/* ---- 8. a bad local-only spec is a clean usage error, not a parse dump -- */
reset({ images: {} });
result = runCli(['My_Upper!Name']);
log = argvLog();
check('invalid local-only spec exits 2', result.status === 2, `exit ${result.status}`);
check('invalid local-only spec says it is not local/not a registry ref', /is not available locally and is not a valid registry reference/.test(String(result.stderr || '')), JSON.stringify(String(result.stderr || '').slice(0, 300)));
check(
	'invalid local-only spec only probes the local daemon (no pull/create)',
	log.length === 1 && log[0][0] === 'image' && argvsAt(log, 'pull').length === 0 && argvsAt(log, 'create').length === 0,
	JSON.stringify(log)
);

/* ---- 9. --help documents the new surface -------------------------------- */
const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8' });
check('--help exits 0', help.status === 0, `exit ${help.status}`);
check('--help documents --pull', /--pull\b/.test(String(help.stdout || '')));
check('--help documents the local-image form', /<local-image>/.test(String(help.stdout || '')));

/* ---------------------------------------------------------------- finish -- */
try {
	fs.rmSync(SHIM_DIR, { recursive: true, force: true });
} catch {
	/* best effort */
}

if (failures > 0) {
	console.error(`FAIL ${failures}/${checks} checks`);
	process.exit(1);
}
console.log(`PASS ${checks} checks`);