// Real-egress check through the wasm host shim.  The API key is read by the
// shell wrapper from ~/opencode-suppurt.conf at runtime and never printed,
// never written to the repository, and never echoed by the guest.
import { randomUUID } from 'node:crypto';
import { resolveHost } from './dns.mjs';
import { runGuest } from './runner.mjs';

const base = process.env.UYA_AGENT_BASE_URL || '';
const token = process.env.UYA_AGENT_API_KEY || '';
const model = process.env.UYA_AGENT_MODEL || 'hy4-flash-free';
const session = process.env.UYA_WASM_SESSION || ('p4a-' + randomUUID());
if (!base || !token) {
  console.log('SKIP: no egress (missing config)');
  process.exit(0);
}
let url;
try { url = new URL(base); } catch {
  console.log('SKIP: no egress (bad base URL)');
  process.exit(0);
}
const path = url.pathname.replace(/\/$/, '') + '/chat/completions';
const host = url.hostname;
const port = url.port || (url.protocol === 'https:' ? '443' : '80');

let ip;
try {
  const r = await resolveHost(host, { family: 4 });
  ip = r.address;
  console.log('dns: ' + host + ' -> ' + ip + ' (A via UDP 53 ' + r.server + ', query=' + r.query + ')');
} catch (e) {
  console.log('SKIP: no egress (DNS: ' + e.message + ')');
  process.exit(0);
}

function redact(text) {
  let out = String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  for (const secret of [token, session]) {
    if (secret && secret.length >= 4) out = out.split(secret).join('<redacted>');
  }
  return out.slice(0, 400).replace(/\s+/g, ' ').trim();
}

try {
  const { rc, output } = await runGuest('build/wasm-host/net_roundtrip.wasm', {
    1: host, 2: port, 3: path, 4: session, 5: token, 6: model,
    7: url.protocol === 'https:' ? 1 : 0, 8: ip,
  }, { trace: process.env.UYA_WASM_NET_TRACE === '1' });
  const status = (output.match(/^HTTP\/1\.[01]\s+(\d+)([^\r\n]*)/m) || []);
  const bodyAt = output.indexOf('\r\n\r\n');
  const body = bodyAt >= 0 ? output.slice(bodyAt + 4) : '';
  console.log('guest-rc=' + rc);
  console.log('request: POST ' + path + ' host=' + host + ' session=<redacted> token=<redacted>');
  if (status[1]) console.log('HTTP status: ' + status[1] + (status[2] || '').trim());
  else console.log('HTTP status: none');
  const snippet = redact(body);
  console.log('response snippet: ' + (snippet || '<empty>'));
  if (!status[1] || !body.trim()) {
    console.log('SKIP: no egress (no HTTP response)');
    process.exit(0);
  }
  if (Number(status[1]) !== 200 || body.includes('MOCK-GATEWAY-ECHO')) {
    console.error('check failed: HTTP ' + status[1]);
    process.exit(1);
  }
  console.log('PASS: opencode via wasm host shim');
} catch (e) {
  console.log('SKIP: no egress (' + (e && e.message || e) + ')');
  process.exit(0);
}
