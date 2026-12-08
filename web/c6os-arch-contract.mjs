/* SPDX-License-Identifier: MIT */
/*
 * c6os-arch-contract.mjs — contract v1: the one definition of what an arch
 * module is.
 *
 * The four end modules (browser/node/x64/esp32s3), tools/c6os-arch/index.mjs,
 * tools/c6os-arch/cli.mjs and the tests agree about the arch surface by
 * importing this file instead of by copying field lists into four places.  A
 * contract that lives in prose drifts; this one lives in one frozen object.
 *
 * This file is deliberately browser-safe: no `node:` import and no top-level
 * `process`/`fs`/`Buffer` reference.  The page imports the same constants the
 * CLI uses, so "the ends agree" is enforced at load time rather than promised
 * in a doc.
 *
 * What is frozen here: the end ids, their kind ('wasm-host' | 'native'), their
 * runtime triple, the capability names, the descriptor shape `describe()` must
 * return, and the two ways to check all of it — `conform()` returns a problem
 * list (never throws on a hostile object, so a module still being written on a
 * parallel branch is a report, not a crash) and `assertArch()` throws one
 * ArchError('EBADARCH') that carries every problem at once.
 *
 * Problem codes, and only these, are what callers may switch on:
 *   EBADARCH     not an object / unknown id
 *   ECONTRACT    module-level contract !== ARCH_CONTRACT_VERSION
 *   EKIND        module-level kind does not match ARCH_KINDS[id]
 *   EDESCRIPTOR  describe() missing, threw, or returned a malformed descriptor
 *   ECAPABILITY  capabilities is not an object with all CAPABILITY_NAMES bools
 *   EFACTORY     a 'wasm-host' end is missing createTty/createFs/createNet
 *   ERUN         plan() or run() is not a function
 */

export const ARCH_CONTRACT_VERSION = 1;

export const ARCH_IDS = Object.freeze([
	'c6os-arch-browser',
	'c6os-arch-node',
	'c6os-arch-x64',
	'c6os-arch-esp32s3',
]);

export const ARCH_KINDS = Object.freeze({
	'c6os-arch-browser': 'wasm-host',
	'c6os-arch-node': 'wasm-host',
	'c6os-arch-x64': 'native',
	'c6os-arch-esp32s3': 'native',
});

export const RUNTIMES = Object.freeze({
	'c6os-arch-browser': 'wasm32-unknown-unknown',
	'c6os-arch-node': 'wasm32-unknown-unknown',
	'c6os-arch-x64': 'x86_64-elf',
	'c6os-arch-esp32s3': 'xtensa-esp32s3',
});

export const CAPABILITY_NAMES = Object.freeze([
	'tty',
	'fs',
	'net',
	'cache',
	'clock',
	'process',
	'build',
]);

/* The factories a 'wasm-host' end hands to the page/adapter to build its host
 * bindings.  They are required, not optional: an end that cannot construct a
 * tty/fs/net is not a wasm host, it is a stub. */
export const WASM_HOST_FACTORIES = Object.freeze(['createTty', 'createFs', 'createNet']);

