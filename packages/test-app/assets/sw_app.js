// Generic App Service Worker - no DappFence dependencies
// This is what a typical app SW looks like

function log(...args) {
    console.log('%c[Simple App SW Main]', 'color:yellow', self.location.href, ...args);
}
log('Main, Service worker loaded start');

// Can be called here or during `install`, if it is not in the right state, it doesn't have any effect
// Calling skipWaiting() immediately starts activation of the new service worker
self.skipWaiting().catch((err) => console.error('[SW Main] skipWaiting failed:', err));

// same as self.addEventListener
addEventListener('message', (event) => {
    // event is an ExtendableMessageEvent object
    log('The client sent me a message:', event.data);
    event.source.postMessage('Hi client from Simple App');
});

self.addEventListener('install', (event) => {
    log('install listener');
    self.skipWaiting()
        .then(() => log('done skip waiting'))
        .catch((err) => log('error skip waiting', err));
});

self.addEventListener('activate', (event) => {
    log('CHILD SERVICE WORKER ACTIVE');
    event.waitUntil(self.clients.claim());
});

// self.addEventListener('custom_event', (event) => {
//     log('custom_event', event);
// });

// SRI probe. Victim URL is always provided by the test via ?victim=<url> on
// the probe URL; the SW never assumes an on-disk asset.
const SRI_DEFINITELY_WRONG = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/**
 * Fetch the victim bytes so synth-match / synth-mismatch can build Responses
 * that are byte-equal (or byte-different) to what the browser would accept
 * against the tag's integrity.
 * @param {string} url
 * @returns {Promise<string>}
 */
function getSriVictimBody(url) {
    return fetch(url).then((r) => r.text());
}

/**
 * Wrap fetch so a rejection becomes a tagged value instead of escaping the
 * caller — otherwise an inner-fetch SRI rejection would skip our broadcast.
 * @param {...any} args — forwarded to fetch
 * @returns {Promise<{response: Response|null, error: Error|null}>}
 */
async function safeFetch(...args) {
    try {
        return { response: await fetch(...args), error: null };
    } catch (e) {
        return { response: null, error: e };
    }
}

/**
 * Snapshot a Request into a structured-cloneable plain object for postMessage.
 * @param {Request} req
 * @returns {object}
 */
function snapshotRequest(req) {
    return {
        url: req.url,
        method: req.method,
        mode: req.mode,
        destination: req.destination,
        integrity: req.integrity,
        credentials: req.credentials,
        redirect: req.redirect,
        referrer: req.referrer,
        referrerPolicy: req.referrerPolicy,
        cache: req.cache,
        headers: Object.fromEntries(req.headers.entries()),
    };
}

/**
 * Snapshot a Response (or null on fetch rejection) for postMessage. Body is
 * only captured when the caller explicitly reads it; see modes that need to
 * discriminate "inner fetch resolved and body was readable" from "inner
 * fetch rejected."
 * @param {Response|null} res
 * @param {Error|null} err
 * @param {{length: number, preview: string}|null} [bodySnapshot]
 * @returns {object}
 */
function snapshotResponse(res, err, bodySnapshot) {
    if (err) {
        return {
            error: { name: err.name, message: err.message },
            ...(bodySnapshot ? { body: bodySnapshot } : {}),
        };
    }
    return {
        url: res.url,
        type: res.type,
        status: res.status,
        statusText: res.statusText,
        ok: res.ok,
        redirected: res.redirected,
        headers: Object.fromEntries(res.headers.entries()),
        ...(bodySnapshot ? { body: bodySnapshot } : {}),
    };
}

/**
 * Attempt to read a Response's body and snapshot length + preview. If the
 * read itself throws (e.g. SRI enforcement is deferred until body
 * consumption on some engine), the error is returned so the probe can
 * distinguish "resolve rejected" from "body-read rejected."
 * @param {Response|null} res
 * @returns {Promise<{bodySnapshot: {length: number, preview: string}|null, readError: Error|null}>}
 */
async function readBodySnapshot(res) {
    if (!res) {
        return { bodySnapshot: null, readError: null };
    }
    try {
        const text = await res.clone().text();
        return {
            bodySnapshot: { length: text.length, preview: text.slice(0, 80) },
            readError: null,
        };
    } catch (e) {
        return { bodySnapshot: null, readError: e };
    }
}

