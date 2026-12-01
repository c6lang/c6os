/* node:child_process shim.  The spike runs with hostExec.enabled = false, so
 * linux-host returns -ENOSYS before calling spawnSync; this shim only exists
 * so the module graph can be bundled without a Node builtin.  If it is ever
 * reached it reports an honest error instead of pretending a child ran. */
const empty = () => new Uint8Array(0);

export function spawnSync(command) {
	const error = new Error(
		'spawnSync is not available in the browser spike: ' + String(command)
	);
	error.code = 'ENOSYS';
	return {
		pid: 0,
		status: 127,
		signal: null,
		output: [null, empty(), empty()],
		stdout: empty(),
		stderr: empty(),
		error,
	};
}

export default { spawnSync };
