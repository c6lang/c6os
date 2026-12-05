#!/usr/bin/env node
/*
 * tls-server-host.mjs -- the server half of check-wget-tls-node.mjs, run as a
 * *separate process*.
 *
 * Why a process and not just two servers in the test: the guest runs wasm
 * synchronously inside `rt.run()`, so the thread that calls it never returns to
 * its event loop while the guest is downloading.  A plain-node:http/https
 * server in that thread would never accept, read or answer a connection, and
 * the test would only ever see its own relay's write side ("wget: error getting
 * response").  A child process keeps its own event loop free while the parent
 * is parked inside wasm.
 *
 * Contract with the test (argv[2] = state file):
 *   - listen on 127.0.0.1:0 for both servers,
 *   - write the state file (atomically) with the two ports and every event so
 *     far, again after each request/handshake/error,
 *   - the test reads that file before the run (for the ports) and after it (for
 *     the assertions), then kills this process.
 *
 * The servers are the *real* thing the guest must talk to:
 *   plain -> 301 Location: https://127.0.0.1:<tlsPort><path>   (the redirect
 *            from the live report; it is what makes BusyBox fork its TLS
 *            copier and call socketpair)
 *   tls   -> 200 with the body, TLS 1.2 pinned because the guest's client is
 *            TLS 1.2 only.  The certificate is a throwaway self-signed fixture:
 *            BusyBox's wget does not validate certificates (it prints "note:
 *            TLS certificate validation not implemented").
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

const STATE = process.argv[2];
if (!STATE) {
	console.error('usage: tls-server-host.mjs <state-file>');
	process.exit(2);
}
const BODY = 'PAIR-WGET-OK';

const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUUkB4R3Bi91B8iUWJFsRkLix7exQwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIwNTE2MTc0MFoYDzIxMjYx
MTExMTYxNzQwWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQC5awdxrj86j5pGZr3H1eWsyzgSaKBL2u0FtKFStEnZ
ZWAZkV8FmvxwJFi9DbKyXNDC1ywtgwC/uYPwgJZx4S2xAdmu0kIZDoctBJX3xEyL
y/tDKD0tudXAmUv+/m5uVHSM0VthdGOcE3gdIeSu3l+c28K1tGCnBJoBpZTsWBNo
ZYGcbSEBQN1xZ7ZFUJ4TO1MBI5Gwr1B647yO2BmLxoqMkbgZ/xZs0BNm8L5broQN
9kAhUzm/EYcTuAOPVehcDhFUDMut46VW6tXHYuwEN5bTY18BrbOsKpyY3fjq6AQp
glucMt+qeu+jlITrklJ6oTxov7FZablUSSU21wiabfF9AgMBAAGjbzBtMB0GA1Ud
DgQWBBQyWHSfxxru0BrnIJWGPKXbaIMKODAfBgNVHSMEGDAWgBQyWHSfxxru0Brn
IJWGPKXbaIMKODAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAKr89ZG87LhmqI2DhJb+NuL8j3Fih
cCWQUguYNFnVd8MiFP/+/39C/ljhmLV619FpV48SDbTSC2J0357BwMVQZooi++vj
K0pHjRnKpFv+d0P8UalWKHGV27+Cc4NGTuqDLI/N6hZpgkRgbs9XvLUEltgjd/IM
1NmvXBRneSntGNM9XaPvRC9vWZWn9NyO8UtGIjUyT42BaG9cJGn37jQNEgFserSe
+KPClDcaaCApCHmb29zC/b9yXhzE162xsWfI96FlGhHN4gqhXkmomhxelsB/4nH9
0Z+HTWmZyPrMExJvAWz9ayV4l6mtSVQl/+QqsDhc6dFXjQkgl7Uvjx2vFQ==
-----END CERTIFICATE-----
`;
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC5awdxrj86j5pG
Zr3H1eWsyzgSaKBL2u0FtKFStEnZZWAZkV8FmvxwJFi9DbKyXNDC1ywtgwC/uYPw
gJZx4S2xAdmu0kIZDoctBJX3xEyLy/tDKD0tudXAmUv+/m5uVHSM0VthdGOcE3gd
IeSu3l+c28K1tGCnBJoBpZTsWBNoZYGcbSEBQN1xZ7ZFUJ4TO1MBI5Gwr1B647yO
2BmLxoqMkbgZ/xZs0BNm8L5broQN9kAhUzm/EYcTuAOPVehcDhFUDMut46VW6tXH
YuwEN5bTY18BrbOsKpyY3fjq6AQpglucMt+qeu+jlITrklJ6oTxov7FZablUSSU2
1wiabfF9AgMBAAECggEAWSDwuB2peS30W+khSwEv4Urijj7K5wu6qeZ1MbtGUIEh
m8i8Y4Zn2EQwf9go0QI6u54RN2NkpcS4fpBhQSab/x1DlXyulzrbkbFFoY8zuHN6
OYMLPYK6FFXcKRwG23Qvfk1Y3tTC2RCmyWI0ejacwVsGErA9UautmCMPHjkMQz7O
hI3bw6mg6iUzVtrZ/NDwBP2ah2Vvkbf1y9W6TgUTvwlOmWgeKWGxHXbMYCdrdmtj
YTlpwfWeHBAZCQo3HPBFguMtUebuyfcfuBX2zj4bnreFYCCDPCSY1xpazXmrweb4
iS4kaFYs/CQ+eAOAEylDffhSmPDgajFqrdxlVrqQ5QKBgQDaBnNfi6t/qrmqo4KH
oEzlOuyIHI40TKjshl6oROuNnNZFQtED4gXG+npg6ywAnpNG1kDXtZaVpwq9B4FG
oYtTwOzNCx8GiRCiM1fgeD6jMJ5ponXheI6XUyalnAaN4xuvjOxz43E8j1zM556x
H148yceO6vwrKx6rUXHmyFaeVwKBgQDZtqf6o6O+uT8NwKaL/TlMAq1TkVm3sMwh
JHkZnP+O0TfGQifcAMrINX9UWtKXmwzJ8emnj9YBO4tKeH6Q2WMeJ0bFcWINSfTf
z8X7ODM3vjXfFakW4xq9qJHjhGmO0dMc4ftxncjVYIuXtBqSBFdM9Mqr/3HHLo4S
cGSs6GoiSwKBgBgJKAT7h9+eObPHLOe402FeGp9yznaTkPfqZFsWpgVJqhGeqR5N
d6eVC5LNul8jHEdt7V4ahcxfyv5F6omX251TIogEVtpImA3ZrTFw8C7beEta/rXp
rYafQx500gAobm/vEE5CX8R2ZZutWUBbne8Dq71kyIIV0d6/Lthrc6knAoGANUqa
r6VirYrWvl0L53RilBKLrssDdQ1Xyj0NT5G4lJLt3h/PdfDTslI2CsX4ipevd7c5
hISW09JpdB8ui/JKatUeY7IvWCVkRWysf6PwFZL/yM2aiDmrEAW1QEXnOMhvrsA6
NkNzJ5fsU4QIhPl/DR1WhueOSD1DFYxheFmjsSUCgYAMzIU3HeO4rdi+FAjmgRE/
EUAYqf1w13M2KrZ4ezrRMJ2jjxOZIognSiw74BD5QBcAeFfZRvEWdlcxt1Qtzbod
TepCC1jn61pHYsKM0tOEYvsydLiHpw5ow71wagJbJvHP32tEkjsecnRQ9uxVS9wl
H8K0eDtGRPyP+XP10O+TTQ==
-----END PRIVATE KEY-----
`;

const seen = { http: [], https: [], handshakes: [], protocols: [], errors: [] };
let ports = { httpPort: 0, tlsPort: 0 };

function writeState() {
	const state = { ...ports, body: BODY, seen };
	const tmp = STATE + '.tmp';
	try {
		fs.writeFileSync(tmp, JSON.stringify(state));
		fs.renameSync(tmp, STATE);
	} catch {
		/* The test may have finished and removed the directory; nothing to do. */
	}
}

