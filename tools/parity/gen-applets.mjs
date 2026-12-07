#!/usr/bin/env node
/*
 * gen-applets.mjs — generate tools/parity/applets.json, the exhaustive
 * native-vs-wasm corpus of every BusyBox applet in busybox:1.36.1-uclibc.
 *
 * WHAT IT PRODUCES
 *   - tools/parity/applets.list    the enumerated applet names (405 lines)
 *   - tools/parity/probe.json      the native `--help` probe result per applet
 *   - tools/parity/tree/           the committed fixture tree (regular files,
 *                                  a symlink, a hardlink, a gzip, a tar)
 *   - tools/parity/tree.json       the fixture manifest (sha256, mode, mtime)
 *   - tools/parity/applets.json    one case per applet (405 entries)
 *
 * COUNT
 *   `busybox --list` in that image prints 404 applets; the multicall
 *   `busybox` applet itself is callable (`busybox --help`) but is not listed.
 *   404 + 1 = 405, which is also the number of entries generated here.
 *
 * POLICY (documented in docs/parity.md §3)
 *   Every applet gets exactly one deterministic case, in this order:
 *     1. a curated functional invocation from CURATED (real work, no help);
 *     2. `--help`, when the native probe accepted it ("Usage:" or
 *        "No help available" in the output);
 *     3. otherwise the corpus is incomplete and generation fails.
 *   Applets whose *functional* invocation would touch the network, /dev,
 *   reboot/poweroff, the process table or an interactive tty are listed in
 *   EXCLUDED: they still get their `--help` case (so nothing is skipped) and
 *   the entry carries `reason: "excluded: ..."`.
 *   When a *flag* is the behaviour under test (`df -h`, `du -h`, `ls -lh`,
 *   `free -m`, docs/parity.md §3.1) the curated case runs that flag and, if
 *   the printed numbers are machine state, declares one of the registered
 *   normalizers from all-applets.mjs NORMALIZERS (`df-table`, `free-table`,
 *   `du-size`) plus a `reason`.  `--help` is not a substitute: a binary with
 *   the feature compiled out still prints help, it just rejects the flag.
 *
 * USAGE
 *   node tools/parity/gen-applets.mjs                # regenerate from the
 *                                                    # committed list/probe
 *   node tools/parity/gen-applets.mjs --refresh      # re-enumerate and
 *                                                    # re-probe with docker
 *   node tools/parity/gen-applets.mjs --check        # drift check (exit 1)
 *   options: --image REF (default busybox:1.36.1-uclibc)
 *            --busybox PATH (enumerate/probe a local binary instead)
 *
 * The default mode is hermetic (no docker, no network): it reads the
 * committed applets.list + probe.json, so `--check` is byte-exact anywhere.
 * `--refresh` is the only mode that needs docker (or --busybox).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PARITY_DIR = HERE;
export const REPO = path.resolve(HERE, '..', '..');

export const IMAGE = 'busybox:1.36.1-uclibc';
export const EXPECTED_APPLETS = 405;
export const MULTICALL_APPLET = 'busybox';
export const FIXTURE_EPOCH_MS = 1700000000000;

const LIST_FILE = path.join(HERE, 'applets.list');
const PROBE_FILE = path.join(HERE, 'probe.json');
const CORPUS_FILE = path.join(HERE, 'applets.json');
const TREE_DIR = path.join(HERE, 'tree');
const TREE_MANIFEST = path.join(HERE, 'tree.json');
const STDIN_DIR = path.join(HERE, 'stdin');

/* ------------------------------------------------------------------------ *
 * Curated functional cases (real work, not help).
 *
 * `argv` is the applet argv WITHOUT the leading busybox: the native side runs
 * `busybox <argv>` in the container and the wasm side execs /bin/busybox with
 * ["busybox", ...argv], so both sides hand the multicall binary the same
 * argv[0].  `files` maps an absolute guest path to a repo-relative fixture;
 * the runner copies the fixture there on both sides.  `stdinFile` is a
 * repo-relative file fed to stdin.  Guest paths are absolute because the
 * wasm guest has no bind-mounted cwd; /work is the (empty) cwd on both sides
 * and /tmp is writable on both sides.
 * ------------------------------------------------------------------------ */
const T = (name) => 'tools/parity/tree/' + name;
const STDIN = (name) => 'tools/parity/stdin/' + name;
const F = (names) => Object.fromEntries(names.map((n) => ['/fixture/' + n, T(n)]));

