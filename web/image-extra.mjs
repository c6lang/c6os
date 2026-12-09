/*
 * image-extra.mjs — synthetic read-only nodes layered over the Alpine image.
 *
 * The x64 page runs an unmodified Alpine minirootfs (image/manifest.json +
 * image/image.bin).  A few paths the page must expose are host policy, not
 * upstream image content, so they are installed here as extra read-only nodes
 * in the ImageFs table *inside the VFS*, after the manifest entries: normal
 * path lookup, open/read, stat/statx, access, getdents64 and the execve path
 * checks all resolve them exactly like a manifest file, and none of them can
 * be written (their parent directories are not in manifest.writable, so every
 * mutating call stays -EROFS).  image.bin and manifest.json are untouched.
 *
 *   /etc/hosts         0644  the loopback group docker writes at run time
 *       `docker run` bind-mounts a generated /etc/hosts over the image file,
 *       so `docker export` hands back a ZERO-BYTE placeholder (measured: 0 B
 *       in the alpine:3.22-uya export, 172 B under `docker run`).  Without a
 *       record the guest answered `getent hosts localhost` with rc 2 (getent's
 *       "key not found") and `ping localhost` with "bad address".  The node is
 *       synthesized here, and ONLY when the image's copy is empty/missing: a
 *       rootfs that carries real hosts content keeps it byte for byte.
 *
 *   /etc/hostname      0644  the kernel nodename, one name plus a newline
 *       Same docker-export placeholder (0 B in the export; docker run writes
 *       the random container id there).  The guest `hostname`/`uname -n`
 *       answers come from the wasm kernel's uname() nodename ("c6os", see
 *       GUEST_NODENAME below), never from this file, so an empty file left
 *       `getent hosts $(hostname)` at rc 2 while `hostname` printed a name.
 *       Synthesized here, ONLY when the image's copy is empty/missing, with
 *       exactly the kernel's nodename: the alignment that matters is
 *       file == `hostname` output, not equality with docker's random id.
 *

 *   /etc/resolv.conf   0644  nameserver 127.0.0.1
 *       The net worker answers the guest's own UDP/53 queries (and turns them
 *       into DNS-over-HTTPS) only for 127.0.0.1, so musl getaddrinfo() and
 *       BusyBox wget/nslookup need a resolver that points at the loopback
 *       address.  Alpine ships no resolv.conf at all.
 *
 *   /usr/bin/curl      0755  verbatim copy of web/alpine/image/usr/bin/curl
 *       The POSIX-sh wget-compatible front end the legacy wasm32 page ships.
 *       It is copied byte for byte (see CURL_SUBSET_SH below) so the two pages
 *       run the same, attributable script; it is a /bin/sh script, so it is
 *       invoked as `/bin/sh /usr/bin/curl "$@"` (see PROFILE_APPEND) rather
 *       than execve'd directly.
 *
 *   /etc/profile       0644  image content + the curl shell function
 *       Alpine's /etc/profile exists in the image; the curl() function is
 *       appended to it, so an interactive ash that sources $ENV=/etc/profile
 *       has `curl` available.  The append is byte-for-byte PROFILE_APPEND.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** /etc/resolv.conf: the guest's only resolver is the page's own UDP/53 path. */
export const RESOLV_CONF = 'nameserver 127.0.0.1\n';

/*
 * /etc/hosts: docker's own loopback record, verbatim from
 * `docker run --rm alpine:3.22-uya cat /etc/hosts`.  Three of docker's lines
 * are NOT copied, each for a measured reason:
 *
 *   - `172.17.0.4 <container-id>`  names an address and an id this page has
 *     no such thing as;
 *   - `fe00::`/`ff00::`/`ff02::1`/`ff02::2` are inet6 multicast/mcast-prefix
 *     records, and nothing on this page joins an inet6 group;
 *   - `::1 localhost ip6-localhost ip6-loopback`.  If `::1` also names
 *     `localhost`, musl prefers the IPv6 record: measured, `getent hosts
 *     localhost` then answers `::1 localhost localhost` (which is exactly
 *     docker's answer), and every loopback service this page installs is the
 *     v4 one (the UDP/53 DNS proxy at 127.0.0.1 in RESOLV_CONF).  The page's
 *     `/etc/hosts` therefore names `localhost` at 127.0.0.1 only, so `getent
 *     hosts localhost`, `ping localhost` and a reverse lookup all point at the
 *     address the guest's services actually listen on.  Add that line back and
 *     the v6 record wins again.
 */