const tls = https.createServer({
	cert: TLS_CERT, key: TLS_KEY, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
}, (req, res) => {
	seen.https.push(req.url);
	res.writeHead(200, {
		'Content-Type': 'text/plain',
		'Content-Length': Buffer.byteLength(BODY),
		Connection: 'close',
	});
	res.end(BODY);
	writeState();
});
tls.on('secureConnection', (sock) => {
	seen.handshakes.push(true);
	seen.protocols.push(sock.getProtocol());
	writeState();
});
tls.on('tlsClientError', (err) => {
	seen.errors.push('tls: ' + err.message);
	writeState();
});

const plain = http.createServer((req, res) => {
	seen.http.push(req.url);
	res.writeHead(301, {
		Location: `https://127.0.0.1:${ports.tlsPort}${req.url}`,
		'Content-Length': 0,
		Connection: 'close',
	});
	res.end();
	writeState();
});
plain.on('clientError', (err) => {
	seen.errors.push('http: ' + err.message);
	writeState();
});

let listening = 0;
const ready = () => {
	listening += 1;
	if (listening < 2) return;
	writeState();
};

tls.listen(0, '127.0.0.1', () => {
	ports.tlsPort = tls.address().port;
	ready();
});
plain.listen(0, '127.0.0.1', () => {
	ports.httpPort = plain.address().port;
	ready();
});

const shutdown = () => {
	try { tls.close(); } catch { /* already gone */ }
	try { plain.close(); } catch { /* already gone */ }
	process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
setTimeout(() => { /* keep the loop alive while the parent runs the guest */ }, 1 << 30).unref();
void path;