const CURATED = {
	'[': { argv: ['[', '-f', '/fixture/a.txt', ']'], files: F(['a.txt']) },
	'[[': { argv: ['[[', '-f', '/fixture/a.txt', ']]'], files: F(['a.txt']) },
	'ash': { argv: ['ash', '-c', 'echo ash-$((1+1))'] },
	'awk': { argv: ['awk', '-f', '/fixture/tiny.awk', '/fixture/nums.txt'], files: F(['tiny.awk', 'nums.txt']) },
	'base32': { argv: ['base32', '/fixture/a.txt'], files: F(['a.txt']) },
	'base64': { argv: ['base64', '/fixture/a.txt'], files: F(['a.txt']) },
	'basename': { argv: ['basename', '/fixture/a.txt', '.txt'], files: F(['a.txt']) },
	'bc': { argv: ['bc'], stdinFile: STDIN('stdin-bc.txt') },
	'cal': { argv: ['cal', '1', '1970'] },
	'cat': { argv: ['cat', '/fixture/a.txt', '/fixture/b.txt'], files: F(['a.txt', 'b.txt']) },
	'chgrp': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/g && chgrp 0 /tmp/g && stat -c %g /tmp/g'], files: F(['a.txt']) },
	'chmod': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/c && chmod 600 /tmp/c && stat -c %a /tmp/c'], files: F(['a.txt']) },
	'chown': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/o && chown 0:0 /tmp/o && stat -c %u:%g /tmp/o'], files: F(['a.txt']) },
	'cksum': { argv: ['cksum', '/fixture/a.txt'], files: F(['a.txt']) },
	'cmp': { argv: ['cmp', '/fixture/a.txt', '/fixture/b.txt'], files: F(['a.txt', 'b.txt']) },
	'comm': { argv: ['comm', '/fixture/a.txt', '/fixture/b.txt'], files: F(['a.txt', 'b.txt']) },
	'cp': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/c && cat /tmp/c'], files: F(['a.txt']) },
	'cut': { argv: ['cut', '-d', ':', '-f', '1', '/fixture/colon.txt'], files: F(['colon.txt']) },
	'date': { argv: ['date', '-d', '@0', '-u'] },
	'dc': { argv: ['dc'], stdinFile: STDIN('stdin-dc.txt') },
	'dd': { argv: ['sh', '-c', 'dd if=/fixture/bin.dat of=/tmp/d bs=4 count=2 2>/dev/null && cat /tmp/d'], files: F(['bin.dat']) },
	/* `df -h` is the reported regression class: a busybox built without
	 * CONFIG_FEATURE_HUMAN_READABLE rejects -h ("unrecognized option: h") and
	 * prints usage text, so the case must be the real -h run, not --help.  The
	 * body (capacity, mount list) is host state; see the `df-table` rule. */
	'df': {
		argv: ['df', '-h'],
		normalize: ['df-table'],
		reason: 'normalized: the table body is host capacity and mount state; the -h ' +
			'header and the exit code are the program behaviour',
	},
	'diff': { argv: ['diff', '/fixture/a.txt', '/fixture/b.txt'], files: F(['a.txt', 'b.txt']) },
	'dirname': { argv: ['dirname', '/fixture/a.txt'], files: F(['a.txt']) },
	'dos2unix': { argv: ['dos2unix'], stdinFile: STDIN('stdin-dos.txt') },
	'du': {
		argv: ['du', '-h', '/fixture/a.txt'], files: F(['a.txt']),
		normalize: ['du-size'],
		reason: 'normalized: the allocated-size token is filesystem block accounting ' +
			'(ImageFs vs overlayfs); -h must be accepted and the path printed',
	},
	'echo': { argv: ['echo', 'hello'] },
	'egrep': { argv: ['egrep', 'a|b', '/fixture/a.txt'], files: F(['a.txt']) },
	'env': { argv: ['env', '-i'] },
	'expand': { argv: ['expand'], stdinFile: STDIN('stdin-tabs.txt') },
	'expr': { argv: ['expr', '2', '+', '3'] },
	'false': { argv: ['false'] },
	'fgrep': { argv: ['fgrep', 'beta', '/fixture/a.txt'], files: F(['a.txt']) },
	'find': { argv: ['find', '/fixture', '-maxdepth', '1', '-name', 'a.txt'], files: F(['a.txt', 'b.txt']) },
	'fold': { argv: ['fold', '-w', '3', '/fixture/a.txt'], files: F(['a.txt']) },
	/* `free -m`: the -m flag is the point (block-unit selection, which the
	 * shipped guest does honour -- it is not gated by FEATURE_HUMAN_READABLE
	 * the way df/du/ls -h are, measured on busybox 1.38.0); the numbers are
	 * host memory, see the `free-table` rule. */
	'free': {
		argv: ['free', '-m'],
		normalize: ['free-table'],
		reason: 'normalized: the byte counts are host memory state; the -m labels and ' +
			'column layout are the program behaviour',
	},
	'fsync': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/f && fsync /tmp/f && echo ok'], files: F(['a.txt']) },
	'getopt': { argv: ['getopt', 'ab:c', '-a', '-b', 'v'] },
	'grep': { argv: ['grep', 'beta', '/fixture/a.txt'], files: F(['a.txt']) },
	'gunzip': { argv: ['gunzip', '-c', '/fixture/a.txt.gz'], files: F(['a.txt.gz']) },
	'gzip': { argv: ['gzip', '-dc', '/fixture/a.txt.gz'], files: F(['a.txt.gz']) },
	'head': { argv: ['head', '-n', '2', '/fixture/nums.txt'], files: F(['nums.txt']) },
	'hexdump': { argv: ['hexdump', '-C', '/fixture/bin.dat'], files: F(['bin.dat']) },
	'hush': { argv: ['hush', '-c', 'echo hush-$((2*3))'] },
	'id': { argv: ['id', '-u'] },
	'install': { argv: ['sh', '-c', 'install -m 600 /fixture/a.txt /tmp/i && stat -c %a /tmp/i'], files: F(['a.txt']) },
	'link': { argv: ['sh', '-c', 'link /fixture/a.txt /tmp/l && stat -c %h /tmp/l'], files: F(['a.txt']) },
	'linux32': { argv: ['linux32', 'uname', '-m'] },
	'ln': { argv: ['sh', '-c', 'ln -s /fixture/a.txt /tmp/h && readlink /tmp/h'], files: F(['a.txt']) },
	'ls': {
		argv: ['ls', '-lh', '/fixture'],
		files: F(['a.txt', 'b.txt', 'nums.txt', 'unsorted.txt', 'dup.txt', 'colon.txt', 'bin.dat',
			'empty.txt', 'tiny.awk', 'tiny.sh', 'tiny.c', 'link', 'hard1.txt', 'hard2.txt',
			'a.txt.gz', 'fixture.tar']),
		normalize: ['total-line'],
		reason: 'ls -l prints a `total N` block count; the guest ImageFs and the ' +
			'native overlayfs account blocks differently, which is a filesystem ' +
			'property and not program behaviour (the per-file columns are pinned).',
	},
	'md5sum': { argv: ['md5sum', '/fixture/a.txt'], files: F(['a.txt']) },
	'mkdir': { argv: ['sh', '-c', 'mkdir /tmp/d && ls -d /tmp/d'] },
	'mkfifo': { argv: ['sh', '-c', 'mkfifo /tmp/p && stat -c %F /tmp/p'] },
	'mktemp': { argv: ['sh', '-c', 'f=$(mktemp); test -f "$f" && echo ok'] },
	'more': { argv: ['more'], stdinFile: STDIN('stdin-slurp.txt') },
	'mountpoint': { argv: ['mountpoint', '/'] },
	'mv': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/m && mv /tmp/m /tmp/m2 && cat /tmp/m2'], files: F(['a.txt']) },
	'nice': { argv: ['nice', '-n', '5', 'true'] },
	'nl': { argv: ['nl', '/fixture/a.txt'], files: F(['a.txt']) },
	'nohup': { argv: ['sh', '-c', 'nohup echo nohup-ok > /tmp/n && cat /tmp/n'] },
	'od': { argv: ['od', '-An', '-tx1'], stdinFile: STDIN('stdin-words.txt') },
	'paste': { argv: ['paste', '/fixture/a.txt', '/fixture/b.txt'], files: F(['a.txt', 'b.txt']) },
	'printenv': { argv: ['printenv', 'PATH'] },
	'printf': { argv: ['printf', '%s %d\\n', 'abc', '42'] },
	'pwd': { argv: ['pwd'] },
	'readlink': { argv: ['readlink', '/fixture/link'], files: F(['link', 'a.txt']) },
	'realpath': { argv: ['realpath', '/fixture/link'], files: F(['link', 'a.txt']) },
	'rev': { argv: ['rev'], stdinFile: STDIN('stdin-slurp.txt') },
	'rm': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/r && rm /tmp/r && test ! -e /tmp/r && echo gone'], files: F(['a.txt']) },
	'rmdir': { argv: ['sh', '-c', 'mkdir /tmp/d2 && rmdir /tmp/d2 && echo gone'] },
	'sed': { argv: ['sed', 's/beta/BETA/'], stdinFile: STDIN('stdin-lines.txt') },
	'seq': { argv: ['seq', '1', '5'] },
	'setsid': { argv: ['setsid', 'true'] },
	'sha1sum': { argv: ['sha1sum', '/fixture/a.txt'], files: F(['a.txt']) },
	'sha256sum': { argv: ['sha256sum', '/fixture/a.txt'], files: F(['a.txt']) },
	'sha512sum': { argv: ['sha512sum', '/fixture/a.txt'], files: F(['a.txt']) },
	'sh': {
		argv: ['sh', '-c',
			'f() { echo fn-$1; }; ' +
			'echo $((2+3)); ' +
			'for i in 1 2; do echo loop-$i; done; ' +
			'f x; ' +
			'echo pipe | tr a-z A-Z; ' +
			'echo redir > /tmp/r; cat /tmp/r; ' +
			'false; echo rc=$?; ' +
			'cd /fixture && echo *.txt; ' +
			"printf '%s-%d\\n' p 7"],
		files: F(['a.txt']),
	},
	'sleep': { argv: ['sleep', '0'] },
	'sort': { argv: ['sort', '/fixture/unsorted.txt'], files: F(['unsorted.txt']) },
	'stat': { argv: ['stat', '-c', '%n %s %a %Y', '/fixture/a.txt'], files: F(['a.txt']) },
	'strings': { argv: ['strings', '-n', '3', '/fixture/bin.dat'], files: F(['bin.dat']) },
	'sum': { argv: ['sum', '/fixture/a.txt'], files: F(['a.txt']) },
	'sync': { argv: ['sync'] },
	'tac': { argv: ['tac', '/fixture/a.txt'], files: F(['a.txt']) },
	'tail': { argv: ['tail', '-n', '2', '/fixture/nums.txt'], files: F(['nums.txt']) },
	'tar': { argv: ['tar', 'tf', '/fixture/fixture.tar'], files: F(['fixture.tar']) },
	'tee': { argv: ['tee', '/tmp/t'], stdinFile: STDIN('stdin-words.txt') },
	'test': { argv: ['test', '1', '-lt', '2'] },
	'touch': { argv: ['sh', '-c', 'cp /fixture/a.txt /tmp/t && touch /tmp/t && test -f /tmp/t && echo ok'], files: F(['a.txt']) },
	'tr': { argv: ['tr', 'a-z', 'A-Z'], stdinFile: STDIN('stdin-slurp.txt') },
	'true': { argv: ['true'] },
	'uname': { argv: ['uname', '-s'] },
	'unexpand': { argv: ['unexpand'], stdinFile: STDIN('stdin-tabs.txt') },
	'uniq': { argv: ['uniq', '/fixture/dup.txt'], files: F(['dup.txt']) },
	'unix2dos': { argv: ['unix2dos'], stdinFile: STDIN('stdin-slurp.txt') },
	'usleep': { argv: ['usleep', '1'] },
	'wc': { argv: ['wc', '-l', '/fixture/nums.txt'], files: F(['nums.txt']) },
	'which': { argv: ['which', 'ls'] },
	'whoami': { argv: ['whoami'] },
	'xargs': { argv: ['xargs', 'echo'], stdinFile: STDIN('stdin-words.txt') },
	'xxd': { argv: ['xxd', '/fixture/bin.dat'], files: F(['bin.dat']) },
	'yes': {
		argv: ['sh', '-c', 'yes | head -n 2'],
		reason: 'yes is unbounded; the curated case bounds it with `head -n 2` so ' +
			'the case itself terminates deterministically.',
	},
	'zcat': { argv: ['zcat', '/fixture/a.txt.gz'], files: F(['a.txt.gz']) },
	busybox: { argv: ['busybox', '--help'] },
};

