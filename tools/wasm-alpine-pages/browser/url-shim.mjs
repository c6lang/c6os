/* node:url shim.  linux-host.mjs uses only pathToFileURL(), and only for its
 * `invokedAsCli` check; in a Worker bundle import.meta.url is an http(s) URL,
 * so the comparison is false and the CLI branch never runs. */
export function pathToFileURL(filepath) {
	let value = String(filepath).replace(/\\/g, '/');
	if (!value.startsWith('/')) value = '/' + value;
	return new URL('file://' + value);
}

export function fileURLToPath(url) {
	const parsed = new URL(String(url));
	if (parsed.protocol !== 'file:') {
		throw new TypeError('fileURLToPath: not a file URL: ' + String(url));
	}
	return decodeURIComponent(parsed.pathname);
}

/* @jsonjoy.com/fs-node-builtins/lib/url re-exports node:url's URL class. */
export const URL = globalThis.URL;
export const URLSearchParams = globalThis.URLSearchParams;

export default { pathToFileURL, fileURLToPath, URL, URLSearchParams };