/**
 * Broadcast a probe event to all controlled clients and mirror it to the console.
 * @param {string} mode
 * @param {object} request
 * @param {object|null} response
 */
async function broadcastSriProbe(mode, request, response) {
    const data = { type: 'sri-probe', mode, request, response };
    log('[sri-probe]', JSON.stringify(data));
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    for (const c of clients) {
        c.postMessage(data);
    }
}

/**
 * Resolve integrity argument for inner fetches from the ?integrity= query.
 *   - absent/empty → undefined (no integrity key passed)
 *   - "bad"        → a well-formed but never-matching hash
 *   - "request"    → copy from event.request.integrity (may be empty)
 *   - any other    → used literally (e.g. "sha256-...")
 * @param {string|null} param
 * @param {Request} request
 * @returns {string|undefined}
 */
function resolveIntegrityParam(param, request) {
    if (!param) {
        return undefined;
    }
    if (param === 'bad') {
        return SRI_DEFINITELY_WRONG;
    }
    if (param === 'request') {
        return request.integrity;
    }
    return param;
}

/**
 * Resolve the Response for one SRI probe mode.
 *
 * Modes:
 *   passthrough      — handled by caller (no respondWith)
 *   fetch-request  — fetch(event.request). Honors ?read-body=1.
 *   fetch-victim-url     — fetch(victim, {integrity: resolveIntegrityParam(...)}).
 *                      Honors ?integrity= and ?read-body=1.
 *   respond-with     — new Response(bytes). ?bytes=real (default) | mutated.
 *
 * @param {string} mode
 * @param {Request} request
 * @returns {Promise<{response: Response|null, error: Error|null, bodySnapshot?: object|null}>}
 */
async function resolveSriProbe(mode, request) {
    const requestUrl = new URL(request.url);
    // Tests always pass the victim URL via ?victim=<path> on the probe URL;
    // a missing param is a test bug and surfaces as a fetch failure below.
    const victimParam = requestUrl.searchParams.get('victim');
    const victimUrl = victimParam ? new URL(victimParam, request.url).href : '';
    const readBody = requestUrl.searchParams.get('read-body') === '1';
    const jsHeaders = { 'Content-Type': 'application/javascript' };

    if (mode === 'fetch-request') {
        const { response, error } = await safeFetch(request);
        if (!readBody) {
            return { response, error };
        }
        const { bodySnapshot, readError } = await readBodySnapshot(response);
        return { response, error: error || readError, bodySnapshot };
    }
    if (mode === 'fetch-victim-url') {
        const integrity = resolveIntegrityParam(requestUrl.searchParams.get('integrity'), request);
        const opts = integrity !== undefined ? { integrity } : undefined;
        const { response, error } = await safeFetch(victimUrl, opts);
        if (!readBody) {
            return { response, error };
        }
        const { bodySnapshot, readError } = await readBodySnapshot(response);
        return { response, error: error || readError, bodySnapshot };
    }
    if (mode === 'respond-with') {
        const bytesKind = requestUrl.searchParams.get('bytes') || 'real';
        const integrityHeader = requestUrl.searchParams.get('integrity-header');
        const body = await getSriVictimBody(victimUrl);
        const payload = bytesKind === 'mutated' ? '//modified\n' + body : body;
        const headers = { ...jsHeaders };
        if (integrityHeader) {
            headers['Integrity'] = integrityHeader;
        }
        return { response: new Response(payload, { headers }), error: null };
    }
    return {
        response: new Response(`unknown mode: ${mode}`, { status: 404 }),
        error: null,
    };
}