/* ------------------------------------------------------------------------ *
 * Safety exclusions: the functional form must not run on the host.  These
 * applets still get their `--help` case (all of them accept it), so no applet
 * is skipped; the reason names why the functional form is excluded.
 * ------------------------------------------------------------------------ */
const EXCLUDED = {
	'acpid': 'touches ACPI power/thermal state',
	'add-shell': 'rewrites /etc/shells',
	'addgroup': 'rewrites /etc/group',
	'adduser': 'rewrites /etc/passwd',
	'adjtimex': 'reads/sets the kernel clock discipline',
	'arp': 'reads/writes the host ARP table',
	'arping': 'sends ARP frames on the host network',
	'beep': 'drives the console beeper',
	'blkdiscard': 'discards blocks on a real block device',
	'blockdev': 'ioctls a real block device',
	'brctl': 'configures host network bridges',
	'chattr': 'changes filesystem attributes (needs a real fs)',
	'chpasswd': 'rewrites the system password database',
	'chroot': 'changes the process root',
	'chvt': 'switches the host virtual console',
	'crontab': 'installs cron jobs on the host',
	'crond': 'runs the host cron daemon',
	'deallocvt': 'frees host virtual consoles',
	'delgroup': 'rewrites /etc/group',
	'deluser': 'rewrites /etc/passwd',
	'depmod': 'writes kernel module dependency maps',
	'devmem': 'reads/writes physical memory',
	'dmesg': 'reads the host kernel log',
	'dnsdomainname': 'resolves the host DNS domain',
	'dumpkmap': 'reads the host keyboard map',
	'dumpleases': 'reads the DHCP lease database',
	'eject': 'ejects host removable media',
	'fakeidentd': 'listens on the network',
	'fbset': 'configures the framebuffer console',
	'fbsplash': 'draws on the framebuffer console',
	'fdflush': 'flushes a floppy device',
	'fdformat': 'formats a floppy device',
	'fdisk': 'edits a real partition table',
	'findfs': 'scans real block devices',
	'flash_erase': 'erases a real MTD device',
	'flash_lock': 'locks a real MTD device',
	'flash_unlock': 'unlocks a real MTD device',
	'flashcp': 'writes a real MTD device',
	'freeramdisk': 'frees a real ramdisk',
	'fsck': 'checks a real filesystem',
	'fsfreeze': 'freezes a real filesystem',
	'fstrim': 'trims a real block device',
	'ftpget': 'transfers over the network',
	'ftpput': 'transfers over the network',
	'fuser': 'inspects/signals host processes',
	'getty': 'opens a login tty',
	'halt': 'would halt the host',
	'hostid': 'reports a host-derived id (environment-specific)',
	'hostname': 'reports/sets the host name (environment-specific)',
	'httpd': 'listens on the network',
	'hwclock': 'reads/sets the host RTC',
	'i2cdetect': 'probes real I2C devices',
	'i2cdump': 'reads real I2C devices',
	'i2cget': 'reads real I2C devices',
	'i2cset': 'writes real I2C devices',
	'i2ctransfer': 'transfers on real I2C buses',
	'ifconfig': 'configures host network interfaces',
	'ifdown': 'takes host interfaces down',
	'ifup': 'brings host interfaces up',
	'inetd': 'runs the host inetd daemon',
	'init': 'would run as the host PID 1 init',
	'insmod': 'loads kernel modules',
	'ip': 'configures host networking',
	'ipaddr': 'configures host addresses',
	'iplink': 'configures host links',
	'iproute': 'configures host routes',
	'iprule': 'configures host routing rules',
	'iptunnel': 'configures host tunnels',
	'kbd_mode': 'changes the console keyboard mode',
	'kill': 'signals real host/guest processes',
	'killall': 'signals real host/guest processes',
	'klogd': 'runs the kernel log daemon',
	'last': 'reads the host wtmp',
	'less': 'interactive pager (needs a tty)',
	'linuxrc': 'init/loader path, would re-exec init',
	'loadfont': 'loads a console font',
	'loadkmap': 'loads a console keymap',
	'logger': 'writes to the host syslog',
	'login': 'opens an interactive login',
	'losetup': 'attaches real loop devices',
	'lpd': 'runs the printer daemon',
	'lpq': 'queries the host print queue',
	'lpr': 'submits to the host print queue',
	'lsmod': 'reads the host module table',
	'lspci': 'probes real PCI devices',
	'lsusb': 'probes real USB devices',
	'makedevs': 'creates device nodes',
	'mdev': 'runs the hotplug device manager',
	'mesg': 'changes the tty write permission',
	'microcom': 'drives a serial port',
	'mkdosfs': 'formats a real filesystem',
	'mke2fs': 'formats a real filesystem',
	'mkfs.minix': 'formats a real filesystem',
	'mkfs.vfat': 'formats a real filesystem',
	'mknod': 'creates device nodes',
	'mkswap': 'writes a real swap area',
	'modprobe': 'loads kernel modules',
	'mount': 'mounts filesystems',
	'mt': 'drives a real tape device',
	'nameif': 'renames host network interfaces',
	'nc': 'transfers over the network',
	'netstat': 'reports host network state',
	'nslookup': 'queries DNS',
	'ntpd': 'runs the NTP daemon',
	'nproc': 'reports host CPU count (environment-specific)',
	'nsenter': 'enters host namespaces',
	'openvt': 'opens a host virtual console',
	'passwd': 'rewrites the system password database',
	'pgrep': 'inspects host processes',
	'ping': 'sends ICMP on the network',
	'ping6': 'sends ICMPv6 on the network',
	'pivot_root': 'changes the process root',
	'pkill': 'signals real host/guest processes',
	'popmaildir': 'retrieves mail over the network',
	'poweroff': 'would power off the host',
	'ps': 'reports a host process table, not program behaviour',
	'raidautorun': 'starts real RAID arrays',
	'rdate': 'sets the host clock over the network',
	'readprofile': 'reads the host kernel profile',
	'reboot': 'would reboot the host',
	'remove-shell': 'rewrites /etc/shells',
	'reset': 'resets the terminal',
	'resize': 'ioctls the tty window size',
	'rfkill': 'toggles host radios',
	'rmmod': 'unloads kernel modules',
	'route': 'configures host routes',
	'rtcwake': 'arms the host RTC alarm',
	'run-init': 'init/loader path, would re-exec init',
	'run-parts': 'runs host scripts',
	'runlevel': 'reports host init state',
	'runsv': 'runs the service supervisor',
	'runsvdir': 'runs the service supervisor',
	'rx': 'receives over a serial port',
	'script': 'needs a tty and writes a typescript',
	'setconsole': 'changes the console device',
	'setfont': 'loads a console font',
	'setkeycodes': 'writes the console keymap',
	'setlogcons': 'changes the console log level',
	'setserial': 'configures a serial port',
	'showkey': 'interactive keyboard reader',
	'slattach': 'attaches a network line discipline',
	'ssl_client': 'speaks TLS over the network',
	'start-stop-daemon': 'starts/stops host daemons',
	'stty': 'changes tty line settings',
	'su': 'switches users',
	'sulogin': 'opens an interactive superuser login',
	'sv': 'controls the service supervisor',
	'svc': 'controls the service supervisor',
	'svlogd': 'runs the service logger',
	'swapoff': 'disables real swap',
	'swapon': 'enables real swap',
	'switch_root': 'changes the process root',
	'sysctl': 'reads/writes kernel parameters',
	'syslogd': 'runs the host syslog daemon',
	'tc': 'configures host traffic control',
	'tcpsvd': 'listens on the network',
	'telnet': 'opens a network tty',
	'telnetd': 'listens on the network',
	'tftp': 'transfers over the network',
	'tftpd': 'listens on the network',
	'time': 'reports wall-clock time (environment-specific)',
	'top': 'interactive process monitor (needs a tty)',
	'traceroute': 'probes the network',
	'traceroute6': 'probes the network',
	'tty': 'reports the host tty name',
	'ttysize': 'reports the tty size',
	'tunctl': 'creates host tun devices',
	'ubiattach': 'attaches real UBI devices',
	'ubidetach': 'detaches real UBI devices',
	'ubimkvol': 'creates real UBI volumes',
	'ubirename': 'renames real UBI volumes',
	'ubirmvol': 'removes real UBI volumes',
	'ubirsvol': 'resizes real UBI volumes',
	'ubiupdatevol': 'writes real UBI volumes',
	'udhcpc': 'runs the DHCP client on the network',
	'udhcpd': 'runs the DHCP server on the network',
	'uevent': 'reads the kernel uevent socket',
	'umount': 'unmounts filesystems',
	'unshare': 'creates host namespaces',
	'uptime': 'reports wall-clock uptime (environment-specific)',
	'vconfig': 'configures host VLANs',
	'vi': 'interactive editor (needs a tty)',
	'vlock': 'locks the console',
	'watch': 're-runs a command on a tty forever',
	'watchdog': 'drives the hardware watchdog',
	'wget': 'transfers over the network',
	'who': 'reads the host utmp',
	'whois': 'queries the network',
	'zcip': 'configures a network address',
};