export const HOSTS_V4_LOOPBACK = '127.0.0.1\tlocalhost\n';

/*
 * The guest nodename, verbatim from the wasm kernel's uname(): field 1 of
 * the six 65-byte utsname fields, written by lx_uname() in
 * abi/wasm-linux/wasm_linux_abi.c6 (lx_uts_field(ptr, 1u, "c6os"); the
 * adapter forwards uname(63) unchanged apart from the PER_LINUX32 machine
 * rewrite).  BusyBox `hostname` and `uname -n` print this value and never
 * read /etc/hostname, so this page constant is the one place the synthesized
 * /etc/hostname (and the 127.0.1.1 record below) can take the name from:
 * change the kernel string and this must change with it — check-hostname-
 * node.mjs boots the real guest and fails if the two ever disagree.
 */
export const GUEST_NODENAME = 'c6os';

/** /etc/hostname synthesized over docker's placeholder: the kernel nodename. */
export const HOSTNAME_FILE_CONTENT = GUEST_NODENAME + '\n';

/**
 * The text /etc/hosts gets when the image's copy is docker's placeholder.
 *
 * `hostname` is the name the image itself carries in /etc/hostname; the
 * `127.0.1.1` line is docker's (Debian-style) record for it and is omitted
 * when there is no name to put there, so the file never names a host that
 * nothing else agrees with (`hostname`/`uname -n` come from the kernel).
 * The shipped images export /etc/hostname as a zero-byte placeholder too, so
 * in practice the name is the kernel nodename GUEST_NODENAME (installHosts
 * passes it in): without that record `getent hosts $(hostname)` — the name
 * every guest tells the shell it has — answered rc 2.
 */
export function hostsFileContent(hostname = '') {
	const name = String(hostname || '');
	if (!name) return HOSTS_V4_LOOPBACK;
	return HOSTS_V4_LOOPBACK + '127.0.1.1\t' + name + '\n';
}

/**
 * A path whose image row is unusable as content: docker's export writes its
 * run-time bind mounts (/etc/hosts, /etc/hostname, /etc/resolv.conf) out as
 * zero-byte files, and a rootfs may not carry the path at all.
 */
function isPlaceholder(node) {
	return !node || node.kind !== 'file' || !node.data || node.data.length === 0;
}

/**
 * The hostname the IMAGE carries, or '' when it has none.  Only the first
 * line counts (the file is one name plus a newline); an all-NUL or blank file
 * is "none", so the caller falls back to the loopback records alone.
 */
function imageHostname(fs) {
	const node = fs.nodes.get('/etc/hostname');
	if (isPlaceholder(node)) return '';
	const text = decoder.decode(node.data);
	const line = text.split('\n')[0].replace(/\0/g, '').trim();
	return line;
}

/**
 * Install /etc/hostname when — and only when — the image's copy carries no
 * name (docker's zero-byte placeholder, a blank/all-NUL file, or no row at
 * all).  The content is the kernel nodename (GUEST_NODENAME), the very value
 * `hostname`/`uname -n` print, so the file and the kernel agree by
 * construction.  A file that really names the host is left exactly as it is
 * (no row is written for it at all, so its bytes, mode and mtime stay the
 * image's) — alignment with the kernel is then the image's own business,
 * exactly as a non-empty /etc/hosts is.
 */
function installHostname(fs) {
	if (imageHostname(fs)) return;
	const existing = fs.nodes.get('/etc/hostname');
	const data = encoder.encode(HOSTNAME_FILE_CONTENT);
	fs.nodes.set('/etc/hostname', {
		path: '/etc/hostname',
		kind: 'file',
		/* Same inode/mode/mtime as the row it replaces, as in installHosts:
		 * repairing docker's placeholder is not a new file for the guest. */
		mode: existing ? existing.mode : 0o644,
		ino: existing && existing.ino ? existing.ino : fs.nextIno++,
		mtimeMs: (existing && existing.mtimeMs) || EXTRA_MTIME_MS,
		data,
		extra: true,
	});
}

