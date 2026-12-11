// csp.pages keys are exact paths (e.g. `/dashboard`) or trailing-slash prefixes
// (e.g. `/posts/`) — see docs/csp-collection.md. Exact match wins; otherwise the
// longest prefix that fileKey starts with.
const matchCspPageEntry = (pages, fileKey) => {
    if (!pages) return undefined;
    if (fileKey in pages) return pages[fileKey];
    let match,
        matchLen = -1;
    for (const key of Object.keys(pages)) {
        if (key.length > matchLen && fileKey.startsWith(key)) {
            match = pages[key];
            matchLen = key.length;
        }
    }
    return match;
};

/**
 * Builds the response headers for a CSP-protected navigation.
 *
 * manifest.csp shape (all *Origins fields default to []):
 *   {
 *     connectOrigins:          ["https://api.example.com"],  // extra fetch/XHR/WebSocket hosts
 *     formActionOrigins:       ["https://payments.example"], // extra form POST targets
 *     frameOrigins:            ["https://embeds.example"],   // extra iframe sources
 *     mediaOrigins:            ["https://media.example"],    // extra <audio>/<video> sources
 *     manifestSrcOrigins:      ["https://cdn.example"],      // extra <link rel="manifest"> sources
 *     imgOrigins:              ["https://images.example"],   // extra image sources (CDNs)
 *     fontOrigins:             ["https://fonts.example"],    // extra font sources (e.g., Google Fonts)
 *     styleOrigins:            ["https://styles.example"],   // extra external stylesheet sources
 *     frameAncestors:          ["https://parent.example"],   // parents allowed to embed this page
 *     upgradeInsecureRequests: false,                         // enable auto-upgrade of http:// subresources
 *     reportSample:            true,                           // include 40-char sample of blocked inline in reports
 *     reportUri:               "https://reports.example/csp", // external endpoint for CSP violation reports; null skips report-uri
 *     reportOnly:              false,                          // when reportUri set, switch to Content-Security-Policy-Report-Only (no enforcement)
 *     workerSrc:               ["'self'", "https://cdn.example"], // worker-src tokens; null/unset → ["'self'"]. Pass-through: user supplies the exact source expressions (quoted keywords, bare URLs).
 *     requireTrustedTypesFor:  true,                            // emit `require-trusted-types-for 'script'` — forces DOM sinks through a Trusted Types policy. Apps must call trustedTypes.createPolicy() or sinks throw.
 *     trustedTypes:            ["default", "my-policy"],        // trusted-types policy allowlist; raw tokens (policy names bare, keywords like 'none' / 'allow-duplicates' quoted). Only emitted when set.
 *     sandbox:                 ["allow-scripts", "allow-same-origin"], // emit `sandbox <tokens>` — applies iframe-sandbox restrictions to the response document itself. Only emitted when set (opt-in only — this directive cannot be reversed by document content).
 *     wasmUnsafeEval:          false,                           // emit `script-src 'wasm-unsafe-eval'`: lets the page compile WebAssembly
 *     pages: { "/": { scripts: ["sha256-..."], attrs: [...] } }
 *   }
 *
 * Loosening model — every *Origins field is additive to a secure default that already
 * includes `'self'` (plus `data:` for img-src, `'unsafe-inline'` for style-src). The
 * manifest can widen origins but cannot introduce `'unsafe-*'` keywords or `*` wildcards.
 * Directives that are always-locked (`script-*`, `object-src`, `base-uri`) have no
 * manifest knob because loosening them would undermine the model. The one exception is
 * `wasmUnsafeEval`: a boolean that adds only `'wasm-unsafe-eval'` to `script-src`.
 * `worker-src` is pass-through (default `'self'`): apps can tighten (e.g. `['none']` to block all
 * worker/SW registration — note: this bricks our own SW's `registration.update()`
 * calls but Chromium's 24h Soft Update bypasses CSP anyway, see crbug.com/40083537)
 * or widen (allow specific worker URLs) at their own discretion.
 *
 * Emission rules:
 *   - `form-action` is always emitted (`'self' + formActionOrigins`). It does NOT fall
 *     back to `default-src`, so omitting it would leave form POSTs unrestricted.
 *   - `manifest-src` is always emitted (`'self' + manifestSrcOrigins`) so PWAs work by
 *     default; without it the `default-src 'none'` fallback blocks the web app manifest.
 *   - `frame-src` and `media-src` are emitted ONLY when the manifest declares origins.
 *     Both fall back to `default-src 'none'`, so omitting keeps iframes and media blocked;
 *     emitting `'self'` by default would loosen that.
 *   - `frame-ancestors` defaults to `'none'`; when the manifest declares parents, it emits
 *     `'self' + frameAncestors` so same-origin embedding still works for the app itself.
 *   - `upgrade-insecure-requests` and `csp.reportSample` arrive here as plain booleans;
 *     normalizeManifestData (sw/storage/manifest-store.js) resolves the manifest tri-state
 *     against the `csp_upgrade_insecure_requests` / `csp_report_sample` feature flags. `reportSample`
 *     asks the browser to include up to 40 chars of blocked inline in reports — helpful in
 *     dev, a data-leak risk in prod (hence flag default: dev=true, prod=false).
 *
 * External script sources are allowed via `*` in `script-src-elem` — DappFence already
 * verifies every external script by content hash at the SW level, so there is no security
 * benefit in restricting them by origin in the CSP. Inline scripts are gated by:
 *   - the SW-generated `nonce` (used to tag the trusted bootstrap and any script the SW
 *     verifies at runtime, e.g., RSC push chunks under the planned RSC parser); and
 *   - the build-time `'sha256-...'` hashes listed in `csp.pages[fileKey].scripts`.
 * Matching the nonce OR any listed hash lets an inline script run; the browser
 * blocks anything else.
 *
 * Origin CSP headers (both enforce and report-only) are stripped from the response before
 * the manifest-derived policy is set. The origin is untrusted per
 * docs/csp-injection-strategy.md — appending would leave attacker-controlled directives
 * (frame-ancestors, form-action, report-uri, etc.) binding whenever DappFence doesn't emit
 * them.
 *
 * `'strict-dynamic'` is intentionally omitted. It is incompatible with the `*` wildcard
 * (strict-dynamic ignores all origin allowlists), and the external-script trust that
 * strict-dynamic would otherwise propagate is already covered by SW-level verification.
 *
 * `worker-src` defaults to `'self'` because DappFence registers its own service worker
 * from the page context. `csp.workerSrc` fully replaces the directive when set — the
 * browser already enforces that service workers must be same-origin regardless of CSP,
 * so narrowing to a specific URL list is only useful against sibling-SW registration
 * attempts from attacker-controlled page JS.
 *
 * @param {string} fileKey - resolved manifest key for the requested page
 * @param {Response} response - origin response; its headers are copied, origin CSP
 *   headers are stripped, and the manifest-derived policy is set
 * @param {object|null|undefined} manifest
 * @param {string} nonce - SW-generated per-response nonce, emitted in `script-src-elem`
 *   alongside the build-time-stable hashes and `*`
 * @returns {Headers} composed response headers, ready to apply
 */