/* ------------------------------------------------------------------------ *
 * Fixture tree.  Every byte is deterministic: pinned mtime/uid/mode, gzip
 * with mtime 0, and a hand-built ustar archive with a fixed epoch.
 * ------------------------------------------------------------------------ */
const FIXTURE_FILES = {
	'a.txt': 'alpha\nbeta\n',
	'b.txt': 'gamma\ndelta\n',
	'nums.txt': '3\n1\n2\n10\n',
	'unsorted.txt': 'banana\napple\ncherry\n',
	'dup.txt': 'aaa\naaa\nbbb\nbbb\nccc\n',
	'colon.txt': 'root:x:0\nbin:x:1\n',
	'empty.txt': '',
	'tiny.awk': 'BEGIN { print "awk-begin" }\n{ print NR ": " $0 }\n',
	'tiny.sh': '#!/bin/sh\necho tiny-sh\n',
	'tiny.c': 'int main(void) { return 0; }\n',
	'hard1.txt': 'hardlink\n',
	'bin.dat': Buffer.from([0x00, 0x01, 0x02, 0x03, 0x41, 0x42, 0x43, 0x0a, 0xff, 0x00, 0x7f, 0x20, 0x41]),
};

const STDIN_FILES = {
	'stdin-slurp.txt': 'one\ntwo\nthree\n',
	'stdin-words.txt': 'alpha beta gamma\n',
	'stdin-lines.txt': 'beta\n',
	'stdin-bc.txt': '2+3\n',
	'stdin-dc.txt': '2 3 + p\n',
	'stdin-tabs.txt': 'a\tb\n',
	'stdin-dos.txt': 'a\r\nb\r\n',
};