/**
 * Install /etc/hosts when — and only when — the image's copy is a placeholder.
 * A non-empty image file is left exactly as it is (no row is written for it at
 * all, so its bytes, mode and mtime stay the image's).
 */
function installHosts(fs) {
	const existing = fs.nodes.get('/etc/hosts');
	if (!isPlaceholder(existing)) return;
	/* The name recorded at 127.0.1.1 is the one the guest answers to: the
	 * image's own /etc/hostname when it has one, otherwise the kernel
	 * nodename installHostname just synthesized (or this fallback when this
	 * runs standalone).  Never a nameless file: `getent hosts $(hostname)`
	 * must find the name `hostname` prints. */
	const data = encoder.encode(
		hostsFileContent(imageHostname(fs) || GUEST_NODENAME));
	fs.nodes.set('/etc/hosts', {
		path: '/etc/hosts',
		kind: 'file',
		/* Same inode/mode/mtime as the row it replaces: repairing the content
		 * of docker's placeholder is not a new file for the guest. */
		mode: existing ? existing.mode : 0o644,
		ino: existing && existing.ino ? existing.ino : fs.nextIno++,
		mtimeMs: (existing && existing.mtimeMs) || EXTRA_MTIME_MS,
		data,
		extra: true,
	});
}

/**
 * /usr/bin/curl, byte for byte the file web/alpine/image/usr/bin/curl (207
 * lines, sha256 e1e5830725cc80abd09ddc1509760360f72fdc73e7f8169df04e65829bc0d2b5).
 * Kept as an array of lines so it stays readable and diffable; the acceptance
 * check asserts the joined text equals that source file byte for byte.
 */