export class ArchError extends Error {
	constructor(code, message) {
		super(message === undefined ? String(code) : String(message));
		this.name = 'ArchError';
		this.code = code;
	}
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

const isStringArray = (value, { nonEmpty = false } = {}) =>
	Array.isArray(value) &&
	(nonEmpty ? value.length > 0 : true) &&
	value.every(isNonEmptyString);

function checkDescriptor(descriptor, arch, push) {
	if (!isObject(descriptor)) {
		push('EDESCRIPTOR', 'describe() did not return an object');
		return;
	}
	if (!ARCH_IDS.includes(descriptor.id)) {
		push(
			'EDESCRIPTOR',
			`descriptor.id ${JSON.stringify(descriptor.id)} is not one of ${ARCH_IDS.join(', ')}`,
		);
	} else {
		if (descriptor.id !== arch.id) {
			push(
				'EDESCRIPTOR',
				`descriptor.id ${descriptor.id} does not match module id ${arch.id}`,
			);
		}
		if (descriptor.contract !== ARCH_CONTRACT_VERSION) {
			push(
				'EDESCRIPTOR',
				`descriptor.contract must be ${ARCH_CONTRACT_VERSION} (got ` +
					`${JSON.stringify(descriptor.contract)})`,
			);
		}
		if (descriptor.kind !== ARCH_KINDS[descriptor.id]) {
			push(
				'EDESCRIPTOR',
				`descriptor.kind must be ${ARCH_KINDS[descriptor.id]} for ${descriptor.id} ` +
					`(got ${JSON.stringify(descriptor.kind)})`,
			);
		}
		if (descriptor.runtime !== RUNTIMES[descriptor.id]) {
			push(
				'EDESCRIPTOR',
				`descriptor.runtime must be ${RUNTIMES[descriptor.id]} for ${descriptor.id} ` +
					`(got ${JSON.stringify(descriptor.runtime)})`,
			);
		}
	}
	if (!isNonEmptyString(descriptor.entry)) {
		push('EDESCRIPTOR', 'descriptor.entry must be a non-empty string (file, symbol or CLI)');
	}
	if (!isStringArray(descriptor.portLayer, { nonEmpty: true })) {
		push(
			'EDESCRIPTOR',
			'descriptor.portLayer must be a non-empty array of repo-relative path strings',
		);
	}
	if (!isStringArray(descriptor.kernelSources, { nonEmpty: true })) {
		push(
			'EDESCRIPTOR',
			'descriptor.kernelSources must be a non-empty array of repo-relative path strings',
		);
	}
	if (!isObject(descriptor.linuxAbi)) {
		push('EDESCRIPTOR', 'descriptor.linuxAbi must be an object');
	} else if (typeof descriptor.linuxAbi.supported !== 'boolean') {
		push('EDESCRIPTOR', 'descriptor.linuxAbi.supported must be a boolean');
	} else if (
		descriptor.linuxAbi.supported === false &&
		!isNonEmptyString(descriptor.linuxAbi.reason)
	) {
		push(
			'EDESCRIPTOR',
			'descriptor.linuxAbi.supported=false requires a non-empty reason naming the blocker',
		);
	}
	if (!isObject(descriptor.capabilities)) {
		push('ECAPABILITY', 'descriptor.capabilities must be an object');
	} else {
		const missing = CAPABILITY_NAMES.filter(
			(name) => typeof descriptor.capabilities[name] !== 'boolean',
		);
		if (missing.length > 0) {
			push('ECAPABILITY', `descriptor.capabilities missing boolean(s): ${missing.join(', ')}`);
		}
	}
	if (!isObject(descriptor.requires)) {
		push('EDESCRIPTOR', 'descriptor.requires must be an object with tools and artifacts arrays');
	} else {
		if (!Array.isArray(descriptor.requires.tools)) {
			push('EDESCRIPTOR', 'descriptor.requires.tools must be an array');
		}
		if (!Array.isArray(descriptor.requires.artifacts)) {
			push('EDESCRIPTOR', 'descriptor.requires.artifacts must be an array');
		}
	}
}

export function conform(arch) {
	const problems = [];
	const push = (code, message) => problems.push({ code, message });
	const id = isObject(arch) && typeof arch.id === 'string' ? arch.id : null;
	const report = () => ({ ok: problems.length === 0, id, problems });

	if (!isObject(arch)) {
		push('EBADARCH', 'arch module is not an object');
		return report();
	}
	if (!ARCH_IDS.includes(arch.id)) {
		push('EBADARCH', `unknown arch id ${JSON.stringify(arch.id)} (known: ${ARCH_IDS.join(', ')})`);
		return report();
	}
	if (arch.contract !== ARCH_CONTRACT_VERSION) {
		push(
			'ECONTRACT',
			`module contract must be ${ARCH_CONTRACT_VERSION} (got ${JSON.stringify(arch.contract)})`,
		);
	}
	if (arch.kind !== ARCH_KINDS[arch.id]) {
		push(
			'EKIND',
			`module kind must be ${ARCH_KINDS[arch.id]} for ${arch.id} ` +
				`(got ${JSON.stringify(arch.kind)})`,
		);
	}
	if (typeof arch.describe !== 'function') {
		push('EDESCRIPTOR', 'describe() is not a function');
	} else {
		let descriptor;
		try {
			descriptor = arch.describe();
		} catch (err) {
			push('EDESCRIPTOR', `describe() threw: ${err && err.message ? err.message : String(err)}`);
		}
		if (descriptor !== undefined) checkDescriptor(descriptor, arch, push);
	}
	if (typeof arch.plan !== 'function') {
		push('ERUN', 'plan() is not a function');
	}
	if (typeof arch.run !== 'function') {
		push('ERUN', 'run() is not a function');
	}
	if (ARCH_KINDS[arch.id] === 'wasm-host') {
		for (const name of WASM_HOST_FACTORIES) {
			if (typeof arch[name] !== 'function') {
				push('EFACTORY', `${arch.id} is a wasm-host end and must export ${name}()`);
			}
		}
	}
	return report();
}

export function assertArch(arch) {
	const result = conform(arch);
	if (!result.ok) {
		const detail = result.problems.map((p) => `${p.code}: ${p.message}`).join('; ');
		const name = result.id === null ? '<unknown arch>' : result.id;
		throw new ArchError('EBADARCH', `${name}: ${detail}`);
	}
	return arch;
}