// Wrap a WebSocket as a node stream.Duplex so tls.connect({ socket }) can use
// the relay as a transparent byte pipe.  This module is node-only; browsers
// use WebSocket + ArrayBuffer directly (see PROTOCOL.md).
import { Duplex } from 'node:stream';

const CONNECTING = 0;
const OPEN = 1;

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * Build the relay URL for a target TCP endpoint.
 * Accepts ws://, wss://, http:// and https:// bases; a bare origin gets
 * /connect, while an explicit path (e.g. /relay) is preserved.
 */
export function tunnelUrl(relay, host, port) {
  const url = new URL(String(relay));
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('relay URL must use ws://, wss://, http:// or https://');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/connect';
  url.hash = '';
  url.searchParams.set('host', String(host));
  url.searchParams.set('port', String(port));
  return url.toString();
}

/**
 * websocketDuplex(url, options) -> Duplex
 *
 * The returned stream has two extra properties:
 *   stream.ready  Promise that resolves to stream once the WS handshake opens
 *                 and rejects (also destroying the stream) on error/early close.
 *   stream.ws     the underlying WebSocket.
 */
export function websocketDuplex(url, options = {}) {
  const WebSocketImpl = options.WebSocket || globalThis.WebSocket;
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('WebSocket is not available (node >= 22 or a browser is required)');
  }

  const ws = new WebSocketImpl(String(url));
  try { ws.binaryType = 'arraybuffer'; } catch { /* browsers default to blob; onmessage converts */ }

  let opened = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Keep an unawaited construction from producing an unhandled rejection; an
  // awaiting caller still receives the rejection.
  ready.catch(() => {});

  function failReady(error) {
    rejectReady(error);
    if (!stream.destroyed) stream.destroy(error);
  }

  const stream = new Duplex({
    allowHalfOpen: false,
    autoDestroy: true,
    readableHighWaterMark: options.readableHighWaterMark || 64 * 1024,
    writableHighWaterMark: options.writableHighWaterMark || 64 * 1024,
    read() { /* data is pushed from ws.onmessage */ },
    write(chunk, _encoding, callback) {
      if (!opened || ws.readyState !== OPEN) {
        callback(new Error('WebSocket is not open'));
        return;
      }
      try {
        ws.send(chunk);
        callback();
      } catch (error) {
        callback(error);
      }
    },
    final(callback) {
      try {
        if (ws.readyState === OPEN) ws.close(1000);
      } catch { /* ignore */ }
      callback();
    },
    destroy(error, callback) {
      try {
        if (ws.readyState === OPEN) ws.close(1000);
      } catch { /* ignore */ }
      callback(error);
    },
  });

  Object.defineProperties(stream, {
    ready: { value: ready, enumerable: false },
    ws: { value: ws, enumerable: false },
    url: { value: String(url), enumerable: false },
  });

  ws.onopen = () => {
    opened = true;
    if (stream.destroyed) {
      try { ws.close(1000); } catch { /* ignore */ }
      return;
    }
    resolveReady(stream);
  };

  ws.onmessage = event => {
    if (stream.destroyed || stream.readableEnded) return;
    const data = event.data;
    const buffer = toBuffer(data);
    if (buffer) {
      stream.push(buffer);
      return;
    }
    if (data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(arrayBuffer => {
        if (!stream.destroyed) stream.push(Buffer.from(arrayBuffer));
      }, error => stream.destroy(error));
      return;
    }
    stream.destroy(new Error('relay sent a text frame; the tunnel is binary-only'));
  };

  ws.onerror = event => {
    const detail = (event && (event.message || (event.error && event.error.message))) || 'websocket error';
    const error = new Error(detail);
    if (!opened) failReady(error);
    else if (!stream.destroyed) stream.destroy(error);
  };

  ws.onclose = event => {
    if (!opened) {
      const reason = event && event.reason ? ', ' + event.reason : '';
      const code = event && event.code !== undefined ? event.code : '?';
      failReady(new Error(`WebSocket closed before open (code ${code}${reason})`));
      return;
    }
    if (stream.destroyed) return;
    if (!stream.readableEnded) stream.push(null);
    if (!stream.writableEnded) stream.end();
  };

  return stream;
}

export function waitForOpen(stream, timeoutMs = 15000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`tunnel open timeout after ${timeoutMs}ms`);
      stream.destroy(error);
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([stream.ready, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Convenience helper: open a relay tunnel to host:port.
 * Returns the Duplex; await waitForOpen(stream, ms) before writing.
 */
export function connectTunnel({ relay, host, port, WebSocket, ...streamOptions } = {}) {
  return websocketDuplex(tunnelUrl(relay, host, port), { WebSocket, ...streamOptions });
}