const CURL_SUBSET_LINES = [
	"#!/bin/sh",
	"# curl (wget-compatible subset) -> real /bin/wget.  NOT libcurl.",
	"# Generated by tools/wasm-alpine-image/build-image.sh; do not edit the copy",
	"# inside the image.  HTTPS uses BusyBox internal TLS, which does NOT verify",
	"# the peer certificate chain.",
	"#",
	"# The image BusyBox has neither the '[' applet nor the test builtin, so this",
	"# script never calls a test command: every conditional below is a `case`, and",
	"# the only features used are while/shift/set --/case/printf/cat/exec, plain",
	"# functions and parameter expansion.  Do not reintroduce a test command.",
	"VERSION='curl (wget-compatible subset, BusyBox v1.38.0)'",
	"",
	"usage() {",
	"\tcat <<'EOF'",
	"Usage: curl [options] URL",
	"curl (wget-compatible subset) runs the real /bin/wget; it is not libcurl.",
	"Supported:",
	"  -s, --silent           suppress wget progress",
	"  -S, --show-error       keep error messages when combined with -s",
	"  -L, --location         accepted (wget follows redirects by default)",
	"  -k, --insecure         accepted (BusyBox TLS never validates certificates)",
	"  -o FILE, --output FILE write the body to FILE",
	"  -O, --remote-name      save under wget's remote file name",
	"  -V, --version          print this implementation's version",
	"  -h, --help             print this help",
	"  URL                    one or more http://, https:// or ftp:// URLs",
	"Without -o/-O the body is written to stdout (wget -O -).",
	"Unsupported: -X/--request, -d/--data*, -H/--header, -I/--head,",
	"  -u/--user and --json exit with status 2 instead of being ignored.",
	"EOF",
	"}",
	"",
	"silent=0",
	"show_error=0",
	"remote_name=0",
	"output=''",
	"urls=''",
	"",
	"# Save one URL, newline-separated.  The separator is split later under a",
	"# newline-only IFS with globbing disabled.",
	"add_url() {",
	"\turls=\"${urls:+$urls",
	"}$1\"",
	"}",
	"",
	"unsupported() {",
	"\tprintf \"curl: unsupported option '%s': this is a wget-compatible subset, not libcurl\\n\" \"$1\" >&2",
	"\texit 2",
	"}",
	"",
	"# `${1+set}` distinguishes \"no argument left\" (unset, what $# says) from an",
	"# explicitly empty argument, which the old $# test could not tell apart.",
	"while :; do",
	"\tcase \"${1+set}\" in",
	"\t\t'')",
	"\t\t\tbreak",
	"\t\t\t;;",
	"\tesac",
	"\tcase \"$1\" in",
	"\t\t--)",
	"\t\t\t# Everything after `--` is a URL, even if it starts with '-'.",
	"\t\t\tshift",
	"\t\t\twhile :; do",
	"\t\t\t\tcase \"${1+set}\" in",
	"\t\t\t\t\t'')",
	"\t\t\t\t\t\tbreak",
	"\t\t\t\t\t\t;;",
	"\t\t\t\tesac",
	"\t\t\t\tadd_url \"$1\"",
	"\t\t\t\tshift",
	"\t\t\tdone",
	"\t\t\tbreak",
	"\t\t\t;;",
	"\t\t-s|--silent)",
	"\t\t\tsilent=1",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-S|--show-error)",
	"\t\t\tshow_error=1",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-L|--location)",
	"\t\t\t# wget follows redirects by default; curl-compatible no-op.",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-k|--insecure)",
	"\t\t\t# Never claim certificate validation: BusyBox TLS has none.",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-O|--remote-name)",
	"\t\t\tremote_name=1",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-o|--output)",
	"\t\t\topt=$1",
	"\t\t\tshift",
	"\t\t\tcase \"${1+set}\" in",
	"\t\t\t\t'')",
	"\t\t\t\t\tprintf 'curl: option %s needs a file argument\\n' \"$opt\" >&2",
	"\t\t\t\t\texit 2",
	"\t\t\t\t\t;;",
	"\t\t\tesac",
	"\t\t\toutput=$1",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t--output=*)",
	"\t\t\toutput=${1#*=}",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-o?*)",
	"\t\t\toutput=${1#-o}",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t-V|--version)",
	"\t\t\tprintf '%s\\n' \"$VERSION\"",
	"\t\t\texit 0",
	"\t\t\t;;",
	"\t\t-h|--help)",
	"\t\t\tusage",
	"\t\t\texit 0",
	"\t\t\t;;",
	"\t\t-X|--request|-d|--data*|-H|--header|-I|--head|-u|--user|--json)",
	"\t\t\tunsupported \"$1\"",
	"\t\t\t;;",
	"\t\t--*=*)",
	"\t\t\tunsupported \"$1\"",
	"\t\t\t;;",
	"\t\t-*)",
	"\t\t\t# Bundled short flags: only s S L k O are accepted.",
	"\t\t\tflags=${1#-}",
	"\t\t\twhile :; do",
	"\t\t\t\tcase \"$flags\" in",
	"\t\t\t\t\t'')",
	"\t\t\t\t\t\tbreak",
	"\t\t\t\t\t\t;;",
	"\t\t\t\tesac",
	"\t\t\t\tflag=${flags%\"${flags#?}\"}",
	"\t\t\t\tflags=${flags#?}",
	"\t\t\t\tcase \"$flag\" in",
	"\t\t\t\t\ts) silent=1 ;;",
	"\t\t\t\t\tS) show_error=1 ;;",
	"\t\t\t\t\tL) ;;",
	"\t\t\t\t\tk) ;;",
	"\t\t\t\t\tO) remote_name=1 ;;",
	"\t\t\t\t\t*)",
	"\t\t\t\t\t\tprintf \"curl: unsupported option '-%s': this is a wget-compatible subset, not libcurl\\n\" \"$flag\" >&2",
	"\t\t\t\t\t\texit 2",
	"\t\t\t\t\t\t;;",
	"\t\t\t\tesac",
	"\t\t\tdone",
	"\t\t\tshift",
	"\t\t\t;;",
	"\t\t*)",
	"\t\t\tadd_url \"$1\"",
	"\t\t\tshift",
	"\t\t\t;;",
	"\tesac",
	"done",
	"",
	"case \"$urls\" in",
	"\t'')",
	"\t\tusage >&2",
	"\t\texit 2",
	"\t\t;;",
	"esac",
	"",
	"set -- /bin/wget",
	"case \"$silent\" in",
	"\t1)",
	"\t\tset -- \"$@\" -q",
	"\t\t;;",
	"esac",
	"case \"$output\" in",
	"\t'')",
	"\t\t# curl's default is stdout, not wget's saved file.",
	"\t\tcase \"$remote_name\" in",
	"\t\t\t0)",
	"\t\t\t\tset -- \"$@\" -O -",
	"\t\t\t\t;;",
	"\t\tesac",
	"\t\t;;",
	"\t*)",
	"\t\tset -- \"$@\" -O \"$output\"",
	"\t\t;;",
	"esac",
	"",
	"# Split the saved URLs on newlines only; disable globbing so a URL with ? or *",
	"# is never expanded against the guest filesystem.",
	"set -f",
	"oldIFS=$IFS",
	"IFS='",
	"'",
	"for url in $urls; do",
	"\tset -- \"$@\" \"$url\"",
	"done",
	"IFS=$oldIFS",
	"set +f",
	"",
	"case \"$silent$show_error\" in",
	"\t10)",
	"\t\t# curl -s is silent about errors too; -sS keeps them visible.",
	"\t\texec \"$@\" 2>/dev/null",
	"\t\t;;",
	"\t*)",
	"\t\texec \"$@\"",
	"\t\t;;",
	"esac",
];