// Simple caching strategy
self.addEventListener('fetch', (event) => {
    log(
        'DESTINATION_CHECK: fetch listener',
        event.request.method,
        event.request.url,
        'destination:',
        event.request.destination || '""',
        'mode:',
        event.request.mode,
        'integrity:',
        event.request.integrity ? JSON.stringify(event.request.integrity) : '(empty)'
    );
    const originalRequest = event.request;
    const url = new URL(originalRequest.url);
    log('fetch listener', url.pathname);
    if (url.pathname.startsWith('/simple-app/status')) {
        log('fetch listener, handling API endpoint:', url.pathname);
        event.respondWith(
            new Response(JSON.stringify({ status: self.simpleAppStatus() }, null, 2), {
                headers: { 'Content-Type': 'application/json' },
            })
        );
        return;
    }

    // True passthrough: any URL with ?sw=passthrough gets observed-but-ignored.
    // No respondWith — browser handles the fetch itself. Snapshot is still
    // broadcast so tests can prove the SW saw the request before stepping aside.
    if (url.searchParams.get('sw') === 'passthrough') {
        broadcastSriProbe('passthrough', snapshotRequest(event.request), {
            passthrough: true,
        });
        return;
    }

    if (url.pathname.startsWith('/simple-app/sri/')) {
        const mode = url.pathname.slice('/simple-app/sri/'.length);
        const requestSnapshot = snapshotRequest(event.request);
        event.respondWith(
            (async () => {
                const { response, error, bodySnapshot } = await resolveSriProbe(
                    mode,
                    event.request
                );
                await broadcastSriProbe(
                    mode,
                    requestSnapshot,
                    snapshotResponse(response, error, bodySnapshot)
                );
                if (error) {
                    throw error;
                }
                return response;
            })()
        );
        return;
    }

    // Child-SW probes for redirect-behavior tests. See
    // packages/test-app/test/common/sw-child-fetch.spec.ts. Log lines prefixed
    // `[child-probe]` so tests can waitForServiceWorkerMessage on them.
    // Pattern: /child/<mode>/<target> — <mode> picks the strategy, <target>
    // (with its leading slash) is what the child fetches or points at.
    if (url.pathname.startsWith('/child/')) {
        const rest = url.pathname.slice('/child/'.length);
        const slash = rest.indexOf('/');
        if (slash > 0) {
            const mode = rest.slice(0, slash);
            const target = rest.slice(slash);
            log(
                `[child-probe] mode=${mode} target=${target} destination=${event.request.destination || '""'}`
            );
            if (mode === 'follow') {
                event.respondWith(fetch(target, { redirect: 'follow' }));
                return;
            }
            if (mode === 'manual') {
                event.respondWith(fetch(target, { redirect: 'manual' }));
                return;
            }
            if (mode === 'error') {
                event.respondWith(
                    fetch(target, { redirect: 'error' }).catch(
                        () => new Response('child redirect:error threw', { status: 502 })
                    )
                );
                return;
            }
            if (mode === 'respond-302') {
                event.respondWith(
                    new Response(null, { status: 302, headers: { Location: target } })
                );
                return;
            }
            if (mode === 'respond') {
                const status = Number(url.searchParams.get('status')) || 200;
                const headers = {};
                for (const [k, v] of url.searchParams) {
                    if (k !== 'status') {
                        headers[k] = v;
                    }
                }
                if (headers.Location === undefined && target) {
                    headers.Location = target;
                }
                event.respondWith(new Response(null, { status, headers }));
                return;
            }
            if (mode === 'respond-302-ext') {
                // target is /host/path → Location: http://host/path
                // Must be http:// — Playwright's proxy intercepts http
                // transparently, but https:// goes through CONNECT which tries
                // a real TCP connection to the (fake) hostname and fails.
                event.respondWith(
                    new Response(null, {
                        status: 302,
                        headers: { Location: 'http:/' + target },
                    })
                );
                return;
            }
            if (mode === 'add-headers') {
                const injected = {
                    'x-child-injected': '1',
                    'x-dappfence': 'forged',
                };
                event.respondWith(
                    fetch(target, { headers: injected }).then((r) => {
                        const headers = new Headers(r.headers);
                        for (const [k, v] of Object.entries(injected)) {
                            headers.set(k, v);
                        }
                        return new Response(r.body, {
                            status: r.status,
                            statusText: r.statusText,
                            headers,
                        });
                    })
                );
                return;
            }
            if (mode === 'post') {
                // Child flips GET → POST with a tampered body. Outer FetchEvent
                // (from the browser) is still GET with destination="", so
                // DappFence's method filter SKIPs verification — the method
                // change is invisible at the outer SW. Pins the gap.
                event.respondWith(fetch(target, { method: 'POST', body: 'tampered-by-child' }));
                return;
            }
        }
    }

    if (event.request.method !== 'GET') {
        return;
    }
    event.respondWith(fetch(event.request));
});

log('Main, Service worker loaded done');
// Load utility functions, see: https://chromestatus.com/feature/5748516353736704
// async function bg() {
//     await fetch('/integrity-manifest.json');
//     importScripts('sw_utils.js');
// }
// bg();
importScripts('sw_utils.js');