/* ustar writer for the committed fixture.tar. */
function octal(value, width) {
	return value.toString(8).padStart(width - 1, '0') + '\0';
}

function tarHeader({ name, mode, size, mtime, type = '0', linkname = '' }) {
	const h = Buffer.alloc(512, 0);
	h.write(name, 0, 100, 'utf8');
	h.write(octal(mode, 8), 100, 8, 'ascii');
	h.write(octal(0, 8), 108, 8, 'ascii');       /* uid */
	h.write(octal(0, 8), 116, 8, 'ascii');       /* gid */
	h.write(octal(size, 12), 124, 12, 'ascii');
	h.write(octal(mtime, 12), 136, 12, 'ascii');
	h.write('        ', 148, 8, 'ascii');        /* checksum placeholder */
	h.write(type, 156, 1, 'ascii');
	h.write(linkname, 157, 100, 'utf8');
	h.write('ustar\0', 257, 6, 'ascii');
	h.write('00', 263, 2, 'ascii');
	h.write('root', 265, 32, 'ascii');
	h.write('root', 297, 32, 'ascii');
	h.write(octal(0, 8), 329, 8, 'ascii');
	h.write(octal(0, 8), 337, 8, 'ascii');
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += h[i];
	h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
	return h;
}

function buildTar(entries) {
	const parts = [];
	for (const e of entries) {
		parts.push(tarHeader({
			name: e.name, mode: e.mode, size: e.data.length, mtime: 1700000000,
		}));
		parts.push(e.data);
		const pad = (512 - (e.data.length % 512)) % 512;
		if (pad) parts.push(Buffer.alloc(pad, 0));
	}
	parts.push(Buffer.alloc(1024, 0));
	return Buffer.concat(parts);
}