export const CURL_SUBSET_SH = CURL_SUBSET_LINES.join('\n') + '\n';

/**
 * Appended to the image's /etc/profile.  busybox ash defines shell functions
 * from it; /bin/sh is the same BusyBox applet, so the function runs the wget
 * front end through the interpreter instead of execve()ing a script.
 */
export const PROFILE_APPEND = [
	'',
	'# c6os: /usr/bin/curl is a /bin/sh script (the wget-compatible subset), and',
	'# this guest cannot execve a shebang script, so expose it as a function.',
	'curl() { /bin/sh /usr/bin/curl "$@"; }',
	'',
].join('\n');

/**
 * /etc/profile.d/c6os-curl.sh — the profile fragment the interactive shell
 * actually reads.
 *
 * The adapter starts ash with ENV pointing here rather than at /etc/profile.
 * ash does source $ENV (verified with the adapter's F_DUPFD fix), but the
 * stock Alpine /etc/profile cannot be *parsed* by this guest: it runs
 * `: "${HOSTNAME:=$(hostname)}"` and `[ "$(id -u)" -eq 0 ]`, and command
 * substitution hangs the shipped guest (a `$(...)` holding any command never
 * returns — pre-existing and unrelated to the VFS).  Pointing ENV at this
 * profile fragment keeps the same mechanism (ash sources a profile file and
 * defines the function) without wedging the prompt.  /etc/profile still
 * carries the function for hosts whose shell can parse the stock file.
 */
export const ENV_PROFILE_FRAGMENT = [
	'# c6os: sourced by the interactive ash through $ENV (see adapter.mjs',
	'# DEFAULT_ENVP).  /usr/bin/curl is a /bin/sh script and this guest cannot',
	'# execve a shebang script, so run it through the interpreter; the real',
	'# front end underneath is /bin/wget.',
	'curl() { /bin/sh /usr/bin/curl "$@"; }',
	'',
].join('\n');

/** The extra nodes, in table order.  \`append\` concatenates onto the image file. */
export const EXTRA_FILES = [
	{ path: '/etc/resolv.conf', mode: 0o644, content: RESOLV_CONF },
	{ path: '/usr/bin/curl', mode: 0o755, content: CURL_SUBSET_SH },
	{ path: '/etc/profile', mode: 0o644, content: PROFILE_APPEND, append: true },
	{ path: '/etc/profile.d/c6os-curl.sh', mode: 0o644, content: ENV_PROFILE_FRAGMENT },
];

/**
 * The synthetic devfs.  The stock Alpine image has exactly one `/dev` row (an
 * empty directory), so `cat /dev/null`/`open("/dev/ptmx")` answered ENOENT and
 * `echo hi >/dev/null` answered EROFS (ash passes O_CREAT, and an unknown
 * write-open is read-only).  These rows are installed into the same table as
 * the image entries; `vfs.mjs` gives them their behaviour (a char device has no
 * data buffer, and /dev/ptmx allocates a pty pair instead of returning a row).
 *
 * `major`/`minor` are the Linux device numbers; `vfs.mjs` packs them into
 * st_rdev with the glibc encoding so `ls -l /dev` prints the real
 * `crw-rw-rw- 1, 3` style line.
 */