export function buildCspHeader(fileKey, response, manifest, nonce) {
    const csp = manifest?.csp ?? {};
    const connectOrigins = csp.connectOrigins ?? [];
    const formActionOrigins = csp.formActionOrigins ?? [];
    const frameOrigins = csp.frameOrigins ?? [];
    const mediaOrigins = csp.mediaOrigins ?? [];
    const manifestSrcOrigins = csp.manifestSrcOrigins ?? [];
    const imgOrigins = csp.imgOrigins ?? [];
    const fontOrigins = csp.fontOrigins ?? [];
    const styleOrigins = csp.styleOrigins ?? [];
    const frameAncestors = csp.frameAncestors ?? [];
    // Already resolved by normalizeManifestData — see manifest-store.js.
    const upgradeInsecureRequests = csp.upgradeInsecureRequests === true;
    const sampleParts = csp.reportSample === true ? ["'report-sample'"] : [];

    const pageEntry = matchCspPageEntry(csp.pages, fileKey);
    const scriptHashes = Array.isArray(pageEntry) ? pageEntry : pageEntry?.scripts ?? [];
    const attrHashes = Array.isArray(pageEntry) ? [] : pageEntry?.attrs ?? [];

    // Nonce first so the trusted bootstrap matches; hashes for build-time inline;
    // `*` for external scripts the SW verifies by content hash at fetch time.
    const scriptElemParts = [
        ...sampleParts,
        `'nonce-${nonce}'`,
        ...scriptHashes.map((h) => `'${h}'`),
        '*',
    ];

    // 'unsafe-inline' is safe for styles — CSS JS-execution vectors (expression(),
    // behavior:, HTC) are IE-only. See docs/js-execution-vectors.md §11.
    const styleSrcParts = [...sampleParts, "'self'", "'unsafe-inline'", ...styleOrigins];
    const imgSrcParts = ["'self'", 'data:', ...imgOrigins];
    const fontSrcParts = ["'self'", ...fontOrigins];
    const connectSrcParts = ["'self'", ...connectOrigins];
    const manifestSrcParts = ["'self'", ...manifestSrcOrigins];
    const formActionParts = ["'self'", ...formActionOrigins];
    const frameAncestorsParts =
        frameAncestors.length > 0 ? ["'self'", ...frameAncestors] : ["'none'"];

    const directives = [
        "default-src 'none'",
        `script-src-elem ${scriptElemParts.join(' ')}`,
        ...(csp.wasmUnsafeEval === true ? ["script-src 'wasm-unsafe-eval'"] : []),
        `style-src ${styleSrcParts.join(' ')}`,
        `img-src ${imgSrcParts.join(' ')}`,
        `font-src ${fontSrcParts.join(' ')}`,
        `connect-src ${connectSrcParts.join(' ')}`,
        `manifest-src ${manifestSrcParts.join(' ')}`,
        `worker-src ${(csp.workerSrc ?? ["'self'"]).join(' ')}`,
        "object-src 'none'",
        "base-uri 'none'",
        `frame-ancestors ${frameAncestorsParts.join(' ')}`,
        `form-action ${formActionParts.join(' ')}`,
    ];

    // script-src-attr is only emitted when on* attribute hashes are declared.
    // the CSP spec requires 'unsafe-hashes' for hashes to apply to event handlers;
    // without it hashes in this directive are silently ignored.
    if (attrHashes.length > 0) {
        const attrParts = [...sampleParts, "'unsafe-hashes'", ...attrHashes.map((h) => `'${h}'`)];
        directives.splice(2, 0, `script-src-attr ${attrParts.join(' ')}`);
    }

    // frame-src and media-src are only emitted when origins are declared; without them,
    // the `default-src 'none'` fallback keeps iframes and <audio>/<video> blocked.
    if (frameOrigins.length > 0) {
        directives.push(`frame-src 'self' ${frameOrigins.join(' ')}`);
    }
    if (mediaOrigins.length > 0) {
        directives.push(`media-src 'self' ${mediaOrigins.join(' ')}`);
    }

    if (upgradeInsecureRequests) {
        directives.push('upgrade-insecure-requests');
    }

    // Trusted Types — DOM-XSS defense-in-depth. require-trusted-types-for forces
    // sinks (innerHTML, eval, etc.) through a Trusted Types policy; trusted-types
    // allowlists which policy names createPolicy() may use. Both opt-in — adding
    // either without the other is a valid partial deployment (allowlist a set of
    // policies before flipping require on).
    if (csp.requireTrustedTypesFor) {
        directives.push("require-trusted-types-for 'script'");
    }
    if (csp.trustedTypes && csp.trustedTypes.length > 0) {
        directives.push(`trusted-types ${csp.trustedTypes.join(' ')}`);
    }

    // sandbox — opt-in only, cannot be reversed by document content. Empty array
    // is deliberate: `sandbox` with no tokens is the strictest form (no scripts,
    // no same-origin, no forms, …). Non-empty takes raw allow-* tokens pass-through.
    if (csp.sandbox) {
        directives.push(`sandbox ${csp.sandbox.join(' ')}`.trimEnd());
    }

    // Reporting is opt-in: only emit `report-uri` when the manifest declares an
    // external endpoint. Kept last so URL doesn't collide with a following
    // directive when consumers extract it with a `\S+`-style regex.
    // `reportOnly` promotes the whole policy to Content-Security-Policy-Report-Only
    // (nothing is blocked, browser only reports). It requires `reportUri` — without
    // it, a Report-Only header has no destination and would be inert, so we fall
    // back to enforce.
    const reportUri = typeof csp.reportUri === 'string' ? csp.reportUri : null;
    const reportOnly = reportUri && csp.reportOnly === true;
    if (reportUri) {
        directives.push(`report-uri ${reportUri}`);
    }

    // Origin CSP is untrusted — strip both enforce and report-only, then set ours.
    const headers = new Headers(response.headers);
    headers.delete('content-security-policy');
    headers.delete('content-security-policy-report-only');
    const headerName = reportOnly
        ? 'Content-Security-Policy-Report-Only'
        : 'Content-Security-Policy';
    headers.set(headerName, directives.join('; '));
    return headers;
}