function fixtureManifest() {
	const out = {};
	for (const [name, text] of Object.entries(FIXTURE_FILES)) {
		const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
		out[name] = {
			type: 'file',
			mode: name.endsWith('.sh') ? 0o755 : 0o644,
			size: data.length,
			sha256: sha256(data),
			data,
		};
	}
	const a = out['a.txt'].data;
	out['a.txt.gz'] = {
		type: 'file', mode: 0o644, data: zlib.gzipSync(a, { level: 9 }),
	};
	out['a.txt.gz'].size = out['a.txt.gz'].data.length;
	out['a.txt.gz'].sha256 = sha256(out['a.txt.gz'].data);
	out['link'] = { type: 'symlink', mode: 0o777, target: 'a.txt' };
	out['hard2.txt'] = { type: 'hardlink', mode: 0o644, target: 'hard1.txt' };
	const tar = buildTar([
		{ name: 'a.txt', mode: 0o644, data: out['a.txt'].data },
		{ name: 'b.txt', mode: 0o644, data: out['b.txt'].data },
	]);
	out['fixture.tar'] = { type: 'file', mode: 0o644, data: tar, size: tar.length, sha256: sha256(tar) };
	return out;
}

function sha256(buf) {
	return createHash('sha256').update(buf).digest('hex');
}