export const EXTRA_DEVICES = [
	{ path: '/dev', kind: 'dir', mode: 0o755 },
	{ path: '/dev/null', kind: 'chr', mode: 0o666, dev: 'null', major: 1, minor: 3 },
	{ path: '/dev/zero', kind: 'chr', mode: 0o666, dev: 'zero', major: 1, minor: 5 },
	/* BusyBox's TLS client reads its handshake randomness from /dev/urandom
	 * (`open_read_close("/dev/urandom", buf, len)` in networking/tls.c).  The
	 * node was missing, so `wget https://...` died in tls_handshake with
	 * ENOENT right after the socketpair fork -- see vfs.mjs chrRead. */
	{ path: '/dev/urandom', kind: 'chr', mode: 0o666, dev: 'urandom', major: 1, minor: 9 },
	{ path: '/dev/tty', kind: 'chr', mode: 0o666, dev: 'tty', major: 5, minor: 0 },
	{ path: '/dev/ptmx', kind: 'chr', mode: 0o666, dev: 'ptmx', major: 5, minor: 2 },
	/* Devpts root: empty here, but vfs.getdents64 lists the live pairs from the
	 * pty table, so `ls /dev/pts` shows `0 1 2 ...`. */
	{ path: '/dev/pts', kind: 'dir', mode: 0o755 },
];

const EXTRA_MTIME_MS = 1700000000000;

function bytesOf(content) {
	return typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content);
}

/* Concatenate \`add\` onto the image file already in the table, inserting a
 * newline first when the image file does not end with one (an Alpine release
 * is expected to, but a truncated/edited manifest must not glue the function
 * onto the last line of the profile). */
function appendTo(existing, add) {
	if (!existing || existing.kind !== 'file' || !existing.data || existing.data.length === 0) {
		return add;
	}
	const base = existing.data;
	const needsNewline = base[base.length - 1] !== 0x0a;
	const out = new Uint8Array(base.length + (needsNewline ? 1 : 0) + add.length);
	out.set(base, 0);
	let at = base.length;
	if (needsNewline) at += 1;
	if (needsNewline) out[base.length] = 0x0a;
	out.set(add, at);
	return out;
}

/**
 * Install the synthetic nodes into an ImageFs instance.  Called from the
 * ImageFs constructor after the manifest entries, so lookups see one table.
 */
export function installImageExtras(fs) {
	for (const spec of EXTRA_FILES) {
		let data = bytesOf(spec.content);
		if (spec.append) {
			const existing = fs.nodes.get(spec.path);
			if (existing && existing.kind === 'file') {
				data = appendTo(existing, data);
			}
		}
		fs.nodes.set(spec.path, {
			path: spec.path,
			kind: 'file',
			mode: spec.mode,
			ino: fs.nextIno++,
			mtimeMs: EXTRA_MTIME_MS,
			data,
			extra: true,
		});
	}
	/* /etc/hostname before /etc/hosts: both are docker run-time bind
	 * mounts, and the synthesized hosts record names the hostname this
	 * step just installed. */
	installHostname(fs);
	installHosts(fs);
	/* The devfs rows.  A directory replaces the image's empty /dev; a char
	 * device carries `dev` (which behaviour) and `rdev` (the Linux device
	 * number, in the glibc encoding: major<<8 | minor for these small ones). */
	for (const spec of EXTRA_DEVICES) {
		const node = {
			path: spec.path,
			kind: spec.kind,
			mode: spec.mode,
			ino: fs.nextIno++,
			mtimeMs: EXTRA_MTIME_MS,
			extra: true,
			data: null,
		};
		if (spec.kind === 'chr') {
			node.dev = spec.dev;
			node.rdev = ((spec.major & 0xfff) << 8) | (spec.minor & 0xff);
			node.major = spec.major;
			node.minor = spec.minor;
		}
		fs.nodes.set(spec.path, node);
	}
}
