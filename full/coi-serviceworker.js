/* Minimal cross-origin-isolation service worker (B0).
 *
 * GitHub Pages cannot send custom response headers.  This service worker
 * re-fetches same-site responses and adds
 *
 *     Cross-Origin-Opener-Policy: same-origin
 *     Cross-Origin-Embedder-Policy: require-corp
 *
 * so the document becomes cross-origin isolated and SharedArrayBuffer becomes
 * available.  The window half registers the worker and reloads the page once;
 * the reloaded document is controlled by the worker and therefore receives the
 * headers on the navigation response.  A sessionStorage counter bounds the
 * reloads, so a browser that refuses to enable COI shows an error instead of
 * looping forever.
 *
 * Serve from http(s) (service workers are unavailable on file://).
 */
'use strict';

if (typeof window === 'undefined') {
  // ------------------------------------------------------------- SW context
  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener('fetch', (event) => {
    const request = event.request;
    // chrome-workaround: `only-if-cached` may only be used with same-origin.
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
      return;
    }
    if (!request.url.startsWith('http')) {
      return;
    }
    event.respondWith((async () => {
      let response;
      try {
        // Revalidate the document on every controlled navigation.  A deploy
        // can replace index.html while a tab still has the previous Alpine
        // page/Worker pair; the page itself versions its script, layout import
        // and Worker URL, but only a fresh document picks that version up.
        // Subresources keep normal HTTP caching under their versioned URLs.
        response = request.mode === 'navigate'
          ? await fetch(request, { cache: 'no-cache' })
          : await fetch(request);
      } catch (err) {
        return Response.error();
      }
      if (!response || response.status === 0) {
        return response;
      }
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      // Same-origin subresources are already allowed under require-corp; this
      // makes the intent explicit for browsers that check CORP on workers.
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    })());
  });
} else {
  // ---------------------------------------------------------- window context
  const RELOAD_KEY = 'b0-coi-reloads';
  (function boot() {
    if (window.crossOriginIsolated) {
      try {
        sessionStorage.removeItem(RELOAD_KEY);
      } catch (_) { /* storage may be disabled */ }
      window.__B0_COI__ = { state: 'isolated', reloads: 0, error: null };
      return;
    }

    window.__B0_COI__ = { state: 'pending', reloads: 0, error: null };
    if (!window.isSecureContext) {
      window.__B0_COI__ = { state: 'insecure-context', reloads: 0,
        error: 'cross-origin isolation needs http(s) (127.0.0.1 counts as secure)' };
      return;
    }
    if (!('serviceWorker' in navigator)) {
      window.__B0_COI__ = { state: 'no-service-worker', reloads: 0,
        error: 'navigator.serviceWorker is unavailable' };
      return;
    }

    let reloads = 0;
    try {
      reloads = Number(sessionStorage.getItem(RELOAD_KEY) || '0') || 0;
    } catch (_) { /* ignore */ }
    window.__B0_COI__.reloads = reloads;
    if (reloads >= 2) {
      try {
        sessionStorage.removeItem(RELOAD_KEY);
      } catch (_) { /* ignore */ }
      window.__B0_COI__ = { state: 'gave-up', reloads, error:
        'coi-serviceworker reloaded twice but crossOriginIsolated is still false' };
      return;
    }

    (async () => {
      try {
        const scriptUrl = new URL('coi-serviceworker.js', location.href);
        const scope = new URL('./', location.href).pathname;
        await navigator.serviceWorker.register(scriptUrl.href, { scope });
        await navigator.serviceWorker.ready;
        try {
          sessionStorage.setItem(RELOAD_KEY, String(reloads + 1));
        } catch (_) { /* ignore */ }
        window.__B0_COI__ = { state: 'reloading', reloads: reloads + 1, error: null };
        location.reload();
      } catch (err) {
        window.__B0_COI__ = { state: 'register-failed', reloads,
          error: String((err && err.message) || err) };
      }
    })();
  })();
}