function writeFileIfChanged(file, data, mode = 0o644) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
	let same = false;
	try {
		const old = fs.readFileSync(file);
		same = old.length === buf.length && old.equals(buf);
	} catch { same = false; }
	if (!same) fs.writeFileSync(file, buf);
	fs.chmodSync(file, mode);
	fs.utimesSync(file, 1700000000, 1700000000);
}

/* ------------------------------------------------------------------------ *
 * Enumeration / probing.
 * ------------------------------------------------------------------------ */
function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000, ...opts });
	if (r.error) throw r.error;
	if (r.status !== 0) {
		throw new Error(cmd + ' ' + args.join(' ') + ' exited ' + r.status +
			'\n' + (r.stderr || ''));
	}
	return r.stdout;
}

function enumerateAndProbe({ image, busybox }) {
	let listed;
	if (busybox) {
		listed = run(busybox, ['--list']).trim().split('\n');
	} else {
		listed = run('docker', ['run', '--rm', '--network', 'none', image, 'busybox', '--list'])
			.trim().split('\n');
	}
	listed = listed.filter(Boolean).sort();
	const names = [...listed, MULTICALL_APPLET].sort();
	if (names.length !== EXPECTED_APPLETS) {
		throw new Error('expected ' + EXPECTED_APPLETS + ' applets (' + listed.length +
			' listed + ' + MULTICALL_APPLET + '), got ' + names.length);
	}
	/* One container for all probes: 3 s timeout each, Usage:/No help line. */
	const bin = busybox || 'busybox';
	const script = 'BB=' + JSON.stringify(bin) + '; for a in $("$BB" --list) busybox; do ' +
		'timeout 3 "$BB" "$a" --help >/tmp/o 2>&1; rc=$?; ' +
		'if grep -qE "Usage:|No help available" /tmp/o; then h=1; else h=0; fi; ' +
		'printf "%s\\t%s\\t%s\\n" "$a" "$rc" "$h"; done';
	const out = busybox
		? run('sh', ['-c', script])
		: run('docker', ['run', '--rm', '--network', 'none', image, 'sh', '-c', script]);
	const probe = {};
	for (const line of out.trim().split('\n')) {
		const [applet, rc, help] = line.split('\t');
		if (!applet) continue;
		probe[applet] = { help: help === '1', rc: Number(rc) };
	}
	for (const name of names) {
		if (!probe[name]) throw new Error('probe missing ' + name);
	}
	return { names, probe };
}

function loadInputs() {
	const names = fs.readFileSync(LIST_FILE, 'utf8').trim().split('\n').filter(Boolean);
	const probe = JSON.parse(fs.readFileSync(PROBE_FILE, 'utf8'));
	if (names.length !== EXPECTED_APPLETS) {
		throw new Error('applets.list has ' + names.length + ' applets, expected 405; ' +
			'run with --refresh');
	}
	return { names, probe };
}

/* ------------------------------------------------------------------------ *
 * Corpus.
 * ------------------------------------------------------------------------ */
function buildCorpus(names, probe) {
	const entries = [];
	for (const applet of names) {
		const curated = CURATED[applet];
		const excluded = EXCLUDED[applet];
		if (curated && excluded) {
			throw new Error(applet + ' is both curated and excluded');
		}
		const entry = { applet };
		if (curated) {
			entry.argv = curated.argv.slice();
			if (curated.stdinFile) entry.stdinFile = curated.stdinFile;
			if (curated.files) entry.files = { ...curated.files };
			if (curated.env) entry.env = { ...curated.env };
			if (curated.normalize) entry.normalize = curated.normalize.slice();
			if (curated.reason) entry.reason = curated.reason;
			else if (excluded) entry.reason = 'excluded: ' + excluded;
		} else {
			const p = probe[applet];
			if (!p || !p.help) {
				throw new Error(applet + ' has no curated case and --help is not accepted');
			}
			entry.argv = [applet, '--help'];
			if (excluded) entry.reason = 'excluded: ' + excluded;
			if (applet === 'busybox') entry.reason = undefined;
		}
		if (entry.reason === undefined) delete entry.reason;
		entries.push(entry);
	}
	return entries;
}

function writeCorpus(entries, { check }) {
	const text = JSON.stringify(entries, null, 2) + '\n';
	if (check) {
		const old = fs.readFileSync(CORPUS_FILE, 'utf8');
		if (old !== text) {
			throw new Error('applets.json is out of date (run gen-applets.mjs)');
		}
		return;
	}
	writeFileIfChanged(CORPUS_FILE, text);
}

function writeTree({ check }) {
	const manifest = fixtureManifest();
	const rows = [];
	for (const [name, e] of Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b))) {
		const file = path.join(TREE_DIR, name);
		if (e.type === 'file') {
			writeFileIfChanged(file, e.data, e.mode);
			rows.push({ path: name, type: 'file', mode: e.mode, size: e.size,
				mtimeMs: FIXTURE_EPOCH_MS, sha256: e.sha256 });
		} else if (e.type === 'symlink') {
			fs.mkdirSync(TREE_DIR, { recursive: true });
			try { fs.unlinkSync(file); } catch { /* absent */ }
			fs.symlinkSync(e.target, file);
			fs.lutimesSync?.(file, 1700000000, 1700000000);
			rows.push({ path: name, type: 'symlink', mode: e.mode, target: e.target,
				mtimeMs: FIXTURE_EPOCH_MS });
		} else if (e.type === 'hardlink') {
			try { fs.unlinkSync(file); } catch { /* absent */ }
			fs.linkSync(path.join(TREE_DIR, e.target), file);
			rows.push({ path: name, type: 'file', mode: e.mode,
				size: manifest[e.target].size, mtimeMs: FIXTURE_EPOCH_MS,
				sha256: manifest[e.target].sha256, hardlink: e.target });
		}
	}
	for (const [name, text] of Object.entries(STDIN_FILES)) {
		writeFileIfChanged(path.join(STDIN_DIR, name), text);
	}
	const json = JSON.stringify({ epochMs: FIXTURE_EPOCH_MS, entries: rows }, null, 2) + '\n';
	if (check) {
		const old = fs.readFileSync(TREE_MANIFEST, 'utf8');
		if (old !== json) throw new Error('tree.json is out of date (run gen-applets.mjs)');
		for (const row of rows) {
			const file = path.join(TREE_DIR, row.path);
			if (row.type === 'symlink') {
				if (fs.readlinkSync(file) !== row.target) throw new Error(file + ' is not the expected symlink');
			} else if (row.sha256) {
				const got = sha256(fs.readFileSync(file));
				if (got !== row.sha256) throw new Error(file + ' content drifted');
			}
		}
		return;
	}
	writeFileIfChanged(TREE_MANIFEST, json);
}

function main() {
	const argv = process.argv.slice(2);
	let refresh = false;
	let check = false;
	let image = IMAGE;
	let busybox = '';
	for (let i = 0; i < argv.length; i += 1) {
		switch (argv[i]) {
			case '--refresh': refresh = true; break;
			case '--check': check = true; break;
			case '--image': image = argv[++i]; break;
			case '--busybox': busybox = argv[++i]; break;
			case '-h':
			case '--help':
				process.stdout.write('usage: node tools/parity/gen-applets.mjs ' +
					'[--refresh] [--check] [--image REF] [--busybox PATH]\n');
				process.exit(0);
				break;
			default:
				process.stderr.write('[gen-applets] unknown argument: ' + argv[i] + '\n');
				process.exit(2);
		}
	}
	if (refresh) {
		const { names, probe } = enumerateAndProbe({ image, busybox });
		if (!check) {
			writeFileIfChanged(LIST_FILE, names.join('\n') + '\n');
			const sorted = {};
			for (const name of names) sorted[name] = probe[name];
			writeFileIfChanged(PROBE_FILE, JSON.stringify(sorted, null, 2) + '\n');
		}
	}
	const { names, probe } = loadInputs();
	if (names.length !== EXPECTED_APPLETS) throw new Error('applet count drift');
	const entries = buildCorpus(names, probe);
	if (entries.length !== EXPECTED_APPLETS) throw new Error('corpus count drift');
	writeTree({ check });
	writeCorpus(entries, { check });
	process.stdout.write('[gen-applets] ' + entries.length + ' applets, ' +
		entries.filter((e) => e.reason && e.reason.startsWith('excluded:')).length +
		' functional exclusions, ' +
		entries.filter((e) => !e.reason || !e.reason.startsWith('excluded:')).length +
		' functional/help cases -> ' + path.relative(REPO, CORPUS_FILE) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (err) {
		process.stderr.write('[gen-applets] ' + (err && err.message ? err.message : err) + '\n');
		process.exit(1);
	